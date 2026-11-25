/**
 * Read-only reference repositories inside a Workspace.
 *
 * A reference is a detached worktree pinned to an existing branch: it never
 * creates a local branch, never participates in PRs or releases, and exists only
 * to let the agent read another repository while developing.
 */

import { mkdir, readdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import type { ToolRunContext } from './dsh.js'
import { canonicalPath, git, isDirectory, pathExists, repositoryRoot } from './git.js'
import { isRemoteSource, nameFromRemote, requireRepositoryName, workspacePath } from './layout.js'
import { dropReference, putReference, readManifest, type WorkspaceReference } from './workspace-manifest.js'

/** How many branches an error message lists. */
const MAX_LISTED_BRANCHES = 24

/** Timeout for a first clone of a reference source. */
const CLONE_TIMEOUT_MS = 300_000

/** Input accepted by the reference tools. */
export interface ReferenceInput {
  /** Repository name; derived from source when omitted. */
  name?: string
  /** Local checkout path or Git URL. */
  source?: string
  /** Existing branch to pin; never created. */
  branch: string
  /** Directory name under refs/; defaults to the repository name. */
  slot?: string
}

/** One described reference repository. */
export interface ReferenceRow {
  slot: string
  branch: string
  ref: string
  path: string
  /** Short HEAD commit, when the checkout exists. */
  head?: string
  /** Whether the directory still exists. */
  present: boolean
}

/** Result of adding or refreshing one reference. */
export interface ReferenceOutcome extends ReferenceRow {
  status: 'added' | 'refreshed'
}

/**
 * Every branch a reference may pin, remote branches first.
 * @param repository - main checkout.
 * @param options - cancellation and timeout.
 * @returns `{ remote, local }` branch names sorted.
 */
export async function listReferenceBranches(
  repository: string,
  options: { signal?: AbortSignal, timeoutMs: number },
): Promise<{ remote: string[], local: string[] }> {
  const result = await git(['-C', repository, 'for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], options)
  if (!result.ok) return { remote: [], local: [] }
  const remote: string[] = []
  const local: string[] = []
  for (const line of result.stdout.split('\n')) {
    const name = line.trim()
    if (name === '' || name.endsWith('/HEAD')) continue
    if (name.startsWith('origin/')) remote.push(name.slice('origin/'.length))
    else if (!name.includes('/')) local.push(name)
  }
  return {
    remote: [...new Set(remote)].sort(),
    local: [...new Set(local)].sort(),
  }
}

/**
 * Resolve a reference source to its main checkout, cloning a URL when needed.
 * @param root - project root.
 * @param spec - reference input.
 * @param exec - tool execution context.
 * @param settings - normalized settings.
 * @returns the main checkout and repository root.
 */
async function resolveReferenceSource(
  root: string,
  spec: ReferenceInput,
  exec: ToolRunContext,
  settings: WorkbenchSettings,
): Promise<{ source: string, repository: string }> {
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  const name = spec.name !== undefined && spec.name.trim() !== ''
    ? requireRepositoryName(spec.name)
    : spec.source !== undefined && isRemoteSource(spec.source)
      ? nameFromRemote(spec.source)
      : spec.source !== undefined
        ? basename(spec.source)
        : undefined
  if (name === undefined) throw new Error('参考仓库需要 name 或 source')
  let source: string
  if (spec.source !== undefined && isRemoteSource(spec.source)) {
    source = await canonicalPath(join(root, name))
    if (!(await pathExists(source))) {
      const clone = await git(['clone', spec.source, source], {
        ...options,
        timeoutMs: Math.max(settings.gitTimeoutMs, CLONE_TIMEOUT_MS),
        allowFailure: true,
      })
      if (!clone.ok) throw new Error(`clone failed: ${clone.detail}`)
    }
  } else {
    source = await canonicalPath(spec.source ?? join(root, name))
    if (!(await pathExists(source))) throw new Error(`参考仓库不存在：${source}`)
  }
  const repository = await repositoryRoot(source, options)
  if (repository === undefined) throw new Error(`${source} 不是 Git 仓库`)
  return { source: repository, repository }
}

/**
 * Pick the revision a reference should pin: `origin/<branch>` when present,
 * otherwise the local branch.
 * @param repository - main checkout.
 * @param branch - requested branch name.
 * @param options - cancellation and timeout.
 * @returns the resolved revision.
 */
async function resolveRef(
  repository: string,
  branch: string,
  options: { signal?: AbortSignal, timeoutMs: number },
): Promise<string> {
  const remote = await git(['-C', repository, 'rev-parse', '--verify', `origin/${branch}`], { ...options, allowFailure: true })
  if (remote.ok) return `origin/${branch}`
  const local = await git(['-C', repository, 'rev-parse', '--verify', `refs/heads/${branch}`], { ...options, allowFailure: true })
  if (local.ok) return `refs/heads/${branch}`
  const available = await listReferenceBranches(repository, options)
  const listed = [...available.remote.map(name => `origin/${name}`), ...available.local].slice(0, MAX_LISTED_BRANCHES)
  throw new Error(`分支 ${branch} 不存在；可用分支：${listed.join('、') || '（无法读取分支列表）'}`)
}

/**
 * Add a read-only reference worktree.
 * @param root - project root.
 * @param settings - normalized settings.
 * @param exec - tool execution context.
 * @param workspace - Workspace name.
 * @param input - reference input.
 * @returns the described reference.
 */
export async function addReference(
  root: string,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  workspace: string,
  input: ReferenceInput,
): Promise<ReferenceOutcome> {
  const workspaceDir = workspacePath(root, workspace)
  if (!(await isDirectory(workspaceDir))) throw new Error(`Workspace 不存在：${workspaceDir}`)
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  const { repository } = await resolveReferenceSource(root, input, exec, settings)
  const slot = requireRepositoryName(input.slot ?? input.name ?? basename(input.source ?? ''))
  const ref = await resolveRef(repository, input.branch, options)
  const target = join(workspaceDir, 'refs', slot)
  await mkdir(join(workspaceDir, 'refs'), { recursive: true })
  if (await pathExists(target)) throw new Error(`参考仓库目录已存在：${target}`)
  const added = await git(['-C', repository, 'worktree', 'add', '--detach', target, ref], options)
  if (!added.ok) throw new Error(`添加参考仓库失败：${added.detail}`)
  const entry: WorkspaceReference = { slot, source: repository, branch: input.branch, ref }
  await putReference(workspaceDir, entry)
  const head = await git(['-C', target, 'rev-parse', '--short', 'HEAD'], options)
  return {
    slot,
    branch: input.branch,
    ref,
    path: target,
    ...(head.ok ? { head: head.stdout.trim() } : {}),
    present: true,
    status: 'added',
  }
}

/**
 * Move an existing reference to the newest commit of its branch.
 * @param root - project root.
 * @param settings - normalized settings.
 * @param exec - tool execution context.
 * @param workspace - Workspace name.
 * @param slot - reference directory name.
 * @returns the refreshed reference.
 */
export async function refreshReference(
  root: string,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  workspace: string,
  slot: string,
): Promise<ReferenceOutcome> {
  const workspaceDir = workspacePath(root, workspace)
  const manifest = await readManifest(workspaceDir)
  const entry = manifest.refs.find(item => item.slot === slot)
  if (entry === undefined) throw new Error(`没有名为 ${slot} 的参考仓库`)
  const target = join(workspaceDir, 'refs', slot)
  if (!(await isDirectory(target))) throw new Error(`参考仓库目录不存在：${target}`)
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  const fetched = await git(['-C', target, 'fetch', 'origin', entry.branch], {
    ...options,
    timeoutMs: Math.max(settings.gitTimeoutMs, 60_000),
    allowFailure: true,
  })
  if (!fetched.ok) throw new Error(`fetch 失败：${fetched.detail}`)
  const ref = `origin/${entry.branch}`
  const checked = await git(['-C', target, 'checkout', '--detach', ref], options)
  if (!checked.ok) throw new Error(`切换到最新提交失败：${checked.detail}`)
  await putReference(workspaceDir, { ...entry, ref })
  const head = await git(['-C', target, 'rev-parse', '--short', 'HEAD'], options)
  return {
    slot,
    branch: entry.branch,
    ref,
    path: target,
    ...(head.ok ? { head: head.stdout.trim() } : {}),
    present: true,
    status: 'refreshed',
  }
}

/**
 * Remove a reference worktree; a dirty reference is refused.
 * @param root - project root.
 * @param settings - normalized settings.
 * @param exec - tool execution context.
 * @param workspace - Workspace name.
 * @param slot - reference directory name.
 */
export async function removeReference(
  root: string,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  workspace: string,
  slot: string,
): Promise<void> {
  const workspaceDir = workspacePath(root, workspace)
  const target = join(workspaceDir, 'refs', slot)
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  if (await isDirectory(target)) {
    const common = await git(['-C', target, 'rev-parse', '--git-common-dir'], options)
    if (common.ok) {
      const rawCommon = common.stdout.trim()
      const gitDir = isAbsolute(rawCommon) ? rawCommon : join(target, rawCommon)
      const main = dirname(await canonicalPath(gitDir))
      const removed = await git(['-C', main, 'worktree', 'remove', target], options)
      if (!removed.ok) throw new Error(`移除参考仓库失败（有改动时请先处理）：${removed.detail}`)
    }
  }
  await dropReference(workspaceDir, slot)
}

/**
 * Describe every reference recorded in a Workspace manifest.
 * @param workspaceDir - absolute Workspace directory.
 * @param options - cancellation and timeout.
 * @returns one row per reference, including missing directories.
 */
export async function describeReferences(
  workspaceDir: string,
  options: { signal?: AbortSignal, timeoutMs: number },
): Promise<ReferenceRow[]> {
  const manifest = await readManifest(workspaceDir)
  const rows: ReferenceRow[] = []
  for (const entry of manifest.refs) {
    const target = join(workspaceDir, 'refs', entry.slot)
    const present = await isDirectory(target)
    const head = present ? await git(['-C', target, 'rev-parse', '--short', 'HEAD'], { ...options, allowFailure: true }) : undefined
    rows.push({
      slot: entry.slot,
      branch: entry.branch,
      ref: entry.ref,
      path: target,
      ...(head !== undefined && head.ok ? { head: head.stdout.trim() } : {}),
      present,
    })
  }
  return rows.sort((left, right) => left.slot.localeCompare(right.slot))
}

/**
 * Reference directory names present on disk but missing from the manifest.
 * @param workspaceDir - absolute Workspace directory.
 * @returns orphan directory names.
 */
export async function orphanReferenceDirs(workspaceDir: string): Promise<string[]> {
  const manifest = await readManifest(workspaceDir)
  try {
    const names = await readdir(join(workspaceDir, 'refs'), { withFileTypes: true })
    return names
      .filter(entry => entry.isDirectory() && !manifest.refs.some(ref => ref.slot === entry.name))
      .map(entry => entry.name)
  } catch {
    return []
  }
}
