/**
 * Local, commit-only diff of a pull request's branch range.
 *
 * A PR is a source branch against a target branch; both refs usually exist in
 * the local repository, so the changed-file list never needs the provider's file
 * API. Diffs are computed between the merge base and the head ref (three-dot),
 * which is exactly the PR's own change set.
 */

import type { WorkbenchSettings } from './config.js'
import { git, gitWithFetchRetry } from './git.js'
import { integrationBranchOf } from './workspace-manifest.js'

/** One file in the changed-file list. */
export interface DiffFile {
  path: string
  added: number
  deleted: number
  binary: boolean
}

/** Result of a changed-file listing. */
export interface DiffSummary {
  /** Ref actually used for the target side (e.g. `origin/master`). */
  baseRef: string
  /** Ref actually used for the source side (e.g. `feat/x`). */
  headRef: string
  /** Absolute repository worktree the paths are relative to. */
  worktree: string
  files: DiffFile[]
  /** Whether the list was cut by the file cap. */
  truncated: boolean
  /** Explanation when a merged/closed PR has no local range. */
  note?: string
}

/** Result of one file comparison. */
export interface DiffPatch {
  baseRef: string
  headRef: string
  patch: string
  truncated: boolean
}

/** Cap on returned patch bytes; larger diffs are cut with `truncated`. */
const PATCH_MAX_BYTES = 512 * 1024

/** Cap on listed files; `truncated` reports the cut. */
const FILE_MAX = 500

/**
 * Verify that a ref exists in the repository.
 * @param dir - repository worktree.
 * @param ref - candidate ref.
 * @param options - timeout and cancellation.
 * @returns whether `ref` resolves to a commit.
 */
async function hasRef(
  dir: string,
  ref: string,
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<boolean> {
  if (ref.trim() === '') return false
  const result = await git(['-C', dir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
    ...options,
    allowFailure: true,
  })
  return result.ok && result.stdout.trim() !== ''
}

/**
 * Pick the first existing ref from the candidates.
 * @param dir - repository worktree.
 * @param candidates - preferred refs in order.
 * @param options - timeout and cancellation.
 * @returns the ref, or undefined when none exists.
 */
async function firstRef(
  dir: string,
  candidates: string[],
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (candidate.trim() === '') continue
    if (await hasRef(dir, candidate, options)) return candidate
  }
  return undefined
}

/**
 * Resolve the two sides of a PR range locally.
 *
 * The head prefers the checked-out branch (the Workspace's own work), falling
 * back to its remote-tracking ref and finally HEAD. The base prefers the remote
 * target branch; when the PR payload has no target, the configured integration
 * branch is used, then the remote trunk.
 * @param dir - repository worktree.
 * @param settings - normalized settings.
 * @param workspaceDir - Workspace directory, for the integration-branch fallback.
 * @param slot - repository slot.
 * @param base - PR target branch (may be empty).
 * @param head - PR source branch (may be empty).
 * @param signal - cancellation.
 * @returns resolved refs.
 */
export async function resolveRange(
  dir: string,
  settings: WorkbenchSettings,
  workspaceDir: string,
  slot: string,
  base: string,
  head: string,
  signal?: AbortSignal,
): Promise<{ baseRef: string; headRef: string }> {
  const options = { signal, timeoutMs: settings.gitTimeoutMs }
  const integration = await integrationBranchOf(workspaceDir, slot)
  const baseRef = base === ''
    // No target branch in the payload: fall back to the configured integration
    // branch, then the remote trunk.
    ? await firstRef(dir, [
      integration === undefined ? '' : `origin/${integration}`,
      integration ?? '',
      'origin/HEAD',
      'origin/master',
      'origin/main',
      'master',
      'main',
    ], options)
    // An explicit target must exist locally; silently comparing another branch
    // would show the wrong files.
    : await firstRef(dir, [`origin/${base}`, base], options)
  if (baseRef === undefined) {
    throw new Error(`本地没有目标分支 ${base === '' ? '（origin 主干）' : `origin/${base}`}，请先 fetch 或设置集成发布分支`)
  }
  const headRef = await firstRef(dir, [
    head,
    ...(head === '' ? ['HEAD'] : [`origin/${head}`]),
  ], options)
  if (headRef === undefined) {
    throw new Error(`本地没有源分支 ${head}，请先 fetch 该分支`)
  }
  return { baseRef, headRef }
}

/**
 * Find the merge commit that brought a PR head into the base branch.
 * @param dir - repository worktree.
 * @param settings - normalized settings.
 * @param baseRef - target ref.
 * @param headRef - source ref (may be gone after a merge).
 * @param number - PR number, used as a message fallback.
 * @param signal - cancellation.
 * @returns the merge commit, when one can be identified.
 */
async function findMergeCommit(
  dir: string,
  settings: WorkbenchSettings,
  baseRef: string,
  headRef: string,
  number: number | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const options = { signal, timeoutMs: Math.max(settings.gitTimeoutMs, 30_000), allowFailure: true }
  if (headRef !== '') {
    const ancestry = await git(['-C', dir, 'rev-list', '--ancestry-path', '--merges', '--reverse', '--max-count=1', `${headRef}..${baseRef}`], options)
    const sha = ancestry.ok ? ancestry.stdout.trim() : ''
    if (sha !== '') return sha
  }
  if (number !== undefined) {
    const byMessage = await git(['-C', dir, 'log', '--merges', '--format=%H', '-n', '1', `--grep=#${number}`, baseRef], options)
    const sha = byMessage.ok ? byMessage.stdout.trim() : ''
    if (sha !== '') return sha
  }
  return undefined
}

/**
 * List the files a PR range changed.
 * @param dir - repository worktree.
 * @param settings - normalized settings.
 * @param workspaceDir - Workspace directory.
 * @param slot - repository slot.
 * @param base - PR target branch.
 * @param head - PR source branch.
 * @param signal - cancellation.
 * @returns changed files and the resolved refs.
 */
export async function listPrFiles(
  dir: string,
  settings: WorkbenchSettings,
  workspaceDir: string,
  slot: string,
  base: string,
  head: string,
  signal?: AbortSignal,
  options: { state?: string, number?: number } = {},
): Promise<DiffSummary> {
  const { baseRef, headRef } = await resolveRange(dir, settings, workspaceDir, slot, base, head, signal)
  if (baseRef === '') {
    throw new Error(`本地没有目标分支 ${base === '' ? '' : `origin/${base}`}，先 fetch 或设置集成发布分支`)
  }
  const result = await gitWithFetchRetry(dir, ['diff', '--numstat', '--no-renames', '-z', `${baseRef}...${headRef}`], {
    signal,
    timeoutMs: Math.max(settings.gitTimeoutMs, 30_000),
  })
  const files: DiffFile[] = []
  // -z records are NUL separated: "<added>\t<deleted>\t<path>".
  for (const record of result.stdout.split('\0')) {
    if (record === '') continue
    const [addedRaw, deletedRaw, ...pathParts] = record.split('\t')
    if (pathParts.length === 0) continue
    const path = pathParts.join('\t')
    const binary = addedRaw === '-' || deletedRaw === '-'
    files.push({
      path,
      added: binary ? 0 : Number(addedRaw),
      deleted: binary ? 0 : Number(deletedRaw),
      binary,
    })
  }
  files.sort((left, right) => left.path.localeCompare(right.path))
  let note: string | undefined
  if (files.length === 0 && (options.state === 'merged' || options.state === 'closed')) {
    // The PR's commits already sit in the target branch, so the three-dot range
    // is empty. Recover the merge commit that brought them in, when there is one.
    const merge = await findMergeCommit(dir, settings, baseRef, headRef, options.number, signal)
    if (merge !== undefined) {
      const merged = await git(['-C', dir, 'diff', '--numstat', '--no-renames', '-z', `${merge}^1`, merge], {
        signal,
        timeoutMs: Math.max(settings.gitTimeoutMs, 30_000),
      })
      for (const record of merged.stdout.split('\0')) {
        if (record === '') continue
        const [addedRaw, deletedRaw, ...pathParts] = record.split('\t')
        if (pathParts.length === 0) continue
        const binary = addedRaw === '-' || deletedRaw === '-'
        files.push({
          path: pathParts.join('\t'),
          added: binary ? 0 : Number(addedRaw),
          deleted: binary ? 0 : Number(deletedRaw),
          binary,
        })
      }
      files.sort((left, right) => left.path.localeCompare(right.path))
      note = options.state === 'merged'
        ? `PR 已合入，已用合并提交 ${merge.slice(0, 8)} 展示改动`
        : `PR 已关闭，已用合并提交 ${merge.slice(0, 8)} 展示改动`
    } else {
      note = options.state === 'merged'
        ? '该 PR 已合入目标分支，本地没有可对比的分支范围（可能是 squash/rebase 合入）'
        : '该 PR 已关闭，本地没有可对比的分支范围'
    }
  }
  const truncated = files.length > FILE_MAX
  return {
    baseRef,
    headRef,
    worktree: dir,
    files: truncated ? files.slice(0, FILE_MAX) : files,
    truncated,
    ...(note === undefined ? {} : { note }),
  }
}

/**
 * Compare one file across the PR range.
 * @param dir - repository worktree.
 * @param settings - normalized settings.
 * @param baseRef - resolved target ref.
 * @param headRef - resolved source ref.
 * @param path - repository-relative file path.
 * @param signal - cancellation.
 * @returns the unified diff text.
 */
export async function prFilePatch(
  dir: string,
  settings: WorkbenchSettings,
  baseRef: string,
  headRef: string,
  path: string,
  signal?: AbortSignal,
): Promise<DiffPatch> {
  if (baseRef === '') throw new Error('本地没有可比对的目标分支')
  const result = await gitWithFetchRetry(dir, ['diff', '--no-color', '--unified=3', `${baseRef}...${headRef}`, '--', path], {
    signal,
    timeoutMs: Math.max(settings.gitTimeoutMs, 30_000),
  })
  const patch = result.stdout
  const truncated = Buffer.byteLength(patch, 'utf8') > PATCH_MAX_BYTES
  return {
    baseRef,
    headRef,
    patch: truncated ? patch.slice(0, PATCH_MAX_BYTES) : patch,
    truncated,
  }
}
