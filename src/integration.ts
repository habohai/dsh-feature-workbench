/**
 * Integration/release branch status.
 *
 * Feature branches are merged into a shared branch (for example `dev`) that the
 * dev/test environment deploys. The plugin never creates, merges, or pushes it:
 * this module only reports whether the feature is already contained in
 * `origin/<branch>` and how far the two have drifted, based on refs already
 * fetched — refreshing is an explicit action.
 */

import { join } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import type { ToolRunContext } from './dsh.js'
import { git } from './git.js'
import { workspacePath } from './layout.js'
import { integrationBranchOf } from './workspace-manifest.js'

/** State of one repository's release target. */
export type ReleaseState = 'direct' | 'same' | 'missing' | 'merged' | 'pending'

/** Status reported for one repository. */
export interface ReleaseStatus {
  /** Configured branch name; absent when the repository releases directly. */
  branch?: string
  state: ReleaseState
  /** Commits present on the feature branch but not on the release branch. */
  ahead?: number
  /** Commits present on the release branch but not on the feature branch. */
  behind?: number
}

/**
 * Describe how a feature branch relates to its integration branch.
 * @param worktree - repository worktree path.
 * @param options - cancellation and timeout.
 * @param integrationBranch - configured branch name, when any.
 * @returns the release state.
 */
export async function releaseStatus(
  worktree: string,
  options: { signal?: AbortSignal, timeoutMs: number },
  integrationBranch?: string,
): Promise<ReleaseStatus> {
  if (integrationBranch === undefined || integrationBranch.trim() === '') return { state: 'direct' }
  const branch = integrationBranch.trim()
  const head = await git(['-C', worktree, 'rev-parse', '--abbrev-ref', 'HEAD'], { ...options, allowFailure: true })
  const feature = head.ok ? head.stdout.trim() : ''
  if (feature === branch) return { branch, state: 'same' }
  const remoteRef = `origin/${branch}`
  const remote = await git(['-C', worktree, 'rev-parse', '--verify', remoteRef], { ...options, allowFailure: true })
  if (!remote.ok) return { branch, state: 'missing' }
  const contained = await git(['-C', worktree, 'merge-base', '--is-ancestor', 'HEAD', remoteRef], { ...options, allowFailure: true })
  if (contained.ok) return { branch, state: 'merged' }
  const counts = await git(['-C', worktree, 'rev-list', '--left-right', '--count', `HEAD...${remoteRef}`], { ...options, allowFailure: true })
  if (!counts.ok) return { branch, state: 'pending' }
  const [ahead, behind] = counts.stdout.trim().split(/\s+/u).map(value => Number(value))
  return {
    branch,
    state: 'pending',
    ...(Number.isFinite(ahead) ? { ahead } : {}),
    ...(Number.isFinite(behind) ? { behind } : {}),
  }
}


/**
 * Fetch the integration branch and recompute its status.
 *
 * Fetching is explicit: the panel shows stale status until the user asks for
 * fresh remote state, because the shared branch moves with other developers.
 * @param root - project root.
 * @param settings - normalized settings.
 * @param exec - tool execution context.
 * @param workspace - Workspace name.
 * @param slot - repository worktree directory name.
 * @returns the refreshed status.
 */
export async function refreshIntegrationStatus(
  root: string,
  settings: WorkbenchSettings,
  exec: ToolRunContext,
  workspace: string,
  slot: string,
): Promise<ReleaseStatus> {
  const workspaceDir = workspacePath(root, workspace)
  const branch = await integrationBranchOf(workspaceDir, slot)
  if (branch === undefined || branch === '') return { state: 'direct' }
  const target = join(workspaceDir, slot)
  const options = { signal: exec.signal, timeoutMs: settings.gitTimeoutMs }
  const fetched = await git(['-C', target, 'fetch', 'origin', branch], {
    ...options,
    timeoutMs: Math.max(settings.gitTimeoutMs, 60_000),
    allowFailure: true,
  })
  if (!fetched.ok) throw new Error(`fetch origin ${branch} 失败：${fetched.detail}`)
  return releaseStatus(target, options, branch)
}
