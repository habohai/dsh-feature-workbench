/**
 * Gitee V5 API access for the panel's PR column.
 *
 * The token lives in the credential store, not in plugin configuration. Repos
 * are resolved from each worktree's `origin` remote, so a workspace usually needs
 * no extra mapping. Every call is bounded by a timeout and reports a readable
 * error instead of failing the whole panel.
 */

/** Credential reference used for the SaaS instance (kept stable across versions). */
export const GITEE_TOKEN_REF = 'GITEE_TOKEN'

/**
 * API root of one Gitee instance.
 * @param host - instance host, optionally with a port.
 * @returns the v5 API base below that host.
 */
export function giteeApiBase(host: string): string {
  return `https://${host}/api/v5`
}

/**
 * Credential reference that stores the token of one instance.
 *
 * `gitee.com` keeps the historical `GITEE_TOKEN`; every other instance gets a
 * derived name, so one machine can hold tokens for several Gitee deployments.
 * @param host - instance host, optionally with a port.
 * @returns a POSIX-identifier credential reference.
 */
export function tokenRefForHost(host: string): string {
  if (host === 'gitee.com') return GITEE_TOKEN_REF
  const slug = host.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 40)
  return `GITEE_TOKEN_${slug === '' ? 'HOST' : slug}`
}

/** Per-request deadline for one Gitee call. */
const REQUEST_TIMEOUT_MS = 9_000

/** One instance and owner/repo triple parsed from a remote URL. */
export interface GiteeRepository {
  host: string
  owner: string
  repo: string
}

/** One pull request shown in the panel. */
export interface PullSummary {
  number: number
  title: string
  state: string
  /** Source (head) branch. */
  branch: string
  /** Target (base) branch. */
  base: string
  url: string
  updatedAt: string
}

/** Injected fetch, so tests can drive the client without network. */
export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/** Remote URL forms for HTTPS and SSH, with the instance host captured. */
const REMOTE_PATTERNS: readonly RegExp[] = [
  /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/iu,
  /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/iu,
  /^ssh:\/\/git@([^/:]+)(?::(\d+))?\/([^/]+)\/([^/]+?)(?:\.git)?$/iu,
]

/**
 * Parse a Git remote URL.
 *
 * The host is returned rather than assumed: whether it is a Gitee instance is a
 * configuration question (`giteeHosts`), so the same parser serves the SaaS
 * instance and a private deployment.
 * @param url - output of `git remote get-url origin`.
 * @returns instance host plus owner and repository, or undefined for an unparsable URL.
 */
export function parseGiteeRemote(url: string): GiteeRepository | undefined {
  const trimmed = url.trim()
  for (const pattern of REMOTE_PATTERNS) {
    const match = pattern.exec(trimmed)
    if (match === null) continue
    // HTTPS/SSH-with-port forms carry a port group; the short SSH form does not.
    const hasPort = match.length === 5
    const host = (hasPort && match[2] !== undefined ? `${match[1]}:${match[2]}` : match[1]).toLowerCase()
    const owner = hasPort ? match[3] : match[2]
    const repo = hasPort ? match[4] : match[3]
    return { host, owner, repo }
  }
  return undefined
}

/**
 * Read one field of a JSON object.
 * @param value - candidate object.
 * @param key - field name.
 * @returns the field when it is a string.
 */
function stringField(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' ? field : undefined
}

/**
 * Read one nested string field.
 * @param value - candidate object.
 * @param outer - outer field name.
 * @param inner - inner field name.
 * @returns the nested field when it is a string.
 */
function nestedString(value: unknown, outer: string, inner: string): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  return stringField((value as Record<string, unknown>)[outer], inner)
}

/**
 * Normalize one API pull object into the panel's shape.
 * @param raw - one element of the API response.
 * @returns the summary, or undefined when the payload lacks an identity.
 */
export function summarizePull(raw: unknown): PullSummary | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const number = typeof record.number === 'number' ? record.number : Number(record.number)
  if (!Number.isFinite(number) || number <= 0) return undefined
  const title = stringField(record, 'title') ?? `PR #${number}`
  const state = stringField(record, 'state') ?? 'unknown'
  const branch = nestedString(record, 'head', 'ref') ?? ''
  const base = nestedString(record, 'base', 'ref') ?? nestedString(record, 'base', 'label') ?? ''
  const url = stringField(record, 'html_url') ?? stringField(record, 'url') ?? ''
  const updatedAt = stringField(record, 'updated_at') ?? ''
  return { number, title, state, branch, base, url, updatedAt }
}

/**
 * Whether a pull belongs to a workspace branch.
 * @param pull - normalized pull.
 * @param branch - branch checked out in the worktree.
 * @returns whether the pull's head is that branch.
 */
export function pullMatchesBranch(pull: PullSummary, branch: string): boolean {
  return branch !== '' && pull.branch === branch
}

/** Wait before one retry. */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Turn an HTTP failure into a readable line.
 * @param status - response status.
 * @returns the message shown in the panel.
 */
function httpFailure(status: number): string {
  if (status === 401 || status === 403) return `Gitee 拒绝访问（HTTP ${status}）：检查 token 权限或频率限制`
  if (status === 404) return 'Gitee 返回 404：仓库不存在，或 token 无权访问'
  if (status === 429) return 'Gitee 限流（HTTP 429）：稍后重试，或减少同时刷新的仓库'
  if (status >= 500) return `Gitee 网关错误（HTTP ${status}）：稍后重试`
  return `Gitee API 失败（HTTP ${status}）`
}

/**
 * List the pull requests of one repository whose head is a given branch.
 * @param options - repository, branch, token, fetch implementation, and cancellation.
 * @returns matching pulls sorted by update time; `error` explains a failure.
 */
export async function listBranchPulls(options: {
  repository: GiteeRepository
  branch: string
  token: string
  fetchImpl?: FetchLike
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<{ pulls: PullSummary[]; error?: string }> {
  const { host, owner, repo } = options.repository
  const url = new URL(`${giteeApiBase(host)}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`)
  url.searchParams.set('state', 'all')
  url.searchParams.set('sort', 'updated')
  url.searchParams.set('direction', 'desc')
  url.searchParams.set('per_page', '50')
  // Gitee's documented auth for the v5 API; the URL never reaches a log line here.
  url.searchParams.set('access_token', options.token)
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
  // One retry for transient failures (timeout, 429/5xx, non-JSON gateway pages).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
    let response: Awaited<ReturnType<FetchLike>>
    try {
      response = await fetchImpl(url.toString(), { headers: { accept: 'application/json' }, signal })
    } catch (error) {
      if (options.signal?.aborted === true) throw error
      const message = `Gitee 请求失败：${error instanceof Error ? error.message : String(error)}`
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
      return { pulls: [], error: httpFailure(response.status) }
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      if (attempt === 0) {
        await sleep(300)
        continue
      }
      return { pulls: [], error: `Gitee 返回了无法解析的响应（HTTP ${response.status}）` }
    }
    if (!Array.isArray(payload)) return { pulls: [], error: 'Gitee 返回了非预期的响应结构' }
    const pulls: PullSummary[] = []
    for (const entry of payload) {
      const pull = summarizePull(entry)
      if (pull === undefined || !pullMatchesBranch(pull, options.branch)) continue
      pulls.push(pull)
    }
    pulls.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    return { pulls }
  }
  return { pulls: [], error: 'Gitee 请求失败：重试后仍未成功' }
}
