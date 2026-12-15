/**
 * Git and filesystem primitives.
 *
 * Every Git call runs through {@link git} so cancellation, timeouts, output
 * bounds, and error text stay consistent. Nothing here mutates configuration or
 * assumes a particular repository layout.
 */

import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { createLimiter } from './async.js'

const run = promisify(execFile)

/** Output cap for one Git invocation. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

/** Default number of Git processes allowed to run at once. */
export const DEFAULT_GIT_CONCURRENCY = 4

/** Every Git process queues at this one limiter, so the cap is global. */
const gitLimiter = createLimiter(DEFAULT_GIT_CONCURRENCY)

/**
 * Change how many Git processes may run at once.
 *
 * One page open used to start dozens of processes at the same time; the cap is
 * read from the plugin settings and applied to every call because this module is
 * the only place that spawns Git.
 * @param limit - new cap; below one is treated as one.
 */
export function configureGitConcurrency(limit: number): void {
  gitLimiter.setLimit(limit)
}

/**
 * Current concurrency cap.
 * @returns the cap in force.
 */
export function gitConcurrencyLimit(): number {
  return gitLimiter.limit
}

/** Observed use of the Git concurrency cap. */
export interface GitConcurrencyState {
  /** Cap in force. */
  limit: number
  /** Calls holding a slot right now. */
  active: number
  /** Highest number of calls that held a slot at once since the last reset. */
  peak: number
}

/**
 * Read the limiter's current and peak occupancy.
 * @returns the limiter state.
 */
export function gitConcurrencyState(): GitConcurrencyState {
  return { limit: gitLimiter.limit, active: gitLimiter.active(), peak: gitLimiter.peak() }
}

/** Forget the observed peak, so one test can measure its own calls. */
export function resetGitConcurrencyPeak(): void {
  gitLimiter.resetPeak()
}

/** Cancellation and timeout shared by a group of Git calls. */
export interface GitOptions {
  signal?: AbortSignal
  timeoutMs?: number
  allowFailure?: boolean
}

/** Outcome of one Git invocation. */
export interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
  detail: string
}

/** One registered worktree from `git worktree list --porcelain`. */
export interface WorktreeEntry {
  path: string
  head: string
  branch: string
  bare: boolean
  detached: boolean
  locked: boolean
}

/** How many Git processes one request started, grouped by subcommand. */
export interface GitCallStats {
  /** Every invocation, including the ones that failed. */
  total: number
  /** Invocation count per subcommand, such as `status` or `worktree list`. */
  byCommand: Record<string, number>
}

const emptyStats = (): GitCallStats => ({ total: 0, byCommand: {} })

/** Counters are process-wide on purpose: a test resets them around one request. */
let stats: GitCallStats = emptyStats()

/**
 * Read a snapshot of the Git invocations since the last reset.
 *
 * The panel's cost is measured in Git processes, so tests assert on this rather
 * than on internals. Each call returns a copy.
 * @returns total count and the count per subcommand.
 */
export function gitCallStats(): GitCallStats {
  return { total: stats.total, byCommand: { ...stats.byCommand } }
}

/** Forget every counted invocation. */
export function resetGitCallStats(): void {
  stats = emptyStats()
}

/**
 * Name the Git subcommand an argument vector runs.
 *
 * Global options (`-C <dir>`, `-c <key=value>`, ...) come before the
 * subcommand; worktree and remote subcommands are named with their action so a
 * regression can tell `worktree list` from `worktree add`.
 * @param args - argument vector, without the leading `git`.
 * @returns the classification key.
 */
function commandOf(args: readonly string[]): string {
  const withValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'])
  let index = 0
  while (index < args.length) {
    const arg = args[index] ?? ''
    if (withValue.has(arg)) {
      index += 2
      continue
    }
    if (arg.startsWith('-')) {
      index += 1
      continue
    }
    break
  }
  const command = args[index] ?? 'unknown'
  const action = args[index + 1]
  if (['worktree', 'remote', 'stash', 'submodule'].includes(command)
    && action !== undefined && !action.startsWith('-')) {
    return `${command} ${action}`
  }
  return command
}

/**
 * Whether a path exists, without throwing for permission errors on the parent.
 * @param target - absolute path.
 * @returns whether `stat` succeeded.
 */
export async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/**
 * Whether a path exists and is a directory.
 * @param target - absolute path.
 * @returns whether the path is a directory.
 */
export async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve a path to its canonical form, tolerating a missing last segment.
 * Git reports canonical worktree paths, so comparisons need the same form.
 * @param target - path to resolve.
 * @returns the canonical absolute path.
 */
export async function canonicalPath(target: string): Promise<string> {
  const absolute = resolve(target)
  try {
    return await realpath(absolute)
  } catch {
    try {
      return join(await realpath(dirname(absolute)), basename(absolute))
    } catch {
      return absolute
    }
  }
}

/**
 * Whether `child` is `parent` or lies beneath it.
 * @param child - candidate path.
 * @param parent - containing directory.
 * @returns whether containment holds.
 */
export function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/**
 * Run one Git command.
 * @param args - argument vector, without the leading `git`.
 * @param options - cancellation, timeout, and failure policy.
 * @returns the captured output and failure detail.
 */
export async function git(args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
  const { signal, timeoutMs = 120_000, allowFailure = false } = options
  const command = commandOf(args)
  stats.total += 1
  stats.byCommand[command] = (stats.byCommand[command] ?? 0) + 1
  try {
    // Queue behind the global cap: a request that reads many worktrees must not
    // start every process at once. The call's own timeout applies once it runs.
    const { stdout, stderr } = await gitLimiter.run(() => run('git', args as string[], {
      signal,
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: MAX_OUTPUT_BYTES,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }))
    return { ok: true, stdout, stderr, detail: '' }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
    if (failure.name === 'AbortError' || failure.code === 'ABORT_ERR' || signal?.aborted === true) throw error
    const stdout = typeof failure.stdout === 'string' ? failure.stdout : ''
    const stderr = typeof failure.stderr === 'string' ? failure.stderr : ''
    const detail = (stderr.trim() || stdout.trim() || failure.message || 'unknown git failure')
      .split('\n')
      .slice(0, 8)
      .join('\n')
    if (allowFailure) return { ok: false, stdout, stderr, detail }
    throw new Error(`git ${args.join(' ')} failed: ${detail}`)
  }
}

/**
 * Whether a Git failure means the commit is not in this clone.
 *
 * A stale panel selection or an unfetched branch produces exactly these; both are
 * worth one fetch-and-retry instead of a raw "bad object" error.
 * @param detail - stderr from the failed command.
 * @returns whether the object is missing locally.
 */
export function isMissingObject(detail: string): boolean {
  return /bad object|unknown revision|bad revision|not a valid object name|could not get object info/iu.test(detail)
}

/**
 * Run one read command, fetching once when it fails because a commit is missing.
 * @param directory - repository worktree to read from.
 * @param args - Git arguments after `-C <directory>`.
 * @param options - signal and timeout for both attempts.
 * @returns the successful result.
 * @throws the original failure when a fetch does not make the object appear.
 */
export async function gitWithFetchRetry(
  directory: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<GitResult> {
  const first = await git(['-C', directory, ...args], { ...options, allowFailure: true })
  if (first.ok) return first
  if (!isMissingObject(first.detail)) throw new Error(`git ${args.join(' ')} failed: ${first.detail}`)
  // The commit may simply not be fetched yet: pull every remote-tracking ref once.
  await git(['-C', directory, 'fetch', '--all', '--prune'], {
    ...options,
    timeoutMs: Math.max(options.timeoutMs ?? 0, 60_000),
    allowFailure: true,
  })
  const second = await git(['-C', directory, ...args], { ...options, allowFailure: true })
  if (second.ok) return second
  if (isMissingObject(second.detail)) {
    throw new Error(`本地没有这个提交（${args.join(' ')}）：可能来自别的仓库/分支，或还没 fetch；点「刷新」重新拉取后再试`)
  }
  throw new Error(`git ${args.join(' ')} failed: ${second.detail}`)
}

/**
 * Parse `git worktree list --porcelain` output.
 * @param stdout - command output.
 * @returns one record per registered worktree.
 */
export function parseWorktreeList(stdout: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let current: WorktreeEntry | undefined
  const flush = (): void => {
    if (current !== undefined) entries.push(current)
    current = undefined
  }
  for (const line of stdout.split('\n')) {
    if (line === '') {
      flush()
      continue
    }
    const space = line.indexOf(' ')
    const key = space < 0 ? line : line.slice(0, space)
    const value = space < 0 ? '' : line.slice(space + 1)
    if (key === 'worktree') {
      flush()
      current = { path: value, head: '', branch: '', bare: false, detached: false, locked: false }
      continue
    }
    if (current === undefined) continue
    if (key === 'HEAD') current.head = value
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//u, '')
    else if (key === 'bare') current.bare = true
    else if (key === 'detached') current.detached = true
    else if (key === 'locked') current.locked = true
  }
  flush()
  return entries
}

/**
 * Resolve the top-level directory of the repository containing `path`.
 * @param path - any directory inside a repository.
 * @param options - cancellation and timeout.
 * @returns the canonical top-level directory, or undefined outside a repository.
 */
export async function repositoryRoot(path: string, options: GitOptions = {}): Promise<string | undefined> {
  const result = await git(['-C', path, 'rev-parse', '--show-toplevel'], { ...options, allowFailure: true })
  if (!result.ok) return undefined
  const top = result.stdout.trim()
  return top === '' ? undefined : canonicalPath(top)
}

/**
 * Whether a directory is itself a bare repository.
 *
 * A bare repository has no work tree, so `repositoryRoot()` cannot name it;
 * the common Git directory and the worktree host live in one directory. Only
 * the repository root qualifies — a subdirectory of a normal checkout is not
 * bare.
 * @param path - candidate directory.
 * @param options - cancellation and timeout.
 * @returns whether `path` is a bare repository root.
 */
export async function isBareRepository(path: string, options: GitOptions = {}): Promise<boolean> {
  const result = await git(['-C', path, 'rev-parse', '--is-bare-repository'], { ...options, allowFailure: true })
  return result.ok && result.stdout.trim() === 'true'
}

/**
 * List the worktrees registered by the repository containing `path`.
 * @param path - repository directory.
 * @param options - cancellation and timeout.
 * @returns registered worktrees, main checkout first; empty outside a repository.
 */
export async function worktreeEntries(path: string, options: GitOptions = {}): Promise<WorktreeEntry[]> {
  const result = await git(['-C', path, 'worktree', 'list', '--porcelain'], { ...options, allowFailure: true })
  return result.ok ? parseWorktreeList(result.stdout) : []
}

/**
 * Whether a local branch exists.
 * @param repository - repository directory.
 * @param branch - branch name.
 * @param options - cancellation and timeout.
 * @returns whether `refs/heads/<branch>` resolves.
 */
export async function branchExists(repository: string, branch: string, options: GitOptions = {}): Promise<boolean> {
  const result = await git(['-C', repository, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
    ...options,
    allowFailure: true,
  })
  return result.ok
}

/**
 * Whether a fully qualified ref resolves in a repository.
 * @param repository - repository directory.
 * @param ref - full ref name, such as `refs/remotes/origin/main`.
 * @param options - cancellation and timeout.
 * @returns whether the ref exists.
 */
export async function refExists(repository: string, ref: string, options: GitOptions = {}): Promise<boolean> {
  const result = await git(['-C', repository, 'rev-parse', '--verify', '--quiet', ref], {
    ...options,
    allowFailure: true,
  })
  return result.ok
}

/**
 * Current branch of a checkout, or an empty string for a detached HEAD.
 * @param path - checkout directory.
 * @param options - cancellation and timeout.
 * @returns the abbreviated branch name.
 */
export async function currentBranch(path: string, options: GitOptions = {}): Promise<string> {
  const result = await git(['-C', path, 'rev-parse', '--abbrev-ref', 'HEAD'], { ...options, allowFailure: true })
  if (!result.ok) return ''
  const branch = result.stdout.trim()
  return branch === 'HEAD' ? '' : branch
}

/**
 * Whether a checkout has staged, unstaged, or untracked changes.
 * @param path - checkout directory.
 * @param options - cancellation and timeout.
 * @returns whether `git status --porcelain` reported anything.
 */
export async function isDirty(path: string, options: GitOptions = {}): Promise<boolean> {
  const result = await git(['-C', path, 'status', '--porcelain'], { ...options, allowFailure: true })
  return result.ok && result.stdout.trim() !== ''
}

/** Branch and working-tree state read in one Git call. */
export interface CheckoutState {
  /** Checked-out branch, or an empty string for a detached HEAD. */
  branch: string
  /** Whether the working tree or index has any change. */
  dirty: boolean
}

/**
 * Read a checkout's branch and dirty state with one `git status` call.
 *
 * `status --porcelain=v2 --branch` prints the branch header and every changed
 * path, so this replaces two separate Git invocations per worktree.
 * @param path - checkout directory.
 * @param options - cancellation and timeout.
 * @returns the parsed state; both fields are empty/false when Git fails.
 */
export async function checkoutState(path: string, options: GitOptions = {}): Promise<CheckoutState> {
  const result = await git(['-C', path, 'status', '--porcelain=v2', '--branch'], { ...options, allowFailure: true })
  if (!result.ok) return { branch: '', dirty: false }
  let branch = ''
  let dirty = false
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim()
      branch = value === '(detached)' ? '' : value
      continue
    }
    if (line.trim() !== '' && !line.startsWith('#')) dirty = true
  }
  return { branch, dirty }
}

/**
 * Name of the repository's default branch, for "is this work merged?" checks.
 *
 * Prefers `origin/HEAD`, then `main`, then `master`. Returns undefined when the
 * checkout has no recognisable default branch.
 * @param repository - any checkout of the repository.
 * @param options - cancellation and timeout.
 * @returns the branch name, without the remote prefix.
 */
export async function defaultBranch(
  repository: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const remoteHead = await git(['-C', repository, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
    ...options,
    allowFailure: true,
  })
  if (remoteHead.ok) {
    const value = remoteHead.stdout.trim()
    const slash = value.indexOf('/')
    return slash >= 0 ? value.slice(slash + 1) : value
  }
  for (const candidate of ['main', 'master']) {
    const local = await git(['-C', repository, 'rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`], {
      ...options,
      allowFailure: true,
    })
    if (local.ok) return candidate
  }
  return undefined
}
