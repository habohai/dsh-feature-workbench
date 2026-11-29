/**
 * Migrate legacy worktrees into the workspace layout.
 *
 * Legacy worktrees are registered by a main checkout in the project root but sit
 * directly in that root (`<repo>-<workspace>`). Migration moves each one into
 * `<workspace>/<repo>` with `git worktree move`, which carries the branch and any
 * uncommitted changes, then re-points the working directory of every live
 * Session whose cwd was inside the moved directory.
 *
 * The first call is a dry run: it returns the plan, inferred workspace names, and
 * the Sessions that would be re-pointed. Passing `dryRun: false` executes it.
 * `paths` narrows the set to the named legacy worktrees; everything else under
 * the root is left alone.
 */

import { mkdir, readdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import type { AgentsServiceLike, WorkbenchContext, ToolRunContext } from './dsh.js'
import { canonicalPath, git, isDirectory, pathExists, repositoryRoot, worktreeEntries } from './git.js'
import { workspacePath, requireWorkspaceName } from './layout.js'
import { ensureDocsTree, syncWorkspaceIndex } from './docs.js'
import { rewriteRemembered } from './bindings.js'
import { scanProject } from './workspaces.js'
import { invalidatePanel } from './panel-data.js'
import { invalidatePulls } from './pulls.js'

/** Workspace names implied by a branch kind. */
const BRANCH_KIND: Readonly<Record<string, string>> = {
  feat: 'feat',
  workspace: 'feat',
  fix: 'fix',
  bug: 'fix',
  hotfix: 'fix',
  chore: 'chore',
  refactor: 'refactor',
}

/** One manual grouping supplied by the caller. */
export interface MigrationGroup {
  workspace: string
  paths: readonly string[]
}

/** Arguments of the migration tool. */
export interface MigrateArgs {
  dryRun?: boolean
  groups?: MigrationGroup[]
  /** Restrict the migration to these legacy worktrees (directory name or absolute path). */
  paths?: string[]
  /** Put every migrated worktree into this workspace, keeping each branch as it is. */
  workspace?: string
}

/** One planned or executed migration. */
export interface MigrateRow {
  repo: string
  workspace: string
  from: string
  to: string
  branch: string
  /** Where the workspace name came from, so a dry run can be reviewed. */
  inferred: 'branch' | 'directory' | 'group' | 'argument' | 'unknown'
  /** Live Sessions whose cwd would move with the worktree. */
  sessions: string[]
  skip: boolean
  reason?: string
  error?: string
}

/** Result of one migration call. */
export interface MigrateResult {
  ok: boolean
  dryRun: boolean
  root: string
  rows: MigrateRow[]
  featureDirs: string[]
  warnings: string[]
}

/**
 * Sanitize a candidate workspace name into a directory segment.
 * @param value - raw name.
 * @returns a safe segment, or undefined when nothing usable remains.
 */
function sanitizeFeature(value: string): string | undefined {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[-._]+|[-._]+$/gu, '')
    .slice(0, 80)
  return /^[A-Za-z0-9]/u.test(cleaned) ? cleaned : undefined
}

/**
 * Infer a workspace name for one legacy worktree.
 *
 * The branch is the canonical intent (`feat/dcu-mlu` → `feat-dcu-mlu`). When the
 * branch has no recognized kind, the directory suffix after the repository name
 * is used (`taichu-infra-monitor` → `feat-monitor`); callers a dry run to judge
 * those rows, and can override them with `groups`.
 * @param branch - checked-out branch.
 * @param repo - owning repository name.
 * @param directoryName - legacy directory name.
 * @returns the workspace name and its source.
 */
export function inferFeature(branch: string, repo: string, directoryName: string): { workspace?: string; inferred: MigrateRow['inferred'] } {
  const match = /^([A-Za-z]+)[/_](.+)$/u.exec(branch)
  if (match !== null) {
    const kind = BRANCH_KIND[match[1].toLowerCase()]
    if (kind !== undefined) {
      const workspace = sanitizeFeature(`${kind}-${match[2]}`)
      if (workspace !== undefined) return { workspace, inferred: 'branch' }
    }
  }
  for (const separator of ['-', '_']) {
    const prefix = `${repo}${separator}`
    if (directoryName.startsWith(prefix) && directoryName.length > prefix.length) {
      const workspace = sanitizeFeature(`feat-${directoryName.slice(prefix.length)}`)
      if (workspace !== undefined) return { workspace, inferred: 'directory' }
    }
  }
  return { inferred: 'unknown' }
}

/**
 * Describe the live Sessions whose cwd lies inside a directory.
 * @param ctx - plugin context carrying the working-directory service.
 * @param agents - live agent registry.
 * @param directory - directory being moved.
 * @returns one label per affected Session.
 */
async function affectedSessions(
  ctx: WorkbenchContext,
  agents: AgentsServiceLike,
  directory: string,
): Promise<Array<{ agent: ReturnType<AgentsServiceLike['list']>[number]; cwd: string }>> {
  const affected: Array<{ agent: ReturnType<AgentsServiceLike['list']>[number]; cwd: string }> = []
  const canonicalDirectory = await canonicalPath(directory)
  for (const agent of agents.list()) {
    let cwd = ''
    try {
      cwd = ctx.workingDirectory.get(agent.session)
    } catch {
      continue
    }
    const canonicalCwd = await canonicalPath(cwd)
    if (canonicalCwd === canonicalDirectory || canonicalCwd.startsWith(`${canonicalDirectory}${sep}`)) {
      affected.push({ agent, cwd: canonicalCwd })
    }
  }
  return affected
}

/**
 * Move one legacy worktree and re-point affected Sessions.
 * @param request - workspace context plus one plan row.
 * @returns the executed row.
 */
async function moveOne(request: {
  ctx: WorkbenchContext
  settings: WorkbenchSettings
  exec: ToolRunContext
  agents: AgentsServiceLike
  workspace: string
  from: string
  repo: string
  branch: string
  inferred: MigrateRow['inferred']
}): Promise<MigrateRow> {
  const { ctx, settings, exec, agents, workspace, from, repo, branch, inferred } = request
  const root = (await resolveRootOf(ctx, settings, exec))
  const to = join(workspacePath(root, workspace), repo)
  const row: MigrateRow = { repo, workspace, from, to, branch, inferred, sessions: [], skip: false }
  const affected = await affectedSessions(ctx, agents, from)
  row.sessions = affected.map(item => `${safeSessionId(item.agent)} ${item.cwd}`)
  if (await pathExists(to)) {
    return { ...row, skip: true, reason: '目标目录已存在' }
  }
  const entries = await worktreeEntries(from, { signal: exec.signal, timeoutMs: settings.gitTimeoutMs })
  const main = entries[0]
  if (main === undefined || await canonicalPath(main.path) === from) {
    return { ...row, skip: true, reason: '不是链接工作树（主检出不动）' }
  }
  const registration = entries.find(entry => entry.path === from)
  if (registration?.locked === true) return { ...row, skip: true, reason: '工作树已锁定' }
  await mkdir(join(workspacePath(root, workspace)), { recursive: true })
  const moved = await git(['-C', main.path, 'worktree', 'move', from, to], {
    signal: exec.signal,
    timeoutMs: settings.gitTimeoutMs,
    allowFailure: true,
  })
  if (!moved.ok) return { ...row, error: moved.detail }
  await rewriteRemembered(from, to, { workspace, slot: repo })
  for (const item of affected) {
    const suffix = relative(from, item.cwd)
    const next = suffix === '' ? to : join(to, suffix)
    try {
      await ctx.workingDirectory.set(item.agent, next, exec.signal)
    } catch (error) {
      row.error = `工作树已移动，但 Session 切目录失败：${error instanceof Error ? error.message : String(error)}`
    }
  }
  return row
}

/**
 * Best-effort Session label for reporting.
 * @param agent - live agent.
 * @returns its id or a placeholder.
 */
function safeSessionId(agent: { session: { id?: string } }): string {
  return typeof agent.session.id === 'string' ? agent.session.id : '(session)'
}

/**
 * Resolve the project root without depending on the calling Session's current cwd.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param exec - tool execution context.
 * @returns the canonical project root.
 */
async function resolveRootOf(ctx: WorkbenchContext, settings: WorkbenchSettings, exec: ToolRunContext): Promise<string> {
  if (settings.root !== '') return canonicalPath(settings.root)
  const opened = exec.agent?.session.header.cwd
  if (typeof opened === 'string' && opened !== '' && (await isDirectory(opened))) return canonicalPath(opened)
  throw new Error('无法确定项目目录：设置 root 或在会话中调用')
}

/**
 * Plan (and optionally execute) the migration of legacy worktrees.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param exec - tool execution context.
 * @param agents - live agent registry, used to re-point working directories.
 * @param args - dry-run flag and optional manual groupings.
 * @returns plan or execution result.
 */
export async function migrateLegacyWorktrees(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  agents: AgentsServiceLike,
  args: MigrateArgs,
): Promise<MigrateResult> {
  const root = await resolveRootOf(ctx, settings, exec)
  const scan = await scanProject(root, settings, { signal: exec.signal })
  const manual = new Map<string, string>()
  for (const group of args.groups ?? []) {
    const workspace = requireWorkspaceName(group.workspace)
    for (const path of group.paths) manual.set(path, workspace)
  }
  const dryRun = args.dryRun !== false
  const rows: MigrateRow[] = []
  const featureDirs = new Set<string>()
  const warnings: string[] = []
  // `paths` restricts the migration set: an omitted path keeps every legacy
  // worktree, an empty list selects none. Both the directory name and the
  // canonical absolute path are accepted.
  const forced = args.workspace === undefined || args.workspace.trim() === '' ? undefined : requireWorkspaceName(args.workspace)
  const wanted = args.paths === undefined ? undefined : new Set(args.paths.map(entry => entry.trim()).filter(entry => entry !== ''))
  const matched = new Set<string>()
  for (const item of scan.legacy) {
    const from = await canonicalPath(item.path)
    const directoryName = from.slice(root.length + 1)
    if (wanted !== undefined) {
      const candidates = [item.path, from, directoryName, item.path.split('/').pop() ?? '']
      const hit = candidates.find(candidate => wanted.has(candidate))
      if (hit === undefined) continue
      matched.add(hit)
    }
    const grouped = manual.get(item.path) ?? manual.get(from) ?? manual.get(directoryName)
    let workspace = forced ?? grouped
    let inferred: MigrateRow['inferred'] = forced === undefined ? 'group' : 'argument'
    if (workspace === undefined) {
      const guess = inferFeature(item.branch, item.repo, directoryName)
      workspace = guess.workspace
      inferred = guess.inferred
    }
    if (workspace === undefined) {
      rows.push({
        repo: item.repo,
        workspace: '',
        from,
        to: '',
        branch: item.branch,
        inferred: 'unknown',
        sessions: [],
        skip: true,
        reason: '无法从分支或目录名推断需求名，请在 groups 里指定',
      })
      continue
    }
    const target = join(workspacePath(root, workspace), item.repo)
    const planned: MigrateRow = {
      repo: item.repo,
      workspace,
      from,
      to: target,
      branch: item.branch,
      inferred,
      sessions: (await affectedSessions(ctx, agents, from)).map(entry => `${safeSessionId(entry.agent)} ${entry.cwd}`),
      skip: false,
    }
    if (await pathExists(target)) {
      planned.skip = true
      planned.reason = '目标目录已存在'
      rows.push(planned)
      continue
    }
    if (dryRun) {
      rows.push(planned)
      continue
    }
    const executed = await moveOne({ ctx, settings, exec, agents, workspace, from, repo: item.repo, branch: item.branch, inferred })
    rows.push(executed)
    if (executed.error === undefined && !executed.skip) featureDirs.add(join(root, workspace))
  }
  if (!dryRun) {
    for (const directory of featureDirs) {
      await ensureDocsTree(directory, settings, directory.slice(root.length + 1))
      await syncWorkspaceIndex(directory, settings, directory.slice(root.length + 1), {
        signal: exec.signal,
        timeoutMs: settings.gitTimeoutMs,
      })
    }
    invalidatePanel(root)
    invalidatePulls(root)
  }
  if (wanted !== undefined) {
    for (const entry of wanted) {
      if (matched.has(entry)) continue
      rows.push({
        repo: '',
        workspace: '',
        from: entry,
        to: '',
        branch: '',
        inferred: 'unknown',
        sessions: [],
        skip: true,
        reason: '未找到对应的遗留工作树（可能已迁移，或路径写错）',
      })
    }
    warnings.push('paths 已生效：只处理选中的条目，其余遗留工作树保持不变')
  }
  const failures = rows.filter(row => row.error !== undefined).length
  if (failures > 0) warnings.push(`${failures} 个工作树移动失败，详见 rows[].error`)
  if (rows.some(row => row.inferred === 'directory')) {
    warnings.push('部分需求名是从目录名推断的（inferred=directory），执行前请核对')
  }
  return {
    ok: failures === 0,
    dryRun,
    root,
    rows,
    featureDirs: [...featureDirs],
    warnings,
  }
}

/**
 * Read the entries of one directory, used by tests and diagnostics.
 * @param directory - directory to list.
 * @returns entry names, or an empty array when unreadable.
 */
export async function listDirectory(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort()
  } catch {
    return []
  }
}

/**
 * Whether a directory is a repository root.
 * @param path - candidate directory.
 * @returns whether it is a repository top-level.
 */
export async function isRepositoryRoot(path: string): Promise<boolean> {
  return await repositoryRoot(path) === await canonicalPath(path)
}