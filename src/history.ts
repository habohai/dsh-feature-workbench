/**
 * Branch history and working-tree changes for one repository worktree.
 *
 * Everything here is local: the commit list, each commit's patch, and the three
 * working-tree groups (staged, unstaged, untracked). No remote is contacted, so
 * the panel never depends on a provider's file API.
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import { git, gitWithFetchRetry } from './git.js'

/** One commit row of the history list. */
export interface CommitRow {
  sha: string
  short: string
  author: string
  at: string
  subject: string
}

/** Group a working-tree change belongs to. */
export type ChangeGroup = 'staged' | 'unstaged' | 'untracked'

/** One changed file in the working tree. */
export interface ChangeFile {
  path: string
  added: number
  deleted: number
  binary: boolean
  group: ChangeGroup
}

/** Branch history page plus the current working-tree state. */
export interface HistoryPage {
  branch: string
  head: string
  /** Absolute repository worktree the paths belong to. */
  worktree: string
  commits: CommitRow[]
  hasMore: boolean
  changes: ChangeFile[]
}

/** One patch result. */
export interface PatchResult {
  patch: string
  truncated: boolean
  binary?: boolean
}

/** Cap on returned patch bytes. */
const PATCH_MAX_BYTES = 512 * 1024

/** Cap on files listed per branch, and on untracked files inspected. */
const FILE_MAX = 500

/** Cap on an untracked file read for its all-added patch. */
const UNTRACKED_MAX_BYTES = 512 * 1024

/**
 * Parse `--numstat -z` output.
 * @param stdout - git output.
 * @param group - group to tag every row with.
 * @returns changed files.
 */
function parseNumstat(stdout: string, group: ChangeGroup): ChangeFile[] {
  const files: ChangeFile[] = []
  for (const record of stdout.split('\0')) {
    if (record === '') continue
    const [addedRaw, deletedRaw, ...pathParts] = record.split('\t')
    if (pathParts.length === 0) continue
    const binary = addedRaw === '-' || deletedRaw === '-'
    files.push({
      path: pathParts.join('\t'),
      added: binary ? 0 : Number(addedRaw),
      deleted: binary ? 0 : Number(deletedRaw),
      binary,
      group,
    })
  }
  return files
}

/**
 * Whether the repository has at least one commit.
 * @param dir - repository worktree.
 * @param options - timeout and cancellation.
 * @returns whether HEAD resolves.
 */
async function hasHead(dir: string, options: { signal?: AbortSignal; timeoutMs?: number }): Promise<boolean> {
  const result = await git(['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD'], { ...options, allowFailure: true })
  return result.ok && result.stdout.trim() !== ''
}

/**
 * List the newest commits of the checked-out branch plus the working-tree state.
 * @param dir - repository worktree.
 * @param settings - normalized settings.
 * @param options - pagination and cancellation.
 * @returns the page.
 */
export async function listHistory(
  dir: string,
  settings: WorkbenchSettings,
  options: { skip?: number; limit?: number; signal?: AbortSignal },
): Promise<HistoryPage> {
  const skip = Math.max(0, Math.floor(options.skip ?? 0))
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 20)))
  const gitOptions = { signal: options.signal, timeoutMs: settings.gitTimeoutMs }
  const [branchResult, headResult] = await Promise.all([
    git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { ...gitOptions, allowFailure: true }),
    git(['-C', dir, 'rev-parse', '--short', 'HEAD'], { ...gitOptions, allowFailure: true }),
  ])
  const branch = branchResult.ok ? branchResult.stdout.trim() : ''
  const head = headResult.ok ? headResult.stdout.trim() : ''
  const commits: CommitRow[] = []
  let hasMore = false
  if (head !== '') {
    const log = await git([
      '-C', dir, 'log', `--skip=${skip}`, '-n', String(limit + 1),
      '--format=%H%x00%h%x00%an%x00%aI%x00%s%x00',
    ], { ...gitOptions, timeoutMs: Math.max(settings.gitTimeoutMs, 30_000) })
    // Each commit is one line of five NUL-separated fields; git appends a
    // newline after every record, so the next SHA starts that line.
    for (const rawLine of log.stdout.split('\n')) {
      const line = rawLine.replace(/\0+$/u, '')
      if (line.trim() === '') continue
      const [sha = '', short = '', author = '', at = '', ...rest] = line.split('\0')
      if (sha.trim() === '') continue
      commits.push({
        sha: sha.trim(),
        short: short.trim(),
        author: author.trim(),
        at: at.trim(),
        subject: rest.join('\0').trim(),
      })
    }
    if (commits.length > limit) {
      commits.length = limit
      hasMore = true
    }
  }

  const changes: ChangeFile[] = []
  const staged = await git(['-C', dir, 'diff', '--cached', '--numstat', '--no-renames', '-z'], { ...gitOptions, allowFailure: true })
  if (staged.ok) changes.push(...parseNumstat(staged.stdout, 'staged'))
  const unstaged = await git(['-C', dir, 'diff', '--numstat', '--no-renames', '-z'], { ...gitOptions, allowFailure: true })
  if (unstaged.ok) changes.push(...parseNumstat(unstaged.stdout, 'unstaged'))
  const untracked = await git(['-C', dir, 'ls-files', '--others', '--exclude-standard', '-z'], { ...gitOptions, allowFailure: true })
  if (untracked.ok) {
    let inspected = 0
    for (const path of untracked.stdout.split('\0')) {
      if (path === '') continue
      if (inspected >= FILE_MAX) break
      inspected += 1
      const absolute = join(dir, path)
      try {
        const info = await stat(absolute)
        if (!info.isFile()) continue
        const bytes = await readFile(absolute)
        const binary = bytes.includes(0)
        const text = binary ? '' : bytes.toString('utf8')
        changes.push({
          path,
          added: binary ? 0 : text.split('\n').length - (text === '' || text.endsWith('\n') ? 1 : 0),
          deleted: 0,
          binary,
          group: 'untracked',
        })
      } catch {
        // A vanished or unreadable untracked path contributes nothing.
      }
    }
  }
  return { branch, head, worktree: dir, commits, hasMore, changes }
}

/** One file changed by a commit. */
export interface CommitFile {
  path: string
  added: number
  deleted: number
  binary: boolean
}

/**
 * List the files one commit changed.
 * @param dir - repository worktree.
 * @param settings - normalized settings.
 * @param rev - commit hash.
 * @param signal - cancellation.
 * @returns the changed files.
 */
export async function commitFiles(
  dir: string,
  settings: WorkbenchSettings,
  rev: string,
  signal?: AbortSignal,
): Promise<CommitFile[]> {
  // A merge commit's default patch is a combined diff, which is empty for a
  // clean merge even though the stat below lists what the merge brought in.
  // Read every commit against its first parent so the file list and patch
  // describe the same change.
  const result = await gitWithFetchRetry(dir, ['show', '--diff-merges=first-parent', '--numstat', '--no-renames', '--format=', '-z', rev], {
    signal,
    timeoutMs: Math.max(settings.gitTimeoutMs, 30_000),
  })
  return parseNumstat(result.stdout, 'staged').map(file => ({
    path: file.path,
    added: file.added,
    deleted: file.deleted,
    binary: file.binary,
  }))
}

/**
 * Return one commit's patch.
 * @param dir - repository worktree.
 * @param settings - normalized settings.
 * @param rev - commit hash.
 * @param signal - cancellation.
 * @returns the patch.
 */
export async function commitPatch(
  dir: string,
  settings: WorkbenchSettings,
  rev: string,
  signal?: AbortSignal,
  file?: string,
): Promise<PatchResult> {
  // No commit header: the panel shows the commit metadata itself, and the patch
  // must start at `diff --git` so its line numbers belong to the file.
  const args = ['show', '--diff-merges=first-parent', '--no-color', '--unified=3', '--format=', rev]
  if (file !== undefined && file !== '') args.push('--', file)
  const result = await gitWithFetchRetry(dir, args, {
    signal,
    timeoutMs: Math.max(settings.gitTimeoutMs, 30_000),
  })
  const truncated = Buffer.byteLength(result.stdout, 'utf8') > PATCH_MAX_BYTES
  return { patch: truncated ? result.stdout.slice(0, PATCH_MAX_BYTES) : result.stdout, truncated }
}

/**
 * Return one working-tree file's patch.
 * @param dir - repository worktree.
 * @param settings - normalized settings.
 * @param group - staged, unstaged, or untracked.
 * @param path - repository-relative path.
 * @param signal - cancellation.
 * @returns the patch.
 */
export async function worktreePatch(
  dir: string,
  settings: WorkbenchSettings,
  group: ChangeGroup,
  path: string,
  signal?: AbortSignal,
): Promise<PatchResult> {
  const gitOptions = { signal, timeoutMs: Math.max(settings.gitTimeoutMs, 30_000) }
  if (group === 'untracked') {
    const bytes = await readFile(join(dir, path))
    if (bytes.includes(0)) return { patch: '', truncated: false, binary: true }
    const truncated = bytes.byteLength > UNTRACKED_MAX_BYTES
    const text = bytes.subarray(0, UNTRACKED_MAX_BYTES).toString('utf8')
    const lines = text.split('\n')
    const count = text === '' || text.endsWith('\n') ? lines.length - 1 : lines.length
    const body = lines.slice(0, count).map(line => `+${line}`).join('\n')
    return {
      patch: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${count} @@\n${body}`,
      truncated,
    }
  }
  const args = ['-C', dir, 'diff', '--no-color', '--unified=3']
  if (group === 'staged') args.push('--cached')
  args.push('--', path)
  const result = await git(args, gitOptions)
  const truncated = Buffer.byteLength(result.stdout, 'utf8') > PATCH_MAX_BYTES
  return { patch: truncated ? result.stdout.slice(0, PATCH_MAX_BYTES) : result.stdout, truncated }
}
