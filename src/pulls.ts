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
  const scan = await scanProject(options.root, settings, { signal: options.signal })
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
      const isGithub = settings.githubHosts.includes(parsed.host)
      const isGitee = settings.giteeHosts.includes(parsed.host)
      if (!isGithub && !isGitee) {
        repos.push({
          repo: repo.name,
          host: parsed.host,
          ownerRepo,
          branch: repo.branch,
          pulls: [],
          error: `${parsed.host} 不在 PR 实例列表里（Gitee 或 GitHub）`,
        })
        continue
      }
      const token = isGithub ? githubTokens.get(parsed.host) : giteeTokens.get(parsed.host)
      if (token === undefined) {
        // The project-level note explains the missing token; repeating it per
        // repository would bury the useful rows.
        repos.push({ repo: repo.name, host: parsed.host, ownerRepo, branch: repo.branch, pulls: [] })
        continue
      }
      const result = isGithub
        ? await listGithubPulls({
          repository: parsed,
          branch: repo.branch,
          token,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
          timeoutMs: 8_000,
        })
        : await listBranchPulls({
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
    tokenConfigured: [...giteeTokens.values(), ...githubTokens.values()].some(value => value !== undefined),
    features,
    notes,
    scannedAt: new Date().toISOString(),
  }
  cache.set(options.root, { at: Date.now(), value })
  return value
}