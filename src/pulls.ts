/**
 * Pull-request collection for the panel.
 *
 * Local scanning decides which worktrees exist; this module adds what Gitee
 * knows about their branches. Network work is bounded, cached briefly, and
 * reported per repository so one failing repository never blanks the panel.
 */

import type { WorkbenchSettings } from './config.js'
import type { WorkbenchContext } from './dsh.js'
import type { PanelPulls, PanelRepoPulls } from './panel-types.js'
import { listBranchPulls, parseGiteeRemote, tokenRefForHost } from './gitee.js'
import { githubTokenRef, listGithubPulls } from './github.js'
import type { FetchLike } from './gitee.js'
import { git } from './git.js'
import { scanProjectCached } from './panel-data.js'
import { mapLimit } from './async.js'
import { publishWorkbenchChange } from './events.js'

/** Fresh window: returned without any network work. */
const CACHE_TTL_MS = 30_000

/** Stale window: returned immediately while a refresh runs in the background. */
const STALE_TTL_MS = 5 * 60_000

/** How many repositories are queried concurrently. */
const MAX_PARALLEL = 4

/** Per-request network deadline; a slow instance should not hold the panel. */
const REQUEST_TIMEOUT_MS = 9_000

/** Upper bound on repositories queried per scan. */
const MAX_REPOS = 20

/** One cached scan. */
interface CacheEntry {
  at: number
  value: PanelPulls
}

// TODO(07): the stale-while-revalidate window below is a third caching contract
// (fresh, stale-but-served, background refresh) that the shared read cache does
// not model yet; fold it in once that behaviour has tests of its own.
const cache = new Map<string, CacheEntry>()

/** Refreshes already running in the background, keyed like the cache. */
const refreshing = new Set<string>()

/**
 * Forget cached Gitee scans.
 * @param root - project root, or every root when omitted.
 */
export function invalidatePulls(root?: string): void {
  publishWorkbenchChange(root === undefined ? { kind: 'pulls' } : { kind: 'pulls', root })
  if (root === undefined) {
    cache.clear()
    refreshing.clear()
    return
  }
  for (const key of [...cache.keys()]) if (key === root || key.startsWith(`${root}|`)) cache.delete(key)
  for (const key of [...refreshing]) if (key === root || key.startsWith(`${root}|`)) refreshing.delete(key)
}

/**
 * Whether the context exposes a service without letting its absence throw.
 * @param read - service accessor.
 * @returns the service, or undefined.
 */
function optional<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/**
 * Resolve the token of one Gitee instance.
 * @param ctx - plugin context.
 * @param host - instance host.
 * @returns the token value, or undefined when none is configured.
 */
async function resolveTokenRef(ctx: WorkbenchContext, ref: string): Promise<string | undefined> {
  const credentials = optional(() => ctx.credentials)
  if (credentials === undefined) return undefined
  try {
    const resolved = await credentials.resolve(ref)
    return resolved?.value === undefined || resolved.value === '' ? undefined : resolved.value
  } catch {
    return undefined
  }
}

/**
 * Collect pull requests for every workspace repository of a project.
 * @param ctx - plugin context carrying the credential seam.
 * @param settings - normalized plugin settings.
 * @param options - project root, cache bypass, cancellation, and fetch override.
 * @returns per-workspace pull lists plus the token state.
 */
export async function collectPulls(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  options: {
    root: string
    refresh?: boolean
    signal?: AbortSignal
    fetchImpl?: FetchLike
    /** `session` limits the query to the bound Workspace; `project` covers all. */
    scope?: 'session' | 'project'
    /** Workspace to query when scope is `session`. */
    onlyFeature?: string
  },
): Promise<PanelPulls> {
  const key = `${options.root}|${options.scope ?? 'project'}|${options.onlyFeature ?? ''}`
  const cached = cache.get(key)
  const age = cached === undefined ? Number.POSITIVE_INFINITY : Date.now() - cached.at
  if (cached !== undefined && options.refresh !== true) {
    if (age < CACHE_TTL_MS) return cached.value
    if (age < STALE_TTL_MS) {
      // Stale-while-revalidate: show the previous states now, refresh behind it.
      if (!refreshing.has(key)) {
        refreshing.add(key)
        void buildPulls(ctx, settings, key, options).catch(() => undefined).finally(() => refreshing.delete(key))
      }
      return cached.value
    }
  }
  return buildPulls(ctx, settings, key, options)
}

/**
 * Build one pull snapshot and cache it.
 * @param ctx - plugin context.
 * @param settings - normalized settings.
 * @param key - cache key.
 * @param options - scan options.
 * @returns the fresh snapshot.
 */
async function buildPulls(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  key: string,
  options: { root: string; refresh?: boolean; signal?: AbortSignal; fetchImpl?: FetchLike; scope?: 'session' | 'project'; onlyFeature?: string },
): Promise<PanelPulls> {
  const scan = await scanProjectCached(options.root, settings, {
    includeStatus: false,
    signal: options.signal,
  })
  const notes: string[] = []
  const giteeTokens = new Map<string, string | undefined>()
  for (const host of settings.giteeHosts) giteeTokens.set(host, await resolveTokenRef(ctx, tokenRefForHost(host)))
  const githubTokens = new Map<string, string | undefined>()
  for (const host of settings.githubHosts) githubTokens.set(host, await resolveTokenRef(ctx, githubTokenRef(host)))
  if (giteeTokens.size === 0 && githubTokens.size === 0) {
    notes.push('未配置 PR 实例：在设置里填写 Gitee / GitHub 实例域名后 PR 列才可用')
  } else if (giteeTokens.size > 0 && [...giteeTokens.values()].every(value => value === undefined)) {
    notes.push(`未配置 Gitee token：在设置里为 ${settings.giteeHosts.join('、')} 填入 token 后 PR 列才可用`)
  }
  if (githubTokens.size > 0 && [...githubTokens.values()].every(value => value === undefined)) {
    notes.push('未配置 GitHub token：在设置里为 GitHub 实例填 token 后，GitHub 仓库的 PR 才可查询')
  }

  // One row per repository, fetched concurrently: sequential network calls made
  // the PR column take many seconds on a slow instance.
  const scoped = options.onlyFeature === undefined
    ? scan.workspaces.slice(0, 10)
    : scan.workspaces.filter(workspace => workspace.name === options.onlyFeature)
  const jobs: Array<{ workspaceIndex: number, repo: { name: string, path: string, branch: string } }> = []
  for (const [workspaceIndex, workspace] of scoped.entries()) {
    for (const repo of workspace.repos) {
      if (jobs.length >= MAX_REPOS) break
      jobs.push({ workspaceIndex, repo: { name: repo.name, path: repo.path, branch: repo.branch } })
    }
  }
  const truncated = jobs.length >= MAX_REPOS && scoped.reduce((sum, workspace) => sum + workspace.repos.length, 0) > MAX_REPOS

  const rows = await mapLimit(jobs, MAX_PARALLEL, async (job): Promise<PanelRepoPulls> => {
    const repo = job.repo
    const remote = await git(['-C', repo.path, 'remote', 'get-url', 'origin'], {
      signal: options.signal,
      timeoutMs: settings.gitTimeoutMs,
      allowFailure: true,
    })
    const parsed = remote.ok ? parseGiteeRemote(remote.stdout) : undefined
    if (parsed === undefined) {
      return {
        repo: repo.name,
        host: '',
        ownerRepo: '',
        branch: repo.branch,
        pulls: [],
        error: remote.ok ? '无法解析 origin' : '没有 origin 远端',
      }
    }
    const ownerRepo = `${parsed.owner}/${parsed.repo}`
    const isGithub = settings.githubHosts.includes(parsed.host)
    const isGitee = settings.giteeHosts.includes(parsed.host)
    if (!isGithub && !isGitee) {
      return {
        repo: repo.name,
        host: parsed.host,
        ownerRepo,
        branch: repo.branch,
        pulls: [],
        error: `${parsed.host} 不在 PR 实例列表里（Gitee 或 GitHub）`,
      }
    }
    const token = isGithub ? githubTokens.get(parsed.host) : giteeTokens.get(parsed.host)
    if (token === undefined) {
      // The project-level note explains the missing token; repeating it per
      // repository would bury the useful rows.
      return { repo: repo.name, host: parsed.host, ownerRepo, branch: repo.branch, pulls: [] }
    }
    const request = {
      repository: parsed,
      branch: repo.branch,
      token,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
    }
    const result = isGithub ? await listGithubPulls(request) : await listBranchPulls(request)
    const row: PanelRepoPulls = {
      repo: repo.name,
      host: parsed.host,
      ownerRepo,
      branch: repo.branch,
      pulls: result.pulls,
    }
    if (result.error !== undefined) row.error = result.error
    return row
  })

  const workspaces: PanelPulls['workspaces'] = scoped.map((workspace, workspaceIndex) => ({
    workspace: workspace.name,
    repos: rows.filter((_row, index) => jobs[index]?.workspaceIndex === workspaceIndex),
  }))
  if (truncated) notes.push(`PR 查询已达到 ${MAX_REPOS} 个仓库上限，其余未查询`)
  const value: PanelPulls = {
    tokenConfigured: [...giteeTokens.values(), ...githubTokens.values()].some(value => value !== undefined),
    workspaces,
    notes,
    scannedAt: new Date().toISOString(),
  }
  cache.set(key, { at: Date.now(), value })
  return value
}
