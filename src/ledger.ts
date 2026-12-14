/**
 * The plugin-owned binding ledger.
 *
 * A Workspace belongs to at most one Session. DSH's own stores (session cwd,
 * projections) are only evidence for reconciliation and for refreshing display
 * names; this file is the authority, so a restart or a DSH format change cannot
 * lose who owns what.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { canonicalPath } from './git.js'
import { isWorkspaceDirectory } from './docs.js'
import { publishWorkbenchChange } from './events.js'
import { pluginHomeDir } from './plugin-home.js'

/** How a binding came into being. */
export type BindingSource = 'create' | 'bind' | 'assign' | 'switch' | 'adopt' | 'cwd'

/** One Workspace's owner. */
export interface WorkspaceBinding {
  owner: string
  /** Title snapshot at bind time, so a closed Session still has a name. */
  ownerTitle?: string
  boundAt: string
  updatedAt: string
  source: BindingSource
  /** The owner was not running yet; apply the cwd when it appears. */
  pending?: boolean
  /**
   * Set by a release: the entry stays owned by nobody.
   *
   * The previous owner's stored header still names this directory, so keeping the
   * entry is what stops the projection rebuild from handing the Workspace back.
   */
  releasedFrom?: string
  releasedAt?: string
}

/** Per-Session display metadata the ledger maintains. */
export interface SessionMeta {
  title?: string
  lastSeenAt: string
  cwd?: string
  /** Session this one was migrated into, so the old one can still be archived. */
  supersededBy?: string
}

/**
 * Tombstone left behind when a Workspace loses its owner.
 *
 * The entry stays in the ledger owned by nobody: a Session's stored header still
 * names the directory, and the panel rebuilds ownership from those projections,
 * so a deleted binding came straight back on the next load. Explicit releases
 * and the read-path reconciliation both use this constructor, so the two cannot
 * disagree about what a released Workspace looks like.
 * @param previous - binding being released, when the ledger had one.
 * @param now - ISO timestamp of the release.
 * @returns the released binding.
 */
export function releasedBinding(
  previous: WorkspaceBinding | undefined,
  now = new Date().toISOString(),
): WorkspaceBinding {
  const releasedFrom = previous === undefined
    ? undefined
    : previous.owner !== '' ? previous.owner : previous.releasedFrom
  return {
    owner: '',
    boundAt: previous?.boundAt ?? now,
    ...(releasedFrom === undefined ? {} : { releasedFrom }),
    releasedAt: now,
    updatedAt: now,
    source: 'bind',
  }
}

/** Bindings for one project root. */
export interface ProjectLedger {
  workspaces: Record<string, WorkspaceBinding>
  sessions: Record<string, SessionMeta>
}

/** On-disk ledger shape. */
interface LedgerFile {
  version: 2
  projects: Record<string, ProjectLedger>
}

/** Serialises writes so concurrent updates never interleave. */
let writeChain: Promise<void> = Promise.resolve()

/**
 * Path of the ledger file.
 * @returns absolute path under the plugin home.
 */
export function ledgerFile(): string {
  return join(pluginHomeDir(), 'bindings.json')
}

/**
 * Read the ledger, tolerating a missing or corrupt file.
 * @returns the parsed ledger, never undefined.
 */
export async function readLedger(): Promise<LedgerFile> {
  try {
    const raw = await readFile(ledgerFile(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<LedgerFile>
    const projects: Record<string, ProjectLedger> = {}
    for (const [root, project] of Object.entries(parsed.projects ?? {})) {
      projects[root] = {
        workspaces: { ...(project?.workspaces ?? {}) },
        sessions: { ...(project?.sessions ?? {}) },
      }
    }
    return { version: 2, projects }
  } catch {
    return { version: 2, projects: {} }
  }
}

/**
 * Write the ledger atomically, queued behind earlier writes.
 * @param ledger - value to persist.
 */
function writeLedger(ledger: LedgerFile): Promise<void> {
  const run = async (): Promise<void> => {
    const target = ledgerFile()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
  const task = writeChain.then(run, run)
  writeChain = task.catch(() => undefined)
  return task
}

/**
 * Run one read-modify-write cycle against the ledger.
 * @param mutate - changes to apply to the in-memory copy.
 */
async function update(mutate: (ledger: LedgerFile) => void): Promise<LedgerFile> {
  const ledger = await readLedger()
  mutate(ledger)
  await writeLedger(ledger)
  return ledger
}

/**
 * Run one read-modify-write cycle, writing only when the copy really changed.
 *
 * Read paths reconcile the ledger against disk. Most reads find it already
 * consistent, and rewriting an identical file would still touch the inode and
 * wake every connected panel.
 * @param mutate - changes to apply; returns whether anything was changed.
 * @returns whether the file was written.
 */
async function updateWhenChanged(mutate: (ledger: LedgerFile) => boolean): Promise<boolean> {
  const ledger = await readLedger()
  if (!mutate(ledger)) return false
  await writeLedger(ledger)
  return true
}

/**
 * Project entry, created on demand.
 * @param ledger - ledger being mutated.
 * @param root - canonical project root.
 * @returns the mutable project entry.
 */
function projectOf(ledger: LedgerFile, root: string): ProjectLedger {
  ledger.projects[root] ??= { workspaces: {}, sessions: {} }
  return ledger.projects[root]
}

/**
 * Record a Workspace binding, replacing any previous owner.
 * @param root - canonical project root.
 * @param workspace - Workspace directory name.
 * @param sessionId - new owner.
 * @param options - title snapshot and provenance.
 */
export async function bindInLedger(
  root: string,
  workspace: string,
  sessionId: string,
  options: { title?: string, source?: BindingSource, pending?: boolean } = {},
): Promise<void> {
  if (workspace === '' || sessionId === '') return
  const canonicalRoot = await canonicalPath(root)
  const now = new Date().toISOString()
  await update((ledger) => {
    const project = projectOf(ledger, canonicalRoot)
    const previous = project.workspaces[workspace]
    project.workspaces[workspace] = {
      owner: sessionId,
      ...(options.title !== undefined && options.title.trim() !== ''
        ? { ownerTitle: options.title.trim() }
        : previous?.owner === sessionId && previous.ownerTitle !== undefined
          ? { ownerTitle: previous.ownerTitle }
          : {}),
      boundAt: previous?.owner === sessionId ? previous.boundAt : now,
      updatedAt: now,
      source: options.source ?? 'bind',
      ...(options.pending === true ? { pending: true } : {}),
    }
    publishWorkbenchChange({ kind: 'panel', root: canonicalRoot })
    const session = project.sessions[sessionId] ?? { lastSeenAt: now }
    project.sessions[sessionId] = {
      lastSeenAt: now,
      ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
      ...(options.title !== undefined && options.title.trim() !== ''
        ? { title: options.title.trim() }
        : session.title !== undefined
          ? { title: session.title }
          : {}),
    }
  })
}

/**
 * Remove one Workspace's binding.
 * @param root - canonical project root.
 * @param workspace - Workspace directory name.
 * @returns the previous owner id, when there was one.
 */
export async function releaseInLedger(root: string, workspace: string): Promise<string | undefined> {
  const canonicalRoot = await canonicalPath(root)
  let previous: string | undefined
  await update((ledger) => {
    const project = ledger.projects[canonicalRoot]
    if (project === undefined) return
    previous = project.workspaces[workspace]?.owner
    if (previous === undefined) return
    project.workspaces[workspace] = releasedBinding(project.workspaces[workspace])
  })
  if (previous !== undefined) publishWorkbenchChange({ kind: 'panel', root: canonicalRoot })
  return previous
}

/**
 * Remove a Workspace that no longer exists on disk.
 * @param root - canonical project root.
 * @param workspace - Workspace directory name.
 */
export async function forgetInLedger(root: string, workspace: string): Promise<void> {
  await releaseInLedger(root, workspace)
}

/**
 * Update one Session's display metadata.
 * @param root - canonical project root.
 * @param sessionId - Session id.
 * @param meta - title, cwd, or both.
 */
export async function touchSessionInLedger(
  root: string,
  sessionId: string,
  meta: { title?: string, cwd?: string, supersededBy?: string },
): Promise<void> {
  if (sessionId === '') return
  const canonicalRoot = await canonicalPath(root)
  const now = new Date().toISOString()
  await update((ledger) => {
    const project = projectOf(ledger, canonicalRoot)
    const session = project.sessions[sessionId] ?? { lastSeenAt: now }
    project.sessions[sessionId] = {
      lastSeenAt: now,
      ...(session.title !== undefined ? { title: session.title } : {}),
      ...(session.cwd !== undefined ? { cwd: session.cwd } : {}),
      ...(meta.title !== undefined && meta.title.trim() !== '' ? { title: meta.title.trim() } : {}),
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      ...(meta.supersededBy !== undefined ? { supersededBy: meta.supersededBy } : session.supersededBy !== undefined ? { supersededBy: session.supersededBy } : {}),
    }
  })
}

/**
 * Binding of every Workspace in one project.
 * @param root - canonical project root.
 * @returns Workspace name → binding.
 */
export async function bindingsOf(root: string): Promise<Record<string, WorkspaceBinding>> {
  const canonicalRoot = await canonicalPath(root)
  const ledger = await readLedger()
  return { ...(ledger.projects[canonicalRoot]?.workspaces ?? {}) }
}

/**
 * Session metadata recorded for one project.
 * @param root - canonical project root.
 * @returns Session id → metadata.
 */
export async function sessionsOf(root: string): Promise<Record<string, SessionMeta>> {
  const canonicalRoot = await canonicalPath(root)
  const ledger = await readLedger()
  return { ...(ledger.projects[canonicalRoot]?.sessions ?? {}) }
}

/**
 * Adopt bindings recorded in the legacy `sessions.json` cache.
 *
 * Entries are imported only when the Workspace has no ledger owner yet, so a
 * release is never undone by an old cache.
 * @param root - canonical project root.
 * @param entries - session id → Workspace names from the old cache.
 * @returns number of bindings imported.
 */
export async function importLegacyBindings(
  root: string,
  entries: Record<string, string[]>,
): Promise<number> {
  const canonicalRoot = await canonicalPath(root)
  let imported = 0
  const now = new Date().toISOString()
  await update((ledger) => {
    const project = projectOf(ledger, canonicalRoot)
    for (const [sessionId, workspaces] of Object.entries(entries)) {
      if (sessionId === '') continue
      for (const workspace of workspaces) {
        if (workspace === '' || workspace.includes('/') || workspace.includes('\\')) continue
        if (project.workspaces[workspace] !== undefined) continue
        project.workspaces[workspace] = { owner: sessionId, boundAt: now, updatedAt: now, source: 'bind' }
        imported += 1
      }
      project.sessions[sessionId] ??= { lastSeenAt: now }
    }
  })
  return imported
}

/**
 * Take a Workspace's current directory name from an absolute path.
 * @param path - absolute path to the Workspace or a directory inside it.
 * @param root - canonical project root.
 * @returns the top-level directory name, or undefined when outside the root.
 */
export function workspaceNameOf(path: string, root: string): string | undefined {
  if (!path.startsWith(`${root}/`) && path !== root) return undefined
  const relative = path === root ? '' : path.slice(root.length + 1)
  const name = relative.split('/')[0] ?? ''
  return name === '' ? undefined : name
}

/**
 * Absolute path of a Workspace.
 * @param root - canonical project root.
 * @param workspace - Workspace directory name.
 * @returns absolute path.
 */
export function workspacePathOf(root: string, workspace: string): string {
  return join(root, workspace)
}

/**
 * Basename of a path, used when importing legacy entries.
 * @param path - absolute path.
 * @returns its last segment.
 */
export function nameOfPath(path: string): string {
  return basename(path)
}


/**
 * Drop bindings whose Workspace no longer exists on disk.
 * @returns the removed Workspace names.
 */
export async function pruneLedger(): Promise<Array<{ root: string, workspace: string }>> {
  const ledger = await readLedger()
  const removed: Array<{ root: string, workspace: string }> = []
  for (const [root, project] of Object.entries(ledger.projects)) {
    for (const name of Object.keys(project.workspaces)) {
      if (await isWorkspaceDirectory(join(root, name))) continue
      delete project.workspaces[name]
      removed.push({ root, workspace: name })
    }
  }
  if (removed.length > 0) await writeLedger(ledger)
  return removed
}


/**
 * Clear a pending flag once the owner has taken the directory.
 * @param root - canonical project root.
 * @param workspace - Workspace directory name.
 */
export async function settleInLedger(root: string, workspace: string): Promise<void> {
  const canonicalRoot = await canonicalPath(root)
  await update((ledger) => {
    const binding = ledger.projects[canonicalRoot]?.workspaces[workspace]
    if (binding !== undefined) delete binding.pending
  })
}

/** One binding a read-path reconciliation wants recorded. */
export interface LedgerBindPlan {
  workspace: string
  owner: string
  /** Title snapshot for a Session the read path can name. */
  title?: string
}

/** Everything one read-path reconciliation wants the ledger to become. */
export interface LedgerReconciliation {
  bind: LedgerBindPlan[]
  /** Workspace names whose directory no longer exists. */
  forget: string[]
}

/**
 * Bring the ledger in line with what a scan saw, in at most one write.
 *
 * The read path derives ownership from live working directories, projections,
 * and the disk. Applying that plan must not broadcast a change: the caller's
 * response already carries the reconciled state, and a broadcast makes every
 * open panel refetch what it just rendered.
 * @param root - canonical project root.
 * @param plan - bindings to add and Workspaces to release.
 * @returns whether the ledger was written.
 */
export async function reconcileInLedger(root: string, plan: LedgerReconciliation): Promise<boolean> {
  if (plan.bind.length === 0 && plan.forget.length === 0) return false
  const canonicalRoot = await canonicalPath(root)
  const now = new Date().toISOString()
  return updateWhenChanged((ledger) => {
    const project = projectOf(ledger, canonicalRoot)
    let changed = false
    for (const workspace of plan.forget) {
      const binding = project.workspaces[workspace]
      if (binding === undefined || binding.owner === '') continue
      project.workspaces[workspace] = releasedBinding(binding, now)
      changed = true
    }
    for (const row of plan.bind) {
      if (row.workspace === '' || row.owner === '') continue
      const previous = project.workspaces[row.workspace]
      if (previous?.owner === row.owner) continue
      project.workspaces[row.workspace] = {
        owner: row.owner,
        ...(row.title !== undefined && row.title.trim() !== ''
          ? { ownerTitle: row.title.trim() }
          : previous?.ownerTitle !== undefined
            ? { ownerTitle: previous.ownerTitle }
            : {}),
        boundAt: now,
        updatedAt: now,
        source: 'cwd',
      }
      const session = project.sessions[row.owner] ?? { lastSeenAt: now }
      project.sessions[row.owner] = {
        lastSeenAt: now,
        ...(session.cwd === undefined ? {} : { cwd: session.cwd }),
        ...(row.title !== undefined && row.title.trim() !== ''
          ? { title: row.title.trim() }
          : session.title !== undefined
            ? { title: session.title }
            : {}),
      }
      changed = true
    }
    return changed
  })
}
