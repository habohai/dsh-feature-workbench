/**
 * GitHub pull requests, the counterpart of the Gitee column.
 *
 * GitHub differs from Gitee in two ways that matter here: the REST root is
 * `api.github.com` rather than `<host>/api/v5`, and the token travels in an
 * `Authorization` header instead of the query string. Everything else follows
 * the same shape as `gitee.ts` so the panel stays provider-agnostic.
 */

import type { FetchLike, PullSummary } from './gitee.js'

/** Credential reference used for github.com. */
export const GITHUB_TOKEN_REF = 'GITHUB_TOKEN'

/** Per-request deadline for one GitHub call. */
const REQUEST_TIMEOUT_MS = 9_000

/**
 * API root of one GitHub instance.
 * @param host - `github.com` or a GitHub Enterprise host.
 * @returns the REST API base.
 */
export function githubApiBase(host: string): string {
  return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`
}

/**
 * Credential reference that stores the token of one GitHub instance.
 *
 * `github.com` keeps the stable `GITHUB_TOKEN`; enterprise hosts get a derived
 * name so one machine can hold several tokens.
 * @param host - instance host.
 * @returns a POSIX-identifier credential reference.
 */
export function githubTokenRef(host: string): string {
  if (host === 'github.com') return GITHUB_TOKEN_REF
  const slug = host.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 40)
  return `GITHUB_TOKEN_${slug === '' ? 'HOST' : slug}`
}

/** One GitHub instance and owner/repo triple. */
export interface GithubRepository {
  host: string
  owner: string
  repo: string
}

/**
 * Normalize one entry of the GitHub pull list response.
 * @param raw - one entry from `GET /repos/{owner}/{repo}/pulls`.
 * @param branch - branch the pull must target; used when the API filter is loose.
 * @returns the summarized pull, or undefined when the entry is unusable.
 */
export function summarizeGithubPull(raw: unknown, branch: string): PullSummary | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const entry = raw as Record<string, unknown>
  const number = typeof entry.number === 'number' ? entry.number : Number(entry.number)
  if (!Number.isFinite(number)) return undefined
  const head = entry.head !== null && typeof entry.head === 'object' ? entry.head as Record<string, unknown> : {}
  const headBranch = typeof head.ref === 'string' ? head.ref : ''
  if (headBranch !== '' && headBranch !== branch) return undefined
  const merged = entry.merged_at !== null && entry.merged_at !== undefined
  const state = merged ? 'merged' : (typeof entry.state === 'string' ? entry.state : 'open')
  return {
    number,
    title: typeof entry.title === 'string' ? entry.title : '',
    state,
    branch: headBranch,
    base: typeof entry.base === 'object' && entry.base !== null && typeof (entry.base as { ref?: unknown }).ref === 'string'
      ? (entry.base as { ref: string }).ref
      : '',
    url: typeof entry.html_url === 'string' ? entry.html_url : '',
    updatedAt: typeof entry.updated_at === 'string' ? entry.updated_at : '',
  }
}

/**
 * List the pull requests of one GitHub repository whose head is a branch.
 * @param options - repository, branch, token, fetch implementation, and cancellation.
 * @returns matching pulls sorted by update time; `error` explains a failure.
 */
/** Wait before one retry. */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function listGithubPulls(options: {
  repository: GithubRepository
  branch: string
  token: string
  fetchImpl?: FetchLike
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<{ pulls: PullSummary[]; error?: string }> {
  const { host, owner, repo } = options.repository
  const url = new URL(`${githubApiBase(host)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`)
  url.searchParams.set('state', 'all')
  url.searchParams.set('sort', 'updated')
  url.searchParams.set('direction', 'desc')
  url.searchParams.set('per_page', '50')
  url.searchParams.set('head', `${owner}:${options.branch}`)
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
  // One retry for transient failures (timeout, 429/5xx, non-JSON gateway pages).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    let response
    try {
      response = await fetchImpl(url.toString(), {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${options.token}`,
          'user-agent': 'dsh-feature-workbench',
          'x-github-api-version': '2022-11-28',
        },
        signal,
      })
    } catch (error) {
      if (options.signal?.aborted === true) throw error
      const message = `GitHub 请求失败：${error instanceof Error ? error.message : String(error)}`
      if (attempt === 0) {
        await sleep(400)
        continue
      }
      return { pulls: [], error: message }
    }
    if (!response.ok) {
      if (attempt === 0 && (response.status === 429 || response.status >= 500)) {
        await sleep(600)
        continue
      }
      const hint = response.status === 401 ? 'token 无效或已过期'
        : response.status === 403 ? 'token 权限不足或触发限流'
          : response.status === 404 ? '仓库不存在或 token 无权访问'
            : response.status === 429 ? '限流，稍后重试'
              : 'GitHub 返回错误'
      return { pulls: [], error: `${hint}（HTTP ${response.status}）` }
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      if (attempt === 0) {
        await sleep(300)
        continue
      }
      return { pulls: [], error: `GitHub 返回了无法解析的响应（HTTP ${response.status}）` }
    }
    if (!Array.isArray(payload)) return { pulls: [], error: 'GitHub 返回了非预期的响应结构' }
    const pulls: PullSummary[] = []
    for (const entry of payload) {
      const pull = summarizeGithubPull(entry, options.branch)
      if (pull !== undefined) pulls.push(pull)
    }
    pulls.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    return { pulls }
  }
  return { pulls: [], error: 'GitHub 请求失败：重试后仍未成功' }
}
