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

/** How long one Gitee scan is reused. */
const CACHE_TTL_MS = 30_000

/** Upper bound on repositories queried per scan. */
const MAX_REPOS = 20

/** One cached scan. */
interface CacheEntry {
  at: number
  value: PanelPulls
}

const cache = new Map<string, CacheEntry>()

/**
 * Forget cached Gitee scans.
 * @param root - project root, or every root when omitted.
 */
export function invalidatePulls(root?: string): void {
  if (root === undefined) cache.clear()
  else cache.delete(root)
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
 * Collect pull requests for every feature repository of a project.
 * @param ctx - plugin context carrying the credential seam.
 * @param settings - normalized plugin settings.
 * @param options - project root, cache bypass, cancellation, and fetch override.
 * @returns per-feature pull lists plus the token state.
 */
export async function collectPulls(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  options: { root: string; refresh?: boolean; signal?: AbortSignal; fetchImpl?: FetchLike },
): Promise<PanelPulls> {
  const cached = cache.get(options.root)
  if (options.refresh !== true && cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.value
  }
  const scan = await scanProjectCached(options.root, settings, {
    includeStatus: false,
    includeLegacy: false,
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
  const jobs: Array<{ featureIndex: number, repo: { name: string, path: string, branch: string } }> = []
  for (const [featureIndex, feature] of scan.features.slice(0, 10).entries()) {
    for (const repo of feature.repos) {
      if (jobs.length >= MAX_REPOS) break
      jobs.push({ featureIndex, repo: { name: repo.name, path: repo.path, branch: repo.branch } })
    }
  }
  const truncated = jobs.length >= MAX_REPOS && scan.features.reduce((sum, feature) => sum + feature.repos.length, 0) > MAX_REPOS

  const rows = await mapLimit(jobs, 4, async (job): Promise<PanelRepoPulls> => {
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
      timeoutMs: 6_000,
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

  const features: PanelPulls['features'] = scan.features.slice(0, 10).map((feature, featureIndex) => ({
    feature: feature.name,
    repos: rows.filter((_row, index) => jobs[index]?.featureIndex === featureIndex),
  }))
  if (truncated) notes.push(`PR 查询已达到 ${MAX_REPOS} 个仓库上限，其余未查询`)
  const value: PanelPulls = {
    tokenConfigured: [...giteeTokens.values(), ...githubTokens.values()].some(value => value !== undefined),
    features,
    notes,
    scannedAt: new Date().toISOString(),
  }
  cache.set(options.root, { at: Date.now(), value })
  return value
}