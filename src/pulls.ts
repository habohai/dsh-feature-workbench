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
import type { FetchLike } from './gitee.js'
import { git } from './git.js'
import { scanProject } from './workspaces.js'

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
async function resolveToken(ctx: WorkbenchContext, host: string): Promise<string | undefined> {
  const credentials = optional(() => ctx.credentials)
  if (credentials === undefined) return undefined
  try {
    const resolved = await credentials.resolve(tokenRefForHost(host))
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
  const scan = await scanProject(options.root, settings, { signal: options.signal })
  const notes: string[] = []
  const tokens = new Map<string, string | undefined>()
  for (const host of settings.giteeHosts) tokens.set(host, await resolveToken(ctx, host))
  if (tokens.size === 0) notes.push('未配置 Gitee 实例：在设置里填写实例域名后 PR 列才可用')
  else if ([...tokens.values()].every(value => value === undefined)) {
    notes.push(`未配置 Gitee token：在设置里为 ${settings.giteeHosts.join('、')} 填入 token 后 PR 列才可用`)
  }
  let budget = MAX_REPOS
  let truncated = false
  const features: PanelPulls['features'] = []
  for (const feature of scan.features.slice(0, 10)) {
    const repos: PanelRepoPulls[] = []
    for (const repo of feature.repos) {
      if (budget <= 0) {
        truncated = true
        break
      }
      budget -= 1
      const remote = await git(['-C', repo.path, 'remote', 'get-url', 'origin'], {
        signal: options.signal,
        timeoutMs: settings.gitTimeoutMs,
        allowFailure: true,
      })
      const parsed = remote.ok ? parseGiteeRemote(remote.stdout) : undefined
      if (parsed === undefined) {
        repos.push({
          repo: repo.name,
          host: '',
          ownerRepo: '',
          branch: repo.branch,
          pulls: [],
          error: remote.ok ? '无法解析 origin' : '没有 origin 远端',
        })
        continue
      }
      const ownerRepo = `${parsed.owner}/${parsed.repo}`
      if (!settings.giteeHosts.includes(parsed.host)) {
        repos.push({
          repo: repo.name,
          host: parsed.host,
          ownerRepo,
          branch: repo.branch,
          pulls: [],
          error: `${parsed.host} 不在 Gitee 实例列表里`,
        })
        continue
      }
      const token = tokens.get(parsed.host)
      if (token === undefined) {
        // The project-level note explains the missing token; repeating it per
        // repository would bury the useful rows.
        repos.push({ repo: repo.name, host: parsed.host, ownerRepo, branch: repo.branch, pulls: [] })
        continue
      }
      const result = await listBranchPulls({
        repository: parsed,
        branch: repo.branch,
        token,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
        timeoutMs: 8_000,
      })
      const row: PanelRepoPulls = {
        repo: repo.name,
        host: parsed.host,
        ownerRepo,
        branch: repo.branch,
        pulls: result.pulls,
      }
      if (result.error !== undefined) row.error = result.error
      repos.push(row)
    }
    features.push({ feature: feature.name, repos })
    if (truncated) break
  }
  if (truncated) notes.push(`PR 查询已达到 ${MAX_REPOS} 个仓库上限，其余未查询`)
  const value: PanelPulls = {
    tokenConfigured: [...tokens.values()].some(value => value !== undefined),
    features,
    notes,
    scannedAt: new Date().toISOString(),
  }
  cache.set(options.root, { at: Date.now(), value })
  return value
}