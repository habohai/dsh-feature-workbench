/**
 * Workspace workspace operations: create, list, remove, and adopt worktrees.
 *
 * One requirement gets one directory. Inside it each repository keeps its own
 * name, so `<project>/feat-dcu-mlu/taichu-info` is the `feat/dcu-mlu` branch of
 * `taichu-info` and nothing is a sibling of the project root.
 */

import type { Dirent } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import type { AgentLike, WorkbenchContext, ToolRunContext } from './dsh.js'
import type { InterviewSummary } from './interview.js'
import { ensureDocsTree, describeWorkspaceRepos, isWorkspaceDirectory, listDocs, syncWorkspaceIndex } from './docs.js'
import { dropRemembered, moveSessionsOut, sessionsUsing } from './bindings.js'
import { boundWorkspaceName } from './bound.js'
import {
  branchExists,
  canonicalPath,
  currentBranch,
  defaultBranch,
  git,
  isBareRepository,
  isDirectory,
  isDirty,
  pathExists,
  refExists,
  repositoryRoot,
  worktreeEntries,
  type GitOptions,
} from './git.js'
import { branchForFeature, isRemoteSource, nameFromRemote, workspacePath, requireWorkspaceName, requireRepositoryName } from './layout.js'
import { mapLimit } from './async.js'
import { addReference, describeReferences, type ReferenceInput, type ReferenceOutcome } from './refs.js'
import { projectRootOf } from './docs.js'
import { releaseStatus } from './integration.js'
import { readManifest, setIntegrationBranch, setRepoKind } from './workspace-manifest.js'
import { bindInLedger } from './ledger.js'

/** Upper bound on repositories per workspace request. */
const MAX_REPOS = 20

/** Timeout for a first clone: much larger than an ordinary Git call. */
const CLONE_TIMEOUT_MS = 600_000

export { isRemoteSource, nameFromRemote } from './layout.js'

/** One repository requested by `workspace_create`. */
export interface RepoSpecInput {
  /** Real repository name. */
  name: string
  /** Worktree directory inside the workspace; defaults to name. Allows the same repo more than once. */
  slot?: string
  source?: string
  branch?: string
  base?: string
  /** Release an existing branch from the main checkout before attaching it. */
  release?: boolean
  /** Optional shared integration/release branch for this repository. */
  integrationBranch?: string
  /**
   * `contract` marks a contract repository: writable, but released by its own
   * short-lived branch + tag rather than with this Workspace.
   */
  kind?: 'contract'
}

/** Normalized repository request. */
export interface RepoSpec {
  name: string
  slot: string
  source?: string
  branch?: string
  base?: string
  /** Release an existing branch from the main checkout before attaching it. */
  release?: boolean
  /** Optional shared integration/release branch for this repository. */
  integrationBranch?: string
  /** `contract` for a contract repository, which is outside the release flow. */
  kind?: 'contract'
}

/** Arguments of `workspace_create`. */
export interface CreateArgs {
  workspace: string
  repos: RepoSpecInput[]
  /** Read-only reference repositories to attach (no new branch). */
  refs?: ReferenceInput[]
  enter?: string
  docs?: boolean
  /** Fetch `origin` before creating, so the base follows the remote trunk. */
  fetch?: boolean
}

/** Per-repository outcome of a create call. */
export interface RepoOutcome {
  name: string
  slot: string
  status: 'created' | 'attached' | 'exists' | 'failed'
  path: string
  branch: string
  source: string
  error?: string
  /** Worktree that already holds the requested branch, when that is the failure. */
  occupied?: string
  /** `contract` for a contract repository. */
  kind?: 'contract'
}

/** Result of `workspace_create`. */
export interface CreateResult {
  /** References attached in this call. */
  references?: ReferenceOutcome[]
  /** Basic-info interview the create call ran after scaffolding, when any. */
  interview?: InterviewSummary
  ok: boolean
  root: string
  workspace: string
  workspaceDir: string
  workspaceFile: string
  repos: RepoOutcome[]
  docs: { dir: string; files: string[] }
  entered: string
  warnings: string[]
}

/** One listed repository. */
export interface ListedRepo {
  name: string
  repository?: string
  path: string
  branch: string
  dirty?: boolean
  /** Configured integration/release branch, when any. */
  integrationBranch?: string
  /** `contract` for a contract repository. */
  kind?: 'contract'
  /** Read-only relationship between the feature branch and the release branch. */
  release?: { branch?: string, state: 'direct' | 'same' | 'missing' | 'merged' | 'pending', ahead?: number, behind?: number }
}

/** One listed workspace workspace. */
export interface ListedWorkspace {
  name: string
  dir: string
  repos: ListedRepo[]
  docs: string[]
  /** Read-only reference repositories recorded in the manifest. */
  references?: Array<{ slot: string, branch: string, ref: string, path: string, head?: string, present: boolean }>
}

/** A worktree still parked directly in the project root. */
export interface LegacyWorktree {
  repo: string
  path: string
  branch: string
}

/** Result of `workspace_list`. */
export interface ListResult {
  root: string
  workspaces: ListedWorkspace[]
  legacy: LegacyWorktree[]
  warnings: string[]
}

/** Result of `workspace_worktree_remove`. */
export interface RemoveResult {
  ok: boolean
  workspace: string
  repo: string
  path: string
  branch: string
  removed: boolean
  branchDeleted: boolean
  message: string
}

/** Result of `workspace_adopt`. */
export interface AdoptResult {
  ok: boolean
  workspace: string
  repo: string
  from: string
  to: string
  branch: string
  message: string
}

/**
 * Resolve the project directory that hosts workspace directories.
 * @param ctx - plugin context carrying the working-directory service.
 * @param settings - normalized plugin settings.
 * @param exec - tool execution context supplying the calling Session.
 * @returns the canonical project root.
 * @throws when neither the configuration nor the Session supplies a directory.
 */
export async function resolveRoot(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
): Promise<string> {
  if (settings.root !== '') {
    const configured = await canonicalPath(settings.root)
    if (!(await isDirectory(configured))) {
      throw new Error(`feature-workbench: config.root is not a directory: ${configured}`)
    }
    return configured
  }
  const opened = exec.agent?.session.header.cwd
  if (typeof opened === 'string' && opened !== '' && (await isDirectory(opened))) {
    return projectRootOf(opened)
  }
  if (exec.agent !== undefined) {
    const current = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    if (await isDirectory(current)) return projectRootOf(current)
  }
  throw new Error('feature-workbench: cannot resolve the session project directory; set config.root to the project path')
}

/**
 * Validate the repository list of a create call.
 * @param input - model-supplied array.
 * @returns normalized repository specifications.
 */
function normalizeRepoSpecs(input: unknown): RepoSpec[] {
  // Zero repositories is valid: an investigation Workspace only needs docs and
  // an index until development starts.
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) {
    throw new Error('repos must be an array, for example [{ "name": "taichu-info" }]')
  }
  if (input.length > MAX_REPOS) {
    throw new Error(`repos supports at most ${MAX_REPOS} repositories per call (got ${input.length})`)
  }
  return input.map((raw: unknown, index: number) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`repos[${index}] must be an object with a name and optional source, branch, and base`)
    }
    const entry = raw as Record<string, unknown>
    const optional = (field: string): string | undefined => {
      const value = entry[field]
      if (value === undefined || value === null) return undefined
      if (typeof value !== 'string') throw new Error(`repos[${index}].${field} must be a string`)
      return value.trim() === '' ? undefined : value.trim()
    }
    const source = optional('source')
    // A source may stand in for `name`: a URL derives it from the URL tail, a
    // local path from its directory name.
    const rawName = entry.name
    const name = typeof rawName === 'string' && rawName.trim() !== ''
      ? requireRepositoryName(rawName)
      : source !== undefined && isRemoteSource(source)
        ? nameFromRemote(source)
        : source !== undefined
          ? requireRepositoryName(basename(source))
          : undefined
    if (name === undefined) {
      throw new Error(`repos[${index}] needs a name, or a remote source URL to derive it from`)
    }
    const slot = requireRepositoryName(optional('slot') ?? name)
    const integrationBranch = optional('integrationBranch')
    const rawKind = optional('kind')
    if (rawKind !== undefined && rawKind !== 'dev' && rawKind !== 'contract') {
      throw new Error(`repos[${index}].kind must be "dev" or "contract"`)
    }
    const kind = rawKind === 'contract' ? 'contract' as const : undefined
    return {
      name,
      slot,
      source,
      branch: optional('branch'),
      base: optional('base'),
      ...(entry.release === true ? { release: true } : {}),
      ...(integrationBranch === undefined ? {} : { integrationBranch }),
      ...(kind === undefined ? {} : { kind }),
    }
  })
}

/**
 * Resolve the repository a remote URL's project-level directory stands for.
 *
 * A checkout or linked worktree counts only when the directory itself is the
 * worktree root; a plain folder nested in some other repository must not make
 * that outer repository the source. A bare repository has no work tree, so its
 * own root is the repository.
 * @param path - canonical project-level directory.
 * @param options - cancellation and timeout.
 * @returns the repository directory, or undefined when the path is not one.
 */
async function repositoryAt(path: string, options: GitOptions): Promise<string | undefined> {
  const top = await repositoryRoot(path, options)
  if (top !== undefined) return await canonicalPath(path) === top ? top : undefined
  return await isBareRepository(path, options) ? await canonicalPath(path) : undefined
}

/**
 * Ref a new branch starts from.
 *
 * An explicit base always wins. Otherwise a fetched remote-tracking trunk is
 * authoritative, so the new worktree starts from what was just fetched rather
 * than from an older local branch.
 * @param repository - repository directory.
 * @param spec - repository request.
 * @param preferRemote - whether fetching was requested.
 * @param options - cancellation and timeout.
 * @returns a ref name Git can use as the start point.
 */
async function startingRef(
  repository: string,
  spec: RepoSpec,
  preferRemote: boolean,
  options: GitOptions,
): Promise<string> {
  if (spec.base !== undefined) return spec.base
  const trunk = await defaultBranch(repository, options)
  if (trunk === undefined) return 'HEAD'
  if (preferRemote && await refExists(repository, `refs/remotes/origin/${trunk}`, options)) {
    return `origin/${trunk}`
  }
  return trunk
}

/**
 * Create (or reuse) one repository's worktree inside a workspace directory.
 * @param request - workspace context and repository specification.
 * @returns the per-repository result row.
 */
async function ensureRepoWorktree(request: {
  workspace: string
  workspaceDir: string
  root: string
  settings: WorkbenchSettings
  spec: RepoSpec
  exec: ToolRunContext
  fetch?: boolean
}): Promise<RepoOutcome> {
  const { workspace, workspaceDir, root, settings, spec, exec } = request
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  const target = join(workspaceDir, spec.slot)
  let source: string
  let repository: string | undefined
  if (spec.source !== undefined && isRemoteSource(spec.source)) {
    // A remote source means "this repository", not "this checkout": reuse the
    // project-level clone when it exists, otherwise clone it there first.
    source = await canonicalPath(join(root, spec.name))
    if (await pathExists(source)) {
      repository = await repositoryAt(source, options)
      if (repository === undefined) {
        if (!(await isDirectory(source))) {
          throw new Error(`路径已存在但不是目录：${source}；请移走或改名后重试`)
        }
        const entries = await readdir(source)
        if (entries.length > 0) {
          throw new Error(
            `本地同名目录已存在但不是 Git 仓库：${source}；请移走或改名后重试，`
            + '或把 repos[].source 指向已有的仓库目录',
          )
        }
      }
    }
    if (repository === undefined) {
      const clone = await git(['clone', spec.source, source], {
        signal: exec.signal,
        timeoutMs: Math.max(settings.gitTimeoutMs, CLONE_TIMEOUT_MS),
        allowFailure: true,
      })
      if (!clone.ok) throw new Error(`clone failed: ${clone.detail}`)
      repository = await repositoryAt(source, options)
      if (repository === undefined) throw new Error(`${source} is not a Git repository after clone`)
    }
  } else {
    source = await canonicalPath(spec.source ?? join(root, spec.name))
    if (!(await pathExists(source))) {
      throw new Error(`main checkout not found: ${source}; pass repos[].source (a path or a Git URL)`)
    }
    repository = await repositoryRoot(source, options)
    if (repository === undefined) throw new Error(`${source} is not a Git repository`)
  }
  if (request.fetch === true) {
    // Optional: follow the remote trunk. Failures are non-fatal (offline use is normal);
    // the create still proceeds from whatever the local refs hold. The explicit
    // refspec also covers bare clones created without a remote.origin.fetch
    // mapping: there a plain fetch would update only FETCH_HEAD, leaving
    // origin/<trunk> stale (or missing) for the base below.
    await git(['-C', repository, 'fetch', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*'], {
      ...options,
      timeoutMs: Math.max(settings.gitTimeoutMs, 60_000),
      allowFailure: true,
    })
  }
  // A contract repository is checked out **detached**: its work is a short-lived
  // branch created only when someone actually changes the contract, so creating
  // the Workspace must not mint one.
  const detached = spec.kind === 'contract' && spec.branch === undefined
  const branch = spec.branch ?? branchForFeature(workspace, settings.branchPrefix)
  const registered = await worktreeEntries(repository, options)
  const canonicalTarget = await canonicalPath(target)
  for (const entry of registered) {
    if (await canonicalPath(entry.path) !== canonicalTarget) continue
    if (detached && entry.branch === '') {
      return { name: spec.name, slot: spec.slot, status: 'exists', path: entry.path, branch: '', source: repository }
    }
    if (!detached && entry.branch !== branch) throw new Error(`slot ${spec.slot} 已使用分支 ${entry.branch}，不能当作 ${branch} 复用；请使用新的 slot`)
    return {
      name: spec.name,
      slot: spec.slot,
      status: 'exists',
      path: entry.path,
      branch: entry.branch === '' ? branch : entry.branch,
      source: repository,
    }
  }
  if (await pathExists(target)) {
    throw new Error(`directory already exists but is not a registered worktree of ${repository}: ${target}`)
  }
  if (detached) {
    const base = await startingRef(repository, spec, request.fetch === true, options)
    const added = await git(['-C', repository, 'worktree', 'add', '--detach', target, base], { ...options, allowFailure: true })
    if (!added.ok) throw new Error(added.detail)
    return { name: spec.name, slot: spec.slot, status: 'created', path: target, branch: '', source: repository }
  }
  if (await branchExists(repository, branch, options)) {
    const attached = await git(['-C', repository, 'worktree', 'add', target, branch], {
      ...options,
      allowFailure: true,
    })
    if (attached.ok) {
      return { name: spec.name, slot: spec.slot, status: 'attached', path: target, branch, source: repository }
    }
    const occupied = occupiedWorktree(attached.detail)
    if (occupied === undefined) throw new Error(attached.detail)
    if (canonical(occupied) !== canonical(repository)) {
      throw new Error(
        `分支 ${branch} 正被另一个工作树占用：${occupied}；可以把它移到这个 Workspace 里`
        + '（分支不变、改动一起带走），或先移除那个工作树',
      )
    }
    if (spec.release !== true) {
      throw new Error(
        `分支 ${branch} 正被主检出占用：${occupied}；可在表单勾选「从主检出释放这条分支」后重试`,
      )
    }
    if (await isDirty(repository, options)) {
      throw new Error(`主检出有未提交改动，无法释放分支 ${branch}；请先提交或 stash 后再试`)
    }
    const trunk = await defaultBranch(repository, options)
    if (trunk === undefined || trunk === branch) {
      throw new Error(`无法确定主检出的主干分支，无法把 ${branch} 从主检出释放出来`)
    }
    const released = await git(['-C', repository, 'checkout', trunk], { ...options, allowFailure: true })
    if (!released.ok) throw new Error(`主检出切回 ${trunk} 失败：${released.detail}`)
    const retried = await git(['-C', repository, 'worktree', 'add', target, branch], { ...options, allowFailure: true })
    if (!retried.ok) throw new Error(`分支已从主检出释放，但挂到工作树失败：${retried.detail}`)
    return { name: spec.name, slot: spec.slot, status: 'attached', path: target, branch, source: repository }
  }
  // A repository picked from the list starts from its **default trunk**, not from
  // whatever happens to be checked out in the main checkout (that copy is often on
  // a workspace branch). An explicit `base` still wins.
  const base = await startingRef(repository, spec, request.fetch === true, options)
  await git(['-C', repository, 'worktree', 'add', '-b', branch, target, base], options)
  return { name: spec.name, slot: spec.slot, status: 'created', path: target, branch, source: repository }
}

/**
 * Create a workspace workspace and every requested worktree.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param exec - tool execution context.
 * @param args - workspace, repos, optional enter and docs flags.
 * @returns paths, branches, per-repository status, docs, and the index path.
 */
export async function createFeature(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  args: CreateArgs,
): Promise<CreateResult> {
  const workspace = requireWorkspaceName(args.workspace)
  const specs = normalizeRepoSpecs(args.repos)
  const slots = new Set<string>()
  for (const spec of specs) {
    if (slots.has(spec.slot)) throw new Error(`重复的 worktree slot：${spec.slot}；同一仓库的多个分支请使用不同 slot`)
    if (spec.slot === settings.docsDir || spec.slot === 'WORKSPACE.md' || spec.slot === 'FEATURE.md') throw new Error(`slot 与保留文档路径冲突：${spec.slot}`)
    slots.add(spec.slot)
  }
  const root = await resolveRoot(ctx, settings, exec)
  const workspaceDir = workspacePath(root, workspace)
  const warnings: string[] = []
  if (await pathExists(workspaceDir)) {
    if (!(await isDirectory(workspaceDir))) throw new Error(`目标路径已存在且不是目录：${workspaceDir}`)
    const managed = await isWorkspaceDirectory(workspaceDir)
    let entries: string[] = []
    try {
      entries = (await readdir(workspaceDir)).filter(name => !name.startsWith('.'))
    } catch {
      entries = []
    }
    // Never adopt a directory this bundle did not create: adding docs and an
    // index into someone else's folder is exactly the kind of surprise the
    // worktrees layout is meant to prevent.
    if (!managed && entries.length > 0) {
      throw new Error(
        `目录已存在且不是本插件管理的 Workspace 目录：${workspaceDir}；换一个需求名，`
        + '或先用 workspace_adopt / workspace_migrate 收编',
      )
    }
  } else {
    await mkdir(workspaceDir, { recursive: true })
  }
  const rootIsCheckout = await repositoryRoot(root, {
    signal: exec.signal,
    timeoutMs: settings.gitTimeoutMs,
  }) === root
  if (rootIsCheckout && !(await pathExists(join(workspaceDir, '.gitignore')))) {
    // The project root is itself a checkout: keep workspace worktrees out of its index.
    await writeFile(join(workspaceDir, '.gitignore'), '*\n', 'utf8')
  }
  const repos: RepoOutcome[] = []
  const contractSlots: string[] = []
  for (const spec of specs) {
    const branch = spec.branch ?? branchForFeature(workspace, settings.branchPrefix)
    try {
      const outcome = await ensureRepoWorktree({
        workspace,
        workspaceDir,
        root,
        settings,
        spec,
        exec,
        // Fetch by default: a new branch should start from the remote trunk, and
        // an offline run still proceeds because a failed fetch is non-fatal.
        fetch: args.fetch !== false,
      })
      repos.push(spec.kind === undefined ? outcome : { ...outcome, kind: spec.kind })
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      const occupied = occupiedWorktree(raw)
      repos.push({
        name: spec.name,
        slot: spec.slot,
        status: 'failed',
        path: join(workspaceDir, spec.slot),
        branch,
        source: spec.source ?? join(root, spec.name),
        error: explainWorktreeFailure(raw, branch),
        ...(occupied === undefined ? {} : { occupied }),
      })
    }
  }
  for (const spec of specs) {
    if (spec.kind === undefined) continue
    const outcome = repos.find(row => row.slot === spec.slot)
    if (outcome === undefined || outcome.status === 'failed') continue
    await setRepoKind(workspaceDir, spec.slot, spec.kind)
  }
  for (const spec of specs) {
    if (spec.integrationBranch === undefined) continue
    const outcome = repos.find(row => row.slot === spec.slot)
    if (outcome === undefined || outcome.status === 'failed') continue
    // A contract repository releases by its own branch + tag, never through the
    // Workspace's integration branch.
    if (spec.kind === 'contract') continue
    await setIntegrationBranch(workspaceDir, spec.slot, spec.integrationBranch)
  }
  const references: ReferenceOutcome[] = []
  for (const input of args.refs ?? []) {
    try {
      references.push(await addReference(root, settings, exec, workspace, input))
    } catch (error) {
      warnings.push(`reference ${input.slot ?? input.name ?? input.branch} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (args.docs !== false) await ensureDocsTree(workspaceDir, settings, workspace)
  const index = await syncWorkspaceIndex(workspaceDir, settings, workspace, {
    signal: exec.signal,
    timeoutMs: settings.gitTimeoutMs,
  })
  let entered = ''
  const requested = typeof args.enter === 'string' && args.enter.trim() !== '' ? args.enter.trim() : ''
  const enterName = requested !== ''
    ? requireRepositoryName(requested)
    : (settings.autoEnter ? repos.find(row => row.status !== 'failed')?.name : undefined)
  if (enterName === undefined && settings.autoEnter === false && repos.some(row => row.status !== 'failed')) {
    warnings.push('本会话 Workspace 尚未绑定：可用 working_directory 进入某个工作树，或下次传 enter')
  }
  if (enterName === undefined && requested === '' && settings.autoEnter && repos.length === 0 && exec.agent !== undefined) {
    // A docs-only Workspace still binds: the Session works in its directory.
    entered = await ctx.workingDirectory.set(exec.agent, workspaceDir, exec.signal)
    const sessionId = exec.agent.session.id ?? ''
    if (sessionId !== '') await bindInLedger(root, workspace, sessionId, { source: 'create' })
  }
  if (enterName !== undefined) {
    const row = repos.find(candidate => candidate.name === enterName || candidate.slot === enterName)
    if (row === undefined || row.status === 'failed') {
      warnings.push(`cannot enter ${enterName}: no usable worktree in this workspace`)
    } else if (exec.agent !== undefined) {
      entered = await ctx.workingDirectory.set(exec.agent, row.path, exec.signal)
      const sessionId = exec.agent.session.id ?? ''
      if (sessionId !== '') await bindInLedger(root, workspace, sessionId, { source: 'create' })
    } else {
      warnings.push(`cannot enter ${enterName}: this call has no agent Session`)
    }
  }
  return {
    ok: repos.every(row => row.status !== 'failed'),
    ...(references.length === 0 ? {} : { references }),
    root,
    workspace,
    workspaceDir,
    workspaceFile: index.path,
    repos,
    docs: { dir: join(workspaceDir, settings.docsDir), files: index.docs },
    entered,
    warnings,
  }
}

/** Options for a project scan. */
export interface ScanOptions {
  includeStatus?: boolean
  /** Whether to look for legacy worktrees parked in the project root (default true). */
  includeLegacy?: boolean
  /**
   * Read only what a card header needs: repository names and branches.
   *
   * A lightweight scan skips documents, reference repositories, and release
   * state, and never runs `git status`. The panel list uses it so opening a tab
   * does not wait for the whole project.
   */
  lightweight?: boolean
  /**
   * Describe only this Workspace with Git.
   *
   * The Session tab shows the whole project as a switcher but works in one
   * Workspace; asking Git about the others buys a branch label nobody reads
   * before the card is opened, and costs a worktree read per card.
   */
  describeOnly?: string
  signal?: AbortSignal
}

/** Workspace workspaces and stray worktrees found under one project root. */
export interface ScanResult {
  workspaces: ListedWorkspace[]
  legacy: LegacyWorktree[]
  warnings: string[]
}

/** Options for one legacy-worktree walk. */
export interface LegacyScanOptions {
  signal?: AbortSignal
  /** Directory names already known to be Workspaces, so they are not probed twice. */
  skip?: ReadonlySet<string>
}

/**
 * Find worktrees still parked directly in the project root.
 *
 * A directory is a candidate when it sits directly under the root, is not
 * hidden, and does not carry the Workspace marker. The walk is read-only and
 * costs two Git calls per candidate (`rev-parse` to find its main checkout and
 * `worktree list` to see what that checkout registered), which is why it is an
 * explicit action rather than part of opening the panel.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param options - cancellation and the Workspace names to skip.
 * @returns the stray worktrees, at most 100 rows.
 */
export async function findLegacyWorktrees(
  root: string,
  settings: WorkbenchSettings,
  options: LegacyScanOptions = {},
): Promise<LegacyWorktree[]> {
  const describe = { signal: options.signal, timeoutMs: settings.gitTimeoutMs }
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const candidates: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (options.skip?.has(entry.name) === true) continue
    // A Workspace's worktrees are managed work, never stray ones.
    if (await isWorkspaceDirectory(join(root, entry.name))) continue
    candidates.push(entry.name)
  }
  const found = await mapLimit(candidates, 4, async (name): Promise<LegacyWorktree[]> => {
    const dir = join(root, name)
    const top = await repositoryRoot(dir, describe)
    if (top === undefined || top !== await canonicalPath(dir)) return []
    const worktrees = await worktreeEntries(dir, describe)
    const main = worktrees[0]
    if (main === undefined || await canonicalPath(main.path) !== await canonicalPath(dir)) return []
    const rows: LegacyWorktree[] = []
    for (const worktree of worktrees.slice(1)) {
      if (dirname(await canonicalPath(worktree.path)) !== root) continue
      rows.push({ repo: name, path: worktree.path, branch: worktree.branch })
    }
    return rows
  })
  return found.flat().slice(0, 100)
}

/**
 * Name the directories that could hold a worktree, without asking Git.
 *
 * This is the one definition of "a repository directory": hidden directories,
 * the docs directory, and `refs/` are not repositories. Whether each directory
 * really is a registered worktree is a separate question, asked by the detail
 * request where it matters.
 * @param workspaceDir - one Workspace directory.
 * @param settings - normalized plugin settings.
 * @returns sorted entry names that are neither hidden nor the docs directory.
 */
export async function listRepositoryDirs(workspaceDir: string, settings: WorkbenchSettings): Promise<string[]> {
  let entries
  try {
    entries = await readdir(workspaceDir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter(entry => entry.isDirectory()
      && !entry.name.startsWith('.')
      && entry.name !== settings.docsDir
      && entry.name !== 'refs')
    .map(entry => entry.name)
    .sort()
}

/**
 * Scan one project root for workspace workspaces and stray worktrees.
 *
 * A directory counts as a workspace workspace when it has the `FEATURE.md` index
 * this bundle writes or when it already groups Git worktrees. A worktree counts
 * as legacy when it is registered by a main checkout in the root but sits
 * directly in the root instead of inside a workspace directory.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param options - cancellation, timeout, whether to include dirty state, and
 *   whether to stop at the lightweight card-header fields.
 * @returns workspaces, legacy worktrees, and warnings.
 */
export async function scanProject(
  root: string,
  settings: WorkbenchSettings,
  options: ScanOptions = {},
): Promise<ScanResult> {
  const describe = {
    signal: options.signal,
    timeoutMs: settings.gitTimeoutMs,
    includeStatus: options.includeStatus === true,
  }
  const warnings: string[] = []
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    entries = []
  }
  const names = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort()
  const described = await mapLimit(names.slice(0, 100), 3, async (name): Promise<ListedWorkspace | undefined> => {
    const dir = join(root, name)
    // Only directories this bundle manages are workspaces: the index file is the
    // marker. A plain folder that happens to contain clones (frontend-workspaces,
    // a monorepo, a scratch dir) must stay a folder, not become a workspace.
    if (!(await isWorkspaceDirectory(dir))) return undefined
    if (options.lightweight === true) {
      if (options.describeOnly !== undefined && options.describeOnly !== name) {
        // A Workspace this Session is not in is only a switch target: counting
        // its directories costs one readdir, and the card shows no branch.
        const names = await listRepositoryDirs(dir, settings)
        return {
          name,
          dir,
          repos: names.map(repo => ({ name: repo, repository: repo, path: join(dir, repo), branch: '' })),
          docs: [],
        }
      }
      // Repository names and branches only: docs, references, and release state
      // each cost I/O or Git calls and belong to a detail request.
      const repos = await describeWorkspaceRepos(dir, settings, { ...describe, includeStatus: false })
      return {
        name,
        dir,
        repos: repos.map(repo => ({ name: repo.name, repository: repo.repository, path: repo.path, branch: repo.branch })),
        docs: [],
      }
    }
    const [repos, docs, references, manifest] = await Promise.all([
      describeWorkspaceRepos(dir, settings, describe),
      listDocs(dir, settings),
      describeReferences(dir, { signal: options.signal, timeoutMs: settings.gitTimeoutMs }),
      readManifest(dir),
    ])
    const described = await Promise.all(repos.map(async (repo): Promise<ListedRepo> => {
      const row: ListedRepo = { name: repo.name, repository: repo.repository, path: repo.path, branch: repo.branch }
      if (repo.dirty !== undefined) row.dirty = repo.dirty
      const integrationBranch = manifest.repos[repo.name]?.integrationBranch
      if (integrationBranch !== undefined) row.integrationBranch = integrationBranch
      if (manifest.repos[repo.name]?.kind === 'contract') row.kind = 'contract'
      row.release = await releaseStatus(repo.path, describe, integrationBranch)
      return row
    }))
    return {
      name,
      dir,
      repos: described,
      docs,
      ...(references.length === 0 ? {} : { references }),
    }
  })
  const workspaces = described.filter((workspace): workspace is ListedWorkspace => workspace !== undefined)
  const workspaceNames = new Set(workspaces.map(workspace => workspace.name))
  const legacy = options.includeLegacy === false
    ? []
    : await findLegacyWorktrees(root, settings, { signal: options.signal, skip: workspaceNames })
  if (legacy.length >= 100) warnings.push('legacy list truncated at 100 entries')
  return { workspaces, legacy, warnings }
}

/**
 * List workspace workspaces and any worktree still parked directly in the project.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param exec - tool execution context.
 * @param args - optional workspace filter and dirty-state flag.
 * @returns workspaces, legacy worktrees, and warnings.
 */
export async function listFeatures(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  args: { workspace?: string; status?: boolean; scope?: 'project' | 'session' },
): Promise<ListResult> {
  const root = await resolveRoot(ctx, settings, exec)
  const scan = await scanProject(root, settings, {
    signal: exec.signal,
    includeStatus: args.status === true,
  })
  if (args.scope === 'session') {
    const bound = await boundWorkspaceName(ctx, root, exec.agent)
    if (bound === undefined) {
      return { root, workspaces: [], legacy: [], warnings: ['本会话未绑定 worktrees：当前目录不在任何需求目录内'] }
    }
    const workspace = scan.workspaces.find(candidate => candidate.name === bound)
    return {
      root,
      workspaces: workspace === undefined ? [] : [workspace],
      legacy: [],
      warnings: workspace === undefined ? [`本会话绑定在 ${bound}，但该目录没有可读取的工作树`] : scan.warnings,
    }
  }
  if (args.workspace === undefined || args.workspace === null) return { root, ...scan }
  const filter = requireWorkspaceName(args.workspace)
  const workspace = scan.workspaces.find(candidate => candidate.name === filter)
  if (workspace === undefined) throw new Error(`no worktrees directory at ${join(root, filter)}`)
  return { root, workspaces: [workspace], legacy: [], warnings: scan.warnings }
}

/**
 * Remove one worktree from a workspace workspace.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param exec - tool execution context.
 * @param args - workspace, repository, force, and deleteBranch flags.
 * @returns whether the worktree and branch were removed.
 */
export async function removeWorktree(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  args: { workspace: string; repo: string; force?: boolean; deleteBranch?: boolean },
): Promise<RemoveResult> {
  const workspace = requireWorkspaceName(args.workspace)
  const repo = requireRepositoryName(args.repo)
  const root = await resolveRoot(ctx, settings, exec)
  const workspaceDir = workspacePath(root, workspace)
  const target = join(workspaceDir, repo)
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  if (!(await pathExists(target))) throw new Error(`worktree not found: ${target}`)
  const top = await repositoryRoot(target, options)
  if (top === undefined || top !== await canonicalPath(target)) {
    throw new Error(`not a Git worktree root: ${target}`)
  }
  const entries = await worktreeEntries(target, options)
  const main = entries[0]
  if (main === undefined || await canonicalPath(main.path) === await canonicalPath(target)) {
    throw new Error(`${target} is the main checkout, not a workspace worktree; refusing to remove it`)
  }
  const branch = entries.find(entry => entry.path === target)?.branch ?? await currentBranch(target, options)
  const slot = basename(target)
  // Another Session may be developing in this very worktree; removing it would
  // leave that Session pointing at a directory that no longer exists.
  const others = (await sessionsUsing(ctx, root, target))
    .filter(row => row.sessionId !== (exec.agent?.session.id ?? ''))
  if (others.length > 0 && args.force !== true) {
    throw new Error(
      `还有 ${others.length} 个会话在这个工作树里：${others.map(row => row.sessionId).join('、')}；`
      + '确认要移除请传 force: true，它们会被切回项目根目录',
    )
  }
  const command = ['-C', main.path, 'worktree', 'remove']
  if (args.force === true) command.push('--force')
  command.push(target)
  const removal = await git(command, { ...options, allowFailure: true })
  if (!removal.ok) {
    return { ok: false, workspace, repo: slot, path: target, branch, removed: false, branchDeleted: false, message: removal.detail }
  }
  let branchDeleted = false
  let message = ''
  if (args.deleteBranch === true && branch !== '') {
    const deletion = await git(['-C', main.path, 'branch', '-D', branch], { ...options, allowFailure: true })
    branchDeleted = deletion.ok
    if (!deletion.ok) message = deletion.detail
  }
  await syncWorkspaceIndex(workspaceDir, settings, workspace, options)
  await dropRemembered(entry => entry.path === target)
  await moveSessionsOut(ctx, root, target, options.signal)
  return { ok: true, workspace, repo: slot, path: target, branch, removed: true, branchDeleted, message }
}

/**
 * Move an existing worktree into a workspace workspace.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param exec - tool execution context.
 * @param args - workspace, existing path, and optional repository name.
 * @returns source, destination, and branch.
 */
export async function adoptWorktree(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  args: { workspace: string; path: string; repo?: string },
): Promise<AdoptResult> {
  const workspace = requireWorkspaceName(args.workspace)
  const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
  if (rawPath === '') throw new Error('path is required: the existing worktree directory to move')
  const from = await canonicalPath(rawPath)
  if (!(await pathExists(from))) throw new Error(`worktree not found: ${from}`)
  const repo = requireRepositoryName(
    typeof args.repo === 'string' && args.repo.trim() !== '' ? args.repo : basename(from),
  )
  const root = await resolveRoot(ctx, settings, exec)
  const workspaceDir = workspacePath(root, workspace)
  const to = join(workspaceDir, repo)
  if (await pathExists(to)) throw new Error(`destination already exists: ${to}`)
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  const top = await repositoryRoot(from, options)
  if (top === undefined || top !== from) throw new Error(`not a Git worktree root: ${from}`)
  const entries = await worktreeEntries(from, options)
  const main = entries[0]
  if (main === undefined || await canonicalPath(main.path) === from) {
    throw new Error(`${from} is a main checkout, not a linked worktree; refusing to move it`)
  }
  const branch = entries.find(entry => entry.path === from)?.branch ?? await currentBranch(from, options)
  await mkdir(workspaceDir, { recursive: true })
  await git(['-C', main.path, 'worktree', 'move', from, to], options)
  await ensureDocsTree(workspaceDir, settings, workspace)
  await syncWorkspaceIndex(workspaceDir, settings, workspace, options)
  return { ok: true, workspace, repo, from, to, branch, message: '' }
}

/** Arguments of the workspace-level removal. */
export interface RemoveFeatureArgs {
  workspace: string
  /** `worktrees` removes every worktree but keeps docs; `all` also deletes the directory. */
  mode?: 'worktrees' | 'all'
  /** Required when any worktree has uncommitted changes. */
  force?: boolean
  /** Also delete each local branch after removing its worktree. */
  deleteBranch?: boolean
}

/** Result of removing one Worktrees directory. */
export interface RemoveFeatureResult {
  ok: boolean
  workspace: string
  workspaceDir: string
  removed: Array<{ repo: string; path: string; branch: string }>
  /** Whether `docs/` and `FEATURE.md` were kept. */
  keptDocs: boolean
  /** Whether the workspace directory itself was deleted. */
  deleted: boolean
  warnings: string[]
}

/**
 * Remove every worktree of one Worktrees directory, optionally the directory itself.
 *
 * `mode: 'worktrees'` is the recoverable half: worktrees go, `docs/` and the
 * index stay. `mode: 'all'` deletes the directory, and is refused when any
 * worktree could not be removed, so Git never keeps a registration pointing at
 * a path this call already deleted.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param exec - tool execution context.
 * @param args - workspace, mode, force, and deleteBranch.
 * @returns what was removed and what was kept.
 */
export async function removeFeatureWorktrees(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  args: RemoveFeatureArgs,
): Promise<RemoveFeatureResult> {
  const root = await resolveRoot(ctx, settings, exec)
  const workspace = requireWorkspaceName(args.workspace)
  const workspaceDir = workspacePath(root, workspace)
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  if (!(await isDirectory(workspaceDir))) throw new Error(`Workspace 目录不存在：${workspaceDir}`)
  if (!(await isWorkspaceDirectory(workspaceDir))) {
    throw new Error(`目标目录不是本插件管理的 Workspace 目录（缺 FEATURE.md）：${workspaceDir}`)
  }
  const others = (await sessionsUsing(ctx, root, workspaceDir))
    .filter(row => row.sessionId !== (exec.agent?.session.id ?? ''))
  if (others.length > 0 && args.force !== true) {
    throw new Error(
      `还有 ${others.length} 个会话在这个 Workspace 里：${others.map(row => row.sessionId).join('、')}；`
      + '确认要删除请传 force: true，它们会被切回项目根目录',
    )
  }
  const repos = await describeWorkspaceRepos(workspaceDir, settings, { ...options, includeStatus: true })
  const dirty = repos.filter(repo => repo.dirty === true).map(repo => repo.name)
  if (dirty.length > 0 && args.force !== true) {
    throw new Error(`有未提交改动，拒绝删除：${dirty.join('、')}；确认丢弃请传 force: true`)
  }
  const mode = args.mode === 'all' ? 'all' : 'worktrees'
  const removed: RemoveFeatureResult['removed'] = []
  const warnings: string[] = []
  let failures = 0
  for (const repo of repos) {
    const entries = await worktreeEntries(repo.path, options)
    const main = entries[0]
    if (main === undefined || await canonicalPath(main.path) === await canonicalPath(repo.path)) {
      warnings.push(`${repo.name}: 主检出，跳过`)
      failures += 1
      continue
    }
    const command = ['-C', main.path, 'worktree', 'remove']
    if (args.force === true) command.push('--force')
    command.push(repo.path)
    const removal = await git(command, { ...options, allowFailure: true })
    if (!removal.ok) {
      warnings.push(`${repo.name}: ${removal.detail}`)
      failures += 1
      continue
    }
    if (repo.branch !== '') {
      const base = await defaultBranch(main.path, options)
      if (base !== undefined && base !== repo.branch) {
        const ahead = await git(['-C', main.path, 'rev-list', '--count', `${base}..${repo.branch}`], {
          ...options,
          allowFailure: true,
        })
        const count = Number.parseInt(ahead.stdout.trim(), 10)
        if (Number.isFinite(count) && count > 0) {
          warnings.push(`${repo.name}: 分支 ${repo.branch} 有 ${count} 个提交未合入 ${base}（分支已保留）`)
        }
      }
    }
    if (args.deleteBranch === true && repo.branch !== '') {
      const deletion = await git(['-C', main.path, 'branch', '-D', repo.branch], { ...options, allowFailure: true })
      if (!deletion.ok) warnings.push(`${repo.name}: 分支 ${repo.branch} 删除失败：${deletion.detail}`)
    }
    removed.push({ repo: repo.name, path: repo.path, branch: repo.branch })
  }
  for (const row of removed) {
    await dropRemembered(entry => entry.path === row.path)
    await moveSessionsOut(ctx, root, row.path, options.signal)
  }
  if (mode === 'all') {
    if (failures > 0) {
      throw new Error(`有 ${failures} 个工作树未能移除，已保留目录以免留下失效的 Git 登记；请先处理：${warnings.join('；')}`)
    }
    await dropRemembered(entry => entry.workspace === workspace)
    await moveSessionsOut(ctx, root, workspaceDir, options.signal)
    await rm(workspaceDir, { recursive: true, force: true })
  } else {
    await syncWorkspaceIndex(workspaceDir, settings, workspace, options)
  }
  return {
    ok: failures === 0,
    workspace,
    workspaceDir,
    removed,
    keptDocs: mode !== 'all',
    deleted: mode === 'all',
    warnings,
  }
}

/**
 * Point a Session's working directory back at the project root, dropping the
 * Worktrees binding without touching any file.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param agent - live agent of the Session to unbind.
 * @param signal - cancellation for the directory switch.
 * @returns the new working directory.
 */
export async function unbindSession(
  ctx: WorkbenchContext,
  root: string,
  agent: AgentLike,
  signal?: AbortSignal,
): Promise<string> {
  return ctx.workingDirectory.set(agent, root, signal)
}


/**
 * Turn the common `git worktree add` refusals into an explanation the user can act on.
 *
 * The most frequent one is a branch already attached to another worktree: Git
 * only prints "is already checked out at '<path>'" and the path is the useful
 * part, because it names the worktree that has to move first.
 * @param message - error text from Git.
 * @param branch - branch that was requested.
 * @returns the friendly explanation.
 */
export function explainWorktreeFailure(message: string, branch: string): string {
  const occupied = /is already (?:checked out|used by worktree) at '([^']+)'/u.exec(message)
  if (occupied !== null) {
    return `分支 ${branch} 已被另一个工作树占用：${occupied[1]}。`
      + '换一个分支名，或先移除/解绑那个工作树。'
  }
  if (/already (?:checked out|used by worktree)/u.test(message)) {
    return `分支 ${branch} 已被另一个工作树占用：${message}`
  }
  return message
}


/**
 * Path of the worktree Git reported as already using a branch.
 * @param message - Git error text.
 * @returns the path, or undefined when the message is something else.
 */
function occupiedWorktree(message: string): string | undefined {
  const git = /is already (?:checked out|used by worktree) at '([^']+)'/u.exec(message)
  if (git !== null) return git[1]
  const ours = /(?:正被另一个工作树占用|正被主检出占用)：([^；]+)/u.exec(message)
  return ours?.[1]
}

/**
 * Compare paths that may differ only by symlink canonicalisation.
 * @param value - absolute path.
 * @returns comparison key.
 */
function canonical(value: string): string {
  return value.replace(/\/private\/var\//u, '/var/')
}
