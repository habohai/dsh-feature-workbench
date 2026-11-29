/**
 * Session ↔ workspace binding.
 *
 * A Session owns the workspace workspace its working directory points into: inside
 * `<project>/<workspace>[/<repository>]` it belongs to that workspace. Nothing extra
 * is stored — the working directory is already event-sourced by the Harness,
 * and this derivation is all the panel and the tools need.
 */

import { join, relative, sep } from 'node:path'
import type { AgentLike, WorkbenchContext } from './dsh.js'
import { canonicalPath, isDirectory, pathExists } from './git.js'
import { isWorkspaceDirectory } from './docs.js'
import { requireWorkspaceName } from './layout.js'
import type { SessionRecordLike } from './dsh.js'

/** One bound workspace. */
export interface BoundWorkspace {
  /** Workspace directory name. */
  workspace: string
  /** Repository directory inside the workspace, or an empty string at the workspace level. */
  repo: string
  /** Canonical working directory that produced the binding. */
  cwd: string
}

/**
 * Read a Session's committed working directory without failing.
 * @param ctx - plugin context.
 * @param session - Session record or agent session.
 * @returns the directory, or an empty string when unavailable.
 */
function cwdOf(ctx: WorkbenchContext, session: { header?: { cwd?: string } }): string {
  try {
    const cwd = ctx.workingDirectory.get(session as never)
    if (typeof cwd === 'string' && cwd !== '') return cwd
  } catch {
    // fall through to the header
  }
  return typeof session.header?.cwd === 'string' ? session.header.cwd : ''
}

/**
 * Derive the workspace a Session belongs to.
 * @param ctx - plugin context carrying the working-directory service.
 * @param root - canonical project root.
 * @param session - Session record (live Session or the registry's record).
 * @returns the binding, or undefined when the Session is outside a workspace.
 */
export async function boundWorkspaceOf(
  ctx: WorkbenchContext,
  root: string,
  session: SessionRecordLike | AgentLike['session'] | undefined,
): Promise<BoundWorkspace | undefined> {
  if (session === undefined) return undefined
  const raw = cwdOf(ctx, session as { header?: { cwd?: string } })
  if (raw === '') return undefined
  const cwd = await canonicalPath(raw)
  if (!(await isDirectory(cwd))) return undefined
  if (cwd !== root && !cwd.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) return undefined
  const parts = relative(root, cwd).split(sep).filter(part => part !== '')
  const workspace = parts[0]
  if (workspace === undefined) return undefined
  try {
    requireWorkspaceName(workspace)
  } catch {
    return undefined
  }
  if (!(await isWorkspaceDirectory(join(root, workspace)))) return undefined
  return { workspace, repo: parts[1] ?? '', cwd }
}

/**
 * Derive the calling agent's bound workspace name.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param agent - calling agent.
 * @returns the workspace name, or undefined when unbound.
 */
export async function boundWorkspaceName(
  ctx: WorkbenchContext,
  root: string,
  agent: AgentLike | undefined,
): Promise<string | undefined> {
  const bound = await boundWorkspaceOf(ctx, root, agent?.session)
  return bound?.workspace
}