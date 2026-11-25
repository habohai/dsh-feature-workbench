/**
 * Remembered worktrees per Session.
 *
 * The Session's working directory stays the only authority for the *active*
 * worktree: this file is a cache of the worktrees a Session has switched
 * between, so the panel can offer one-click switching. Deleting the cache only
 * loses those shortcuts — the active binding is still derived from `cwd`.
 *
 * Nothing here writes session events; a stale entry is detected and pruned when
 * the list is read.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { AgentLiveLike, WorkbenchContext } from './dsh.js'
import { canonicalPath, isDirectory, pathExists } from './git.js'
import { isWorkspaceDirectory } from './docs.js'
import { readSessionProjections } from './session-state.js'

/** How many worktrees one Session remembers (most recent first). */
export const MAX_REMEMBERED = 10

/** One remembered worktree. */
export interface RememberedWorktree {
  /** Absolute, canonical worktree path. */
  path: string
  /** Workspace directory name the worktree lives under. */
  workspace: string
  /** Worktree directory name inside the workspace. */
  slot: string
  /** Branch checked out when it was remembered. */
  branch: string
  /** ISO timestamp of the last switch to it. */
  lastUsedAt: string
  /** Whether the path still resolves to a worktree (filled when listed). */
  valid?: boolean
}

/** What a Session remembers. */
export interface SessionBindings {
  projectRoot: string
  updatedAt: string
  entries: RememberedWorktree[]
}

/** On-disk shape. */
interface StoreFile {
  version: 1
  sessions: Record<string, SessionBindings>
}

/**
 * Location of the cache file.
 *
 * `DSH_WORKBENCH_HOME` overrides it, which the tests use to stay out of
 * the real profile.
 * @returns absolute path of the JSON file.
 */
export function bindingsFile(): string {
  const override = process.env.DSH_WORKBENCH_HOME
  const base = override !== undefined && override !== '' ? override : join(homedir(), '.dsh', 'dsh-feature-workbench')
  return join(base, 'sessions.json')
}

/**
 * Read the cache, tolerating a missing or corrupt file.
 * @returns the parsed store, or an empty one.
 */
async function readStore(): Promise<StoreFile> {
  let raw: string
  try {
    raw = await readFile(bindingsFile(), 'utf8')
  } catch {
    return { version: 1, sessions: {} }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoreFile>
    if (parsed.version !== 1 || parsed.sessions === null || typeof parsed.sessions !== 'object') {
      return { version: 1, sessions: {} }
    }
    const sessions: Record<string, SessionBindings> = {}
    for (const [id, value] of Object.entries(parsed.sessions ?? {})) {
      if (value === null || typeof value !== 'object') continue
      const entries = Array.isArray((value as SessionBindings).entries) ? (value as SessionBindings).entries : []
      sessions[id] = {
        projectRoot: typeof value.projectRoot === 'string' ? value.projectRoot : '',
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
        entries: entries
          .filter(entry => entry !== null && typeof entry === 'object' && typeof entry.path === 'string')
          .map(entry => ({
            path: entry.path,
            // Older caches stored the field as `feature`; keep them readable.
            workspace: typeof entry.workspace === 'string'
              ? entry.workspace
              : typeof (entry as { feature?: unknown }).feature === 'string'
                ? String((entry as { feature?: string }).feature)
                : '',
            slot: typeof entry.slot === 'string' ? entry.slot : '',
            branch: typeof entry.branch === 'string' ? entry.branch : '',
            lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : '',
          })),
      }
    }
    return { version: 1, sessions }
  } catch {
    return { version: 1, sessions: {} }
  }
}

/** Serialises writes so two updates never fight over the temp file. */
let writeChain: Promise<void> = Promise.resolve()

/**
 * Write the cache atomically, queued behind any earlier write.
 * @param store - value to persist.
 */
function writeStore(store: StoreFile): Promise<void> {
  const run = async (): Promise<void> => {
    const target = bindingsFile()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
  const task = writeChain.then(run, run)
  writeChain = task.catch(() => undefined)
  return task
}

/**
 * Remember one worktree for a Session, moving it to the front.
 * @param sessionId - owning Session.
 * @param projectRoot - canonical project root.
 * @param entry - path, workspace, slot, and branch.
 */
export async function rememberWorktree(
  sessionId: string,
  projectRoot: string,
  entry: { path: string, workspace: string, slot: string, branch: string },
): Promise<void> {
  if (sessionId === '') return
  const store = await readStore()
  const current = store.sessions[sessionId] ?? { projectRoot, updatedAt: '', entries: [] }
  const canonical = await canonicalPath(entry.path)
  const entries = current.entries.filter(item => item.path !== canonical)
  entries.unshift({
    path: canonical,
    workspace: entry.workspace,
    slot: entry.slot,
    branch: entry.branch,
    lastUsedAt: new Date().toISOString(),
  })
  store.sessions[sessionId] = {
    projectRoot,
    updatedAt: new Date().toISOString(),
    entries: entries.slice(0, MAX_REMEMBERED),
  }
  await writeStore(store)
}

/**
 * Drop one remembered worktree.
 * @param sessionId - owning Session.
 * @param path - worktree path.
 */
export async function forgetWorktree(sessionId: string, path: string): Promise<void> {
  if (sessionId === '') return
  const store = await readStore()
  const current = store.sessions[sessionId]
  if (current === undefined) return
  const canonical = await canonicalPath(path)
  current.entries = current.entries.filter(entry => entry.path !== canonical)
  current.updatedAt = new Date().toISOString()
  await writeStore(store)
}

/**
 * Read a Session's remembered worktrees, validating and pruning stale paths.
 * @param sessionId - owning Session.
 * @param root - canonical project root; entries outside it are dropped.
 * @returns remembered entries, newest first, with `valid` filled in.
 */
export async function listRemembered(sessionId: string, root: string): Promise<RememberedWorktree[]> {
  if (sessionId === '') return []
  const store = await readStore()
  const current = store.sessions[sessionId]
  if (current === undefined) return []
  const canonicalRoot = await canonicalPath(root)
  const kept: RememberedWorktree[] = []
  const seen = new Set<string>()
  let changed = false
  for (const entry of current.entries) {
    const featureValid = entry.workspace !== '' && await isWorkspaceDirectory(join(canonicalRoot, entry.workspace))
    if (!featureValid) {
      changed = true
      continue
    }
    // Binding is workspace-level: an older entry that pointed at a repository
    // worktree collapses into its Worktrees directory.
    const workspaceDir = await canonicalPath(join(canonicalRoot, entry.workspace))
    if (entry.path !== workspaceDir) {
      changed = true
    }
    if (seen.has(workspaceDir)) {
      changed = true
      continue
    }
    seen.add(workspaceDir)
    kept.push({ path: workspaceDir, workspace: entry.workspace, slot: '', branch: '', lastUsedAt: entry.lastUsedAt, valid: true })
  }
  if (changed) {
    current.entries = kept
    await writeStore(store)
  }
  return kept
}

/**
 * Normalize the whole cache to the current model in one pass.
 *
 * Drops entries whose project or Workspace directory no longer exists, collapses
 * repository-level entries into their Workspace, removes duplicates, and keeps
 * sessions with nothing left out of the store. Safe to run on every start.
 * @returns counts for logging.
 */
export async function migrateBindings(): Promise<{ sessions: number, entries: number, dropped: number }> {
  const store = await readStore()
  let dropped = 0
  let entries = 0
  for (const [sessionId, record] of Object.entries(store.sessions)) {
    const root = record.projectRoot
    if (root === '' || !(await isDirectory(root))) {
      dropped += record.entries.length
      delete store.sessions[sessionId]
      continue
    }
    const kept: RememberedWorktree[] = []
    const seen = new Set<string>()
    for (const entry of record.entries) {
      const featureValid = entry.workspace !== '' && await isWorkspaceDirectory(join(root, entry.workspace))
      if (!featureValid) {
        dropped += 1
        continue
      }
      const workspaceDir = await canonicalPath(join(root, entry.workspace))
      if (seen.has(workspaceDir)) {
        dropped += 1
        continue
      }
      seen.add(workspaceDir)
      kept.push({ path: workspaceDir, workspace: entry.workspace, slot: '', branch: '', lastUsedAt: entry.lastUsedAt })
    }
    if (kept.length === 0) {
      delete store.sessions[sessionId]
      continue
    }
    record.entries = kept.slice(0, MAX_REMEMBERED)
    entries += record.entries.length
  }
  await writeStore(store)
  return { sessions: Object.keys(store.sessions).length, entries, dropped }
}

/**
 * Rewrite remembered paths after a worktree moved.
 * @param from - old absolute path.
 * @param to - new absolute path.
 * @param patch - workspace and slot of the destination, when they changed.
 * @returns how many entries changed.
 */
export async function rewriteRemembered(
  from: string,
  to: string,
  patch: { workspace?: string, slot?: string } = {},
): Promise<number> {
  const store = await readStore()
  let changed = 0
  for (const record of Object.values(store.sessions)) {
    for (const entry of record.entries) {
      if (entry.path !== from && !entry.path.startsWith(`${from}${sep}`)) continue
      entry.path = `${to}${entry.path.slice(from.length)}`
      if (patch.workspace !== undefined) entry.workspace = patch.workspace
      if (patch.slot !== undefined) entry.slot = patch.slot
      changed += 1
    }
  }
  if (changed > 0) await writeStore(store)
  return changed
}

/**
 * Drop every remembered entry that lives under a path (or inside a workspace).
 * @param match - predicate over the entry and its Session record.
 * @returns how many entries were removed.
 */
export async function dropRemembered(
  match: (entry: RememberedWorktree, record: SessionBindings) => boolean,
): Promise<number> {
  const store = await readStore()
  let changed = 0
  for (const record of Object.values(store.sessions)) {
    const kept = record.entries.filter((entry) => {
      const drop = match(entry, record)
      if (drop) changed += 1
      return !drop
    })
    record.entries = kept
  }
  if (changed > 0) await writeStore(store)
  return changed
}

/**
 * Live Sessions whose working directory is inside a path.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param path - worktree or workspace directory.
 * @returns one row per Session, excluding none.
 */
export async function sessionsUsing(
  ctx: WorkbenchContext,
  root: string,
  path: string,
): Promise<Array<{ sessionId: string, cwd: string }>> {
  const canonical = await canonicalPath(path)
  const found: Array<{ sessionId: string, cwd: string }> = []
  const agents = ctx.agents
  if (agents === undefined) return found
  for (const agent of agents.list()) {
    let cwd = ''
    try {
      cwd = ctx.workingDirectory.get(agent.session)
    } catch {
      continue
    }
    if (cwd === '') continue
    const canonicalCwd = await canonicalPath(cwd)
    if (canonicalCwd !== canonical && !canonicalCwd.startsWith(`${canonical}${sep}`)) continue
    found.push({ sessionId: agent.session.id ?? '', cwd: canonicalCwd })
  }
  return found
}

/**
 * Live Sessions that own a Workspace: their cwd is inside it, or it is in their
 * remembered list. Ownership is exclusive, so callers use this to refuse or
 * transfer.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param path - Workspace directory.
 * @returns one row per owning Session, excluding none.
 */
export async function workspaceOwners(
  ctx: WorkbenchContext,
  root: string,
  path: string,
): Promise<Array<{ sessionId: string, cwd: string }>> {
  const using = await sessionsUsing(ctx, root, path)
  const canonical = await canonicalPath(path)
  const canonicalRoot = await canonicalPath(root)
  const store = await readStore()
  for (const [sessionId, record] of Object.entries(store.sessions)) {
    if (sessionId === '' || using.some(row => row.sessionId === sessionId)) continue
    if (!record.entries.some(entry => entry.path === canonical)) continue
    using.push({ sessionId, cwd: '' })
  }
  // Drop rows whose Workspace is outside this project (defensive).
  return using.filter(row => row.sessionId !== '' || canonical === canonicalRoot)
}

/**
 * Owner Session of every remembered Workspace under one project root.
 *
 * Only live Sessions count as owners ("当前"); a remembered entry of a closed
 * Session does not block another Session from binding.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @returns Workspace directory → owning Session id.
 */
export async function workspaceOwnerMap(
  ctx: WorkbenchContext,
  root: string,
): Promise<Record<string, string>> {
  const live = new Set<string>()
  for (const agent of ctx.agents?.list() ?? []) {
    const id = agent.session.id ?? ''
    if (id !== '') live.add(id)
  }
  const canonicalRoot = await canonicalPath(root)
  const owners: Record<string, string> = {}
  // A live Session sitting inside a Workspace owns it even when the cache has no
  // entry for it yet (for example right after a restart or an external bind).
  for (const agent of ctx.agents?.list() ?? []) {
    const sessionId = agent.session.id ?? ''
    if (sessionId === '') continue
    let cwd = ''
    try {
      cwd = ctx.workingDirectory.get(agent.session)
    } catch {
      continue
    }
    if (cwd === '') continue
    const canonicalCwd = await canonicalPath(cwd)
    if (!canonicalCwd.startsWith(`${canonicalRoot}${sep}`)) continue
    const relative = canonicalCwd.slice(canonicalRoot.length + 1)
    const name = relative.split(sep)[0] ?? ''
    if (name === '') continue
    const workspaceDir = join(canonicalRoot, name)
    if (!(await isWorkspaceDirectory(workspaceDir))) continue
    owners[workspaceDir] = sessionId
  }
  // Durable projections carry the latest cwd even for closed Sessions.
  try {
    const projections = await readSessionProjections()
    const liveIds = new Set(
      (ctx.agents?.list() ?? []).map(agent => agent.session.id ?? '').filter(id => id !== ''),
    )
    for (const [id, projection] of Object.entries(projections)) {
      if (projection.cwd === undefined) continue
      // Live Sessions are covered by their real cwd; a stale projection must not
      // re-claim a Workspace after an explicit release.
      if (liveIds.has(id)) continue
      const canonicalCwd = await canonicalPath(projection.cwd)
      if (!canonicalCwd.startsWith(`${canonicalRoot}${sep}`)) continue
      const name = canonicalCwd.slice(canonicalRoot.length + 1).split(sep)[0] ?? ''
      if (name === '') continue
      const workspaceDir = join(canonicalRoot, name)
      if (!(await isWorkspaceDirectory(workspaceDir))) continue
      owners[workspaceDir] ??= id
    }
  } catch {
    // Projections are a fallback; live cwd and the cache still work.
  }
  // Persisted Sessions record where they were working; a closed Session whose
  // cwd is inside a Workspace is still its owner for display purposes.
  try {
    const query = typeof ctx.get === 'function'
      ? ctx.get('sessionQuery') as {
        listSessions?: () => Promise<Array<{ header?: { id?: string, cwd?: string, origin?: string } }>>
      } | undefined
      : undefined
    for (const record of await query?.listSessions?.() ?? []) {
      const id = record.header?.id ?? ''
      const cwd = record.header?.cwd ?? ''
      if (id === '' || cwd === '' || record.header?.origin === 'subagent') continue
      const canonicalCwd = await canonicalPath(cwd)
      if (!canonicalCwd.startsWith(`${canonicalRoot}${sep}`)) continue
      const name = canonicalCwd.slice(canonicalRoot.length + 1).split(sep)[0] ?? ''
      if (name === '') continue
      const workspaceDir = join(canonicalRoot, name)
      if (!(await isWorkspaceDirectory(workspaceDir))) continue
      owners[workspaceDir] ??= id
    }
  } catch {
    // The query service is optional; live cwd and the cache still work.
  }
  const store = await readStore()
  // Bindings are durable ownership: a closed Session keeps its Workspaces until
  // it releases them, so the panel can always name the owner.
  for (const [sessionId, record] of Object.entries(store.sessions)) {
    for (const entry of record.entries) {
      if (!entry.path.startsWith(canonicalRoot)) continue
      try {
        if (!(await isDirectory(entry.path))) continue
      } catch {
        continue
      }
      owners[entry.path] ??= sessionId
    }
  }
  return owners
}

/**
 * Move every live Session whose cwd is inside a path back to the project root.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param path - directory that is about to disappear.
 * @param signal - cancellation for the directory switch.
 * @returns the Session ids that were moved.
 */
export async function moveSessionsOut(
  ctx: WorkbenchContext,
  root: string,
  path: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const agents = ctx.agents
  if (agents === undefined) return []
  const affected = await sessionsUsing(ctx, root, path)
  const moved: string[] = []
  for (const row of affected) {
    if (row.sessionId === '') continue
    const agent: AgentLiveLike | undefined = agents.get(row.sessionId)
    if (agent === undefined) continue
    await ctx.workingDirectory.set(agent, root, signal)
    moved.push(row.sessionId)
  }
  return moved
}


/**
 * Every remembered Workspace per Session, for the one-time ledger import.
 * @returns session id → project root and Workspace names.
 */
export async function rememberedBySession(): Promise<Record<string, { projectRoot: string, workspaces: string[] }>> {
  const store = await readStore()
  const rows: Record<string, { projectRoot: string, workspaces: string[] }> = {}
  for (const [sessionId, record] of Object.entries(store.sessions)) {
    const workspaces = [...new Set(record.entries
      .map(entry => entry.workspace)
      .filter(name => name !== '' && !name.includes('/')))]
    if (workspaces.length === 0) continue
    rows[sessionId] = { projectRoot: record.projectRoot, workspaces }
  }
  return rows
}
