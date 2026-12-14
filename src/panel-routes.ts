/**
 * Host routes serving the Web panel: `/workspace/api/{workspaces,doc}`.
 *
 * A panel is a browser view of Git state, so it asks the Host. Responses use one
 * envelope shape (`{ ok, value, error }`); HTTP is always 200 and the client
 * reads the envelope.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WorkbenchSettings } from './config.js'
import type { SessionQueryServiceLike, SessionRecordLike, SessionTitleServiceLike, TitleSnapshotLike, WorkbenchContext, WorkspaceRegistryLike } from './dsh.js'
import { canonicalPath, gitCallStats, isDirectory } from './git.js'
import { isWorkspaceDirectory, projectRootOf } from './docs.js'
import { readPanelDocument, scanPanelDetail, scanPanelList } from './panel-data.js'
import { scanCompleteness } from './completeness.js'
import { scanLegacyWorktrees } from './legacy-scan.js'
import type { PanelWorkspace, PanelWorkspaceSummary } from './panel-types.js'
import { createPerfTimer, noteStages, recordRequest, takeStages } from './perf.js'
import { onWorkbenchChange } from './events.js'
import { titleFromSessionLog, titlesFromOverviewCache } from './session-titles.js'
import { readSessionProjections } from './session-state.js'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Resolve a promise or fall back after a deadline.
 *
 * Panel reads must stay responsive even when one optional source (a DSH
 * projection scan, a title lookup) stalls; callers get the fallback instead.
 * @param promise - work to bound.
 * @param ms - deadline in milliseconds.
 * @param fallback - value returned on timeout or failure.
 * @returns the work's value or the fallback.
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms)
      }),
    ])
  } catch {
    return fallback
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Version of the installed Host half, read once from package.json. */
let cachedVersion: string | undefined

/**
 * Version of the installed plugin, for the panel's diagnostics line.
 * @returns the version string, or an empty string when it cannot be read.
 */
async function pluginVersion(): Promise<string> {
  if (cachedVersion !== undefined) return cachedVersion
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const raw = await readFile(join(here, '..', 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    cachedVersion = typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    cachedVersion = ''
  }
  return cachedVersion
}
import { boundWorkspaceOf } from './bound.js'
import { cachedTitles, rememberTitles } from './title-cache.js'
import type { BoundWorkspace } from './bound.js'
import { workspaceNameOf } from './ledger.js'
import type { LedgerBindPlan, WorkspaceBinding } from './ledger.js'
import { bindingsOf, reconcileInLedger, releasedBinding } from './ledger.js'

/** Prefix of every route this bundle serves. */
export const PANEL_API_PATH = '/workspace/api'

/** One route registration the Host web server accepts. */
export interface PanelRoute {
  kind: 'prefix'
  path: string
  handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
}

/**
 * Whether the context exposes a service, without letting a missing one throw.
 * @param read - service accessor on the plugin context.
 * @returns the service, or undefined when the profile does not provide it.
 */
export function optionalService<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/**
 * Write one JSON envelope.
 * @param res - HTTP response.
 * @param payload - envelope body.
 */
export function writeJson(res: ServerResponse, payload: unknown): void {
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** Largest JSON body accepted by the settings routes. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * Read a bounded JSON request body.
 * @param req - HTTP request.
 * @returns the parsed object; an empty body reads as `{}`.
 * @throws when the body is too large or not a JSON object.
 */
export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象')
  return parsed as Record<string, unknown>
}

/**
 * Resolve the project directory for one panel request.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param sessionId - Session the browser panel belongs to.
 * @returns the canonical project root.
 * @throws when neither the configuration nor the Session supplies one.
 */
export async function resolveRouteRoot(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  sessionId: string,
): Promise<string> {
  if (settings.root !== '') {
    const configured = await canonicalPath(settings.root)
    if (!(await isDirectory(configured))) throw new Error(`插件配置的 root 不是目录：${configured}`)
    return configured
  }
  if (sessionId !== '') {
    const sessions = optionalService(() => ctx.sessions)
    try {
      const session = sessions?.get(sessionId)
      const opened = session?.header?.cwd ?? session?.cwd
      if (typeof opened === 'string' && opened !== '' && (await isDirectory(opened))) {
        // A Session opened directly in a Workspace (or a worktree inside one)
        // belongs to the Workspace's parent project, not to that directory.
        return projectRootOf(opened)
      }
    } catch {
      // fall through to the explanatory error below
    }
  } else {
    // The management tab is not tied to one conversation, so it asks with no
    // Session at all. Any live Session still names the project it works in.
    for (const agent of optionalService(() => ctx.agents)?.list() ?? []) {
      let cwd = ''
      try {
        cwd = ctx.workingDirectory.get(agent.session)
      } catch {
        continue
      }
      if (cwd !== '') return projectRootOf(cwd)
    }
  }
  throw new Error('无法确定 Session 项目目录：打开一个会话后重试，或在插件配置里设置 root')
}

/**
 * Serve one panel request that this module owns.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param req - HTTP request.
 * @param res - HTTP response.
 * @returns whether the request belonged to this module.
 */
/**
 * Read Session titles through the session-query seam, in one batch.
 *
 * The Session header carries only an id, so titles must be read separately. The
 * seam is optional: without it the panel falls back to short ids.
 * @param ctx - plugin context.
 * @param ids - Session ids to read.
 * @returns id → title for the sessions that have one.
 */
export async function resolveSessionTitles(
  ctx: WorkbenchContext,
  ids: readonly string[],
  options: { budgetMs?: number, fast?: boolean } = {},
): Promise<{ titles: Record<string, string>, source: 'sessionQuery' | 'sessionTitle' | 'overviewCache' | 'none' }> {
  const wanted = [...new Set(ids.filter(id => id !== ''))]
  if (wanted.length === 0) return { titles: {}, source: 'none' }
  const titles: Record<string, string> = {}
  let source: 'sessionQuery' | 'sessionTitle' | 'overviewCache' | 'none' = 'none'
  const merge = (next: Record<string, string>): void => {
    for (const [id, title] of Object.entries(next)) if (titles[id] === undefined) titles[id] = title
  }
  // A title only changes when its Session is renamed, so the disk copy answers
  // first and the expensive sources only run on a miss.
  merge(await cachedTitles(wanted))
  // The query service folds session logs; on a large log that work is
  // synchronous, so even a timeout cannot bound it — the event loop is held
  // until it returns. A caller that only needs a label on a card therefore
  // skips it and reads the in-process caches below instead.
  if (options.fast !== true) {
    merge(await withTimeout(readTitlesFromQuery(ctx, wanted), 1_500, {}))
    if (Object.keys(titles).length > 0) source = 'sessionQuery'
  }
  const missing = (): string[] => wanted.filter(id => titles[id] === undefined)
  // DSH's per-Session projections carry every accepted title, live or closed.
  if (missing().length > 0) {
    try {
      const projections = await withTimeout(readSessionProjections(), 1_000, {})
      for (const id of missing()) {
        const title = projections[id]?.title
        if (title !== undefined) {
          titles[id] = title
          if (source === 'none') source = 'sessionTitle'
        }
      }
    } catch {
      // Projections are optional.
    }
  }
  // The context projection cache covers older Sessions with the same titles.
  if (missing().length > 0) {
    try {
      merge(await withTimeout(titlesFromOverviewCache(), 1_000, {}))
      if (source === 'none' && Object.keys(titles).length > 0) source = 'overviewCache'
    } catch {
      // The cache is optional.
    }
  }
  // The session-title seam folds a live Session's log.
  const seam = typeof ctx.get === 'function' ? ctx.get('sessionTitle') as SessionTitleServiceLike | undefined : undefined
  if (seam !== undefined && missing().length > 0) {
    for (const id of missing()) {
      const live = typeof ctx.sessions?.get === 'function' ? ctx.sessions.get(id) : undefined
      try {
        const title = seam.get(live ?? { header: { id } })?.title
        if (typeof title === 'string' && title.trim() !== '') {
          titles[id] = title.trim()
          source = 'sessionTitle'
        }
      } catch {
        // Ignore one Session's failure; others may still resolve.
      }
    }
  }
  // Last resort for a handful of ids: read the newest session/title event.
  const maxLogs = options.fast === true
    ? 0
    : options.budgetMs === undefined ? 8 : Math.max(0, Math.floor(options.budgetMs))
  for (const id of missing().slice(0, maxLogs)) {
    try {
      const title = await withTimeout(titleFromSessionLog(id), 400, undefined)
      if (title !== undefined) {
        titles[id] = title
        if (source === 'none') source = 'sessionTitle'
      }
    } catch {
      // Ignore a corrupt log.
    }
  }
  // Awaited: this is the last thing a title resolution does, and a write left
  // detached is a staging file that can still be on disk after the request is
  // over. The cache is small, so the response pays a fraction of a millisecond
  // and never leaves a `.tmp` behind.
  if (Object.keys(titles).length > 0) await rememberTitles(titles)
  return { titles, source }
}

/**
 * Describe why a title could or could not be resolved.
 * @param ctx - plugin context.
 * @returns probe data for the panel payload.
 */
async function probeTitleSeams(ctx: WorkbenchContext): Promise<{
  hasSessionQuery: boolean
  sessionQueryMethods: string[]
  hasSessionTitle: boolean
  overviewCacheEntries: number
  error?: string
}> {
  const probe: {
    hasSessionQuery: boolean
    sessionQueryMethods: string[]
    hasSessionTitle: boolean
    overviewCacheEntries: number
    error?: string
  } = {
    hasSessionQuery: false,
    sessionQueryMethods: [],
    hasSessionTitle: false,
    overviewCacheEntries: 0,
  }
  try {
    const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
    if (query !== undefined && query !== null && typeof query === 'object') {
      probe.hasSessionQuery = true
      probe.sessionQueryMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(query))
        .filter(name => name !== 'constructor')
        .slice(0, 12)
    }
    probe.hasSessionTitle = typeof ctx.get === 'function' && ctx.get('sessionTitle') !== undefined
    probe.overviewCacheEntries = Object.keys(await titlesFromOverviewCache()).length
  } catch (error) {
    probe.error = error instanceof Error ? error.message : String(error)
  }
  return probe
}

/**
 * Ask the Host's session-query seam for titles.
 * @param ctx - plugin context.
 * @param wanted - Session ids.
 * @returns id → title for the sessions that have one.
 */
async function readTitlesFromQuery(ctx: WorkbenchContext, wanted: readonly string[]): Promise<Record<string, string>> {
  const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') as SessionQueryServiceLike | undefined : undefined
  if (query === undefined) return {}
  try {
    const snapshots = await query.readTitleSnapshots(wanted)
    const titles: Record<string, string> = {}
    for (const id of wanted) {
      const snapshot: TitleSnapshotLike | undefined = snapshots instanceof Map ? snapshots.get(id) : snapshots[id]
      const title = snapshot?.title
      if (typeof title === 'string' && title.trim() !== '') titles[id] = title.trim()
    }
    return titles
  } catch {
    return {}
  }
}

/** One panel request's view of who owns which Workspace. */
interface OwnershipView {
  /** Live Sessions and their canonical working directories. */
  sessionCwds: Array<{ id: string, cwd: string }>
  /** Ledger bindings; a list request heals them, a detail request only reads. */
  bindings: Record<string, WorkspaceBinding>
  /** DSH project Sessions keyed by canonical project path. */
  projectsByPath: Map<string, readonly string[]>
  /** The requesting Session's bound Workspace, when any. */
  bound: BoundWorkspace | undefined
}

/**
 * Live Sessions whose working directory is a directory or inside it.
 * @param sessionCwds - every live Session's canonical working directory.
 * @param path - directory to match.
 * @returns Session ids.
 */
async function sessionsIn(sessionCwds: readonly { id: string, cwd: string }[], path: string): Promise<string[]> {
  const base = await canonicalPath(path)
  return sessionCwds
    .filter(row => row.cwd === base || row.cwd.startsWith(`${base}/`))
    .map(row => row.id)
    .filter(id => id !== '')
}

/** The ownership fields a card header and a detail both carry. */
interface OwnershipFields {
  /** Live Sessions working in the directory. */
  sessions?: string[]
  /** Session that owns the Workspace, when another live Session has it bound. */
  owner?: string
  /** Sessions of the DSH project registered for the directory. */
  projectSessions?: string[]
}

/**
 * Overlay who works in a directory onto a card.
 *
 * A list header and a detail ask exactly the same question, so both answer it
 * through this one function; writing the overlay twice is how the two shapes
 * drifted apart.
 * @param ownership - this request's ownership view.
 * @param dir - Workspace directory.
 * @param binding - the Workspace's ledger binding, when any.
 * @param projectSessions - Sessions of the DSH project registered for `dir`.
 * @returns the fields to spread onto the header or the detail.
 */
async function ownershipFields(
  ownership: OwnershipView,
  dir: string,
  binding: WorkspaceBinding | undefined,
  projectSessions: readonly string[] | undefined,
): Promise<OwnershipFields> {
  const sessions = await sessionsIn(ownership.sessionCwds, dir)
  return {
    ...(sessions.length === 0 ? {} : { sessions }),
    ...(binding === undefined || binding.owner === '' ? {} : { owner: binding.owner }),
    ...(projectSessions === undefined ? {} : { projectSessions: [...projectSessions] }),
  }
}

/**
 * Name owners the title sources could not name.
 *
 * A closed Session has no live title, but the ledger kept the one it had when it
 * bound the Workspace; a card must still be able to label whose it is.
 * @param bindings - the project's bindings.
 * @param sessionTitles - resolved titles, extended in place.
 * @param names - Workspaces this response mentions.
 */
function fillOwnerTitles(
  bindings: Record<string, WorkspaceBinding>,
  sessionTitles: Record<string, string>,
  names: ReadonlySet<string>,
): void {
  for (const [name, binding] of Object.entries(bindings)) {
    if (!names.has(name)) continue
    if (binding.ownerTitle === undefined || binding.owner === '' || sessionTitles[binding.owner] !== undefined) continue
    sessionTitles[binding.owner] = binding.ownerTitle
  }
}

/**
 * Read who owns which Workspace and where every live Session works.
 *
 * The list and the detail query need the same ownership view; only the list
 * heals the ledger, and it does so in one write with no SSE broadcast — the
 * response already carries the reconciled state, so an event would only make
 * the browser refetch what it is about to render.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param session - Session the panel request belongs to.
 * @param workspaceNames - Workspaces the project currently holds.
 * @param options - whether this request may persist a reconciled ledger.
 * @returns the ownership view.
 */
async function readOwnership(
  ctx: WorkbenchContext,
  root: string,
  session: SessionRecordLike | undefined,
  workspaceNames: readonly string[],
  options: { reconcile: boolean },
): Promise<OwnershipView> {
  const bound = await boundWorkspaceOf(ctx, root, session)
  // Which Sessions are working inside each workspace and worktree. Read once,
  // then test each path against the list.
  const live = optionalService(() => ctx.agents)?.list() ?? []
  const sessionCwds: Array<{ id: string, cwd: string }> = []
  for (const agent of live) {
    let cwd = ''
    try {
      cwd = ctx.workingDirectory.get(agent.session)
    } catch {
      continue
    }
    if (cwd === '') continue
    sessionCwds.push({ id: agent.session.id ?? '', cwd: await canonicalPath(cwd) })
  }
  const ledgerRoot = await canonicalPath(root)
  // The ledger is the authority; live cwd only fills bindings it lacks.
  const bindings = await bindingsOf(root)
  // A Workspace directory may already be a DSH project: the platform keys its
  // projects by path, so that project's Sessions are the only ones the
  // directory really belongs to.
  const projectsByPath = new Map<string, readonly string[]>()
  const registry = optionalService(() => ctx.get?.('workspaceRegistry')) as WorkspaceRegistryLike | undefined
  for (const project of registry?.list?.() ?? []) {
    if (project.path === undefined) continue
    projectsByPath.set(await canonicalPath(project.path), project.sessionIds ?? [])
  }
  if (!options.reconcile) return { sessionCwds, bindings, projectsByPath, bound }
  const reconciliation: { bind: LedgerBindPlan[], forget: string[] } = { bind: [], forget: [] }
  // A pending assignment is NOT applied automatically: moving another Session's
  // cwd in the background injects a working-directory notice the user never
  // asked for. The owner sees the card and switches explicitly.
  for (const row of sessionCwds) {
    const name = workspaceNameOf(row.cwd, ledgerRoot)
    // A binding only matters for a directory this panel manages; a Session
    // parked in a plain project subdirectory must not enter the ledger.
    if (name !== undefined && bindings[name] === undefined && workspaceNames.includes(name)) {
      reconciliation.bind.push({ workspace: name, owner: row.id })
      bindings[name] = { owner: row.id, boundAt: new Date().toISOString(), updatedAt: new Date().toISOString(), source: 'cwd' }
    }
  }
  for (const name of Object.keys(bindings)) {
    if (!workspaceNames.includes(name)) {
      const previous = bindings[name]
      if (previous !== undefined && previous.owner !== '') {
        const now = new Date().toISOString()
        reconciliation.forget.push(name)
        // The read path shows what the ledger will hold once the plan is applied,
        // using the same constructor the write itself uses.
        bindings[name] = releasedBinding(previous, now)
      }
    }
  }
  // DSH's projections remember which Session last worked in a directory,
  // including Sessions that are closed now. Seed missing bindings from them so
  // a restart does not erase who owns a Workspace.
  const projections = await withTimeout(readSessionProjections(), 1_000, {})
  const liveIdSet = new Set(sessionCwds.map(row => row.id))
  for (const [id, projection] of Object.entries(projections)) {
    if (projection.cwd === undefined) continue
    // A live Session's projection can lag its real cwd (for example right
    // after an explicit unbind); live cwd reconciliation already covers it.
    if (liveIdSet.has(id)) continue
    const name = workspaceNameOf(await canonicalPath(projection.cwd), ledgerRoot)
    if (name === undefined || bindings[name] !== undefined) continue
    if (!workspaceNames.includes(name)) continue
    reconciliation.bind.push({ workspace: name, owner: id, ...(projection.title === undefined ? {} : { title: projection.title }) })
    bindings[name] = {
      owner: id,
      ...(projection.title === undefined ? {} : { ownerTitle: projection.title }),
      boundAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      source: 'cwd',
    }
  }
  await reconcileInLedger(root, reconciliation)
  return { sessionCwds, bindings, projectsByPath, bound }
}

/**
 * Answer one panel request, recording its cost.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param req - incoming request.
 * @param res - response to write.
 * @returns whether this route owned the request.
 */
export async function handlePanelRequest(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const started = performance.now()
  const url = (req.url ?? '/').split('?')[0]
  const before = gitCallStats().total
  try {
    return await handlePanelRequestInner(ctx, settings, req, res)
  } finally {
    const stages = takeStages()
    await recordRequest('panel', performance.now() - started, {
      url,
      git: gitCallStats().total - before,
      ...(stages === undefined ? {} : { stages }),
    })
  }
}

async function handlePanelRequestInner(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const pathname = url.pathname.replace(/\/+$/u, '')
  // A card's detail names its Workspace in the path: `/workspaces/<slot>`.
  const detailPrefix = `${PANEL_API_PATH}/workspaces/`
  const detailPath = pathname.startsWith(detailPrefix) ? pathname.slice(detailPrefix.length) : ''
  // A read-only sub-route hangs off the detail path. The suffix is stripped
  // before the slot is parsed: `feat-x/completeness` is not a Workspace name,
  // and validating it as one is what used to reject the whole request.
  const completenessSuffix = '/completeness'
  const wantsCompleteness = detailPath.endsWith(completenessSuffix)
  const detailSlot = wantsCompleteness ? detailPath.slice(0, -completenessSuffix.length) : detailPath
  const owned = pathname === `${PANEL_API_PATH}/workspaces`
    || detailPath !== ''
    || pathname === `${PANEL_API_PATH}/legacy-worktrees`
    || pathname === `${PANEL_API_PATH}/doc`
    || pathname === `${PANEL_API_PATH}/events`
  if (!owned) return false
  if (req.method !== 'GET') {
    writeJson(res, { ok: false, error: `不支持的方法 ${req.method ?? '?'}（仅 GET）` })
    return true
  }
  try {
    // One timer per request. It stays disabled unless the caller asks for
    // timings, in which case each stage is reported back inside the response.
    const wantsPerf = url.searchParams.get('perf') === '1'
    // Stages are always measured so the perf file can answer "why was that
    // slow" without a browser; the payload still only ships when asked.
    const timer = createPerfTimer(true)
    const sessionId = url.searchParams.get('sessionId') ?? ''
    const root = await resolveRouteRoot(ctx, settings, sessionId)
    if (pathname === `${PANEL_API_PATH}/events`) {
      // Server-Sent Events: the browser refreshes when something changes instead
      // of polling a timer.
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write('retry: 3000\n\n')
      let closed = false
      const write = (payload: string): void => {
        if (closed) return
        try {
          res.write(payload)
        } catch {
          closed = true
        }
      }
      const unsubscribe = onWorkbenchChange((change) => {
        write(`data: ${JSON.stringify({ kind: change.kind })}\n\n`)
      })
      const heartbeat = setInterval(() => write(': ping\n\n'), 25_000)
      const cleanup = (): void => {
        closed = true
        clearInterval(heartbeat)
        unsubscribe()
        try {
          res.end()
        } catch {
          // The peer already closed.
        }
      }
      req.on('close', cleanup)
      req.on('error', cleanup)
      return true
    }
    const sessions = optionalService(() => ctx.sessions)
    let session
    try {
      session = sessions?.get(sessionId)
    } catch {
      session = undefined
    }
    if (pathname === `${PANEL_API_PATH}/legacy-worktrees`) {
      // An explicit action with its own 24-hour cache: opening a tab never walks
      // the project root, and asking twice inside the window runs no Git.
      const scan = await scanLegacyWorktrees(root, settings)
      writeJson(res, { ok: true, value: scan })
      return true
    }
    if (wantsCompleteness) {
      // Basic information is derived from two files on every request, so the
      // badge agrees with what the Agent just wrote without an invalidation hook.
      const value: Record<string, unknown> = {
        ...(await timer.time('scan', () => scanCompleteness(root, detailSlot))),
      }
      const report = timer.report({ ok: true, value })
      noteStages(report.stagesMs)
      if (wantsPerf) value.perf = report
      writeJson(res, { ok: true, value })
      return true
    }
    if (detailSlot !== '') {
      // One Workspace's repository table, documents, uncommitted state, and
      // release state. The read is scoped to that directory, so a project with
      // many Workspaces costs the same as one with a single card open.
      const detail = await timer.time('scan', () => scanPanelDetail(root, settings, detailSlot, {
        refresh: url.searchParams.get('refresh') === '1',
      }))
      const ownership = await timer.time(
        'projection',
        () => readOwnership(ctx, root, session, [detail.workspace.name], { reconcile: false }),
      )
      const repos = await timer.time('projection', () => Promise.all(detail.workspace.repos.map(async (repo) => {
        const inside = await sessionsIn(ownership.sessionCwds, repo.path)
        return inside.length === 0 ? repo : { ...repo, sessions: inside }
      })))
      const binding = ownership.bindings[detail.workspace.name]
      const projectSessions = ownership.projectsByPath.get(detail.workspace.dir)
      const workspace: PanelWorkspace = {
        ...detail.workspace,
        repos,
        ...(await timer.time(
          'projection',
          () => ownershipFields(ownership, detail.workspace.dir, binding, projectSessions),
        )),
      }
      const related = [...new Set([
        ...(workspace.sessions ?? []),
        ...(workspace.owner === undefined ? [] : [workspace.owner]),
        ...(workspace.projectSessions ?? []),
        ...repos.flatMap(repo => repo.sessions ?? []),
      ])]
      const sessionTitles = (await timer.time('titles', () => resolveSessionTitles(ctx, related, { fast: true }))).titles
      fillOwnerTitles(ownership.bindings, sessionTitles, new Set([detail.workspace.name]))
      const value: Record<string, unknown> = {
        root,
        workspace,
        ...(Object.keys(sessionTitles).length === 0 ? {} : { sessionTitles }),
        warnings: detail.warnings,
        scannedAt: detail.scannedAt,
        pluginVersion: await pluginVersion(),
      }
      const report = timer.report({ ok: true, value })
      noteStages(report.stagesMs)
      if (wantsPerf) value.perf = report
      writeJson(res, { ok: true, value })
      return true
    }
    if (pathname === `${PANEL_API_PATH}/workspaces`) {
      const refresh = url.searchParams.get('refresh') === '1'
      // The Session's own Workspace is the only card whose worktrees the list
      // describes with Git; every other card is a switch target.
      const boundWorkspace = (await boundWorkspaceOf(ctx, root, session))?.workspace
      const snapshot = await timer.time('scan', () => scanPanelList(root, settings, {
        refresh,
        ...(boundWorkspace === undefined ? {} : { describeOnly: boundWorkspace }),
      }))
      const record = session as Record<string, unknown> | undefined
      const header = record?.header !== null && typeof record?.header === 'object'
        ? record.header as Record<string, unknown>
        : undefined
      let label = [record?.title, header?.title, record?.name]
        .find(value => typeof value === 'string' && value.trim() !== '') as string | undefined
      let titleSource: 'sessionQuery' | 'sessionTitle' | 'sessionLog' | 'overviewCache' | 'record' | 'none' =
        label === undefined ? 'none' : 'record'
      if (label === undefined) {
        const resolved = await timer.time('titles', () => resolveSessionTitles(ctx, [sessionId]))
        const titles = resolved.titles
        if (titles[sessionId] !== undefined) {
          label = titles[sessionId]
          titleSource = resolved.source
        }
      }
      if (label === undefined) {
        try {
          const seam = typeof ctx.get === 'function' ? ctx.get('sessionTitle') as SessionTitleServiceLike | undefined : undefined
          // The seam folds the Session log, so it needs the live Session object.
          const fromService = seam?.get(session)
          const title = fromService?.title
          if (typeof title === 'string' && title.trim() !== '') {
            label = title.trim()
            titleSource = 'sessionTitle'
          }
        } catch {
          // The title seam is optional; a failure must not break the panel.
        }
      }
      if (label === undefined) {
        // Titles are durable session/title events; the log is the last resort.
        const fromLog = await timer.time('titles', () => titleFromSessionLog(sessionId))
        if (fromLog !== undefined) {
          label = fromLog
          titleSource = 'sessionLog'
        }
      }
      const ownership = await timer.time('projection', () => readOwnership(
        ctx,
        root,
        session,
        snapshot.workspaces.map(workspace => workspace.name),
        { reconcile: true },
      ))
      // A card header needs the Sessions working in the Workspace and who owns
      // it; the repository table (and its per-repository Sessions) is detail.
      const workspaces: PanelWorkspaceSummary[] = await timer.time('projection', () => Promise.all(
        snapshot.workspaces.map(async (summary) => {
          return {
            ...summary,
            ...(await ownershipFields(
              ownership,
              summary.dir,
              ownership.bindings[summary.name],
              ownership.projectsByPath.get(summary.dir),
            )),
          }
        }),
      ))
      const liveIds = [...new Set([
        ...(sessionId === undefined ? [] : [sessionId]),
        ...workspaces.flatMap(workspace => [
          ...(workspace.sessions ?? []),
          ...(workspace.owner === undefined ? [] : [workspace.owner]),
          ...(workspace.projectSessions ?? []),
        ]),
      ])]
      const sessionTitles = (await timer.time('titles', () => resolveSessionTitles(ctx, liveIds, { fast: true }))).titles
      fillOwnerTitles(ownership.bindings, sessionTitles, new Set(workspaces.map(workspace => workspace.name)))
      const value: Record<string, unknown> = {
        ...snapshot,
        workspaces,
        ...(Object.keys(sessionTitles).length === 0 ? {} : { sessionTitles }),
        titleSource,
        // Diagnostics cost a projection-cache read of their own; they are opt-in
        // so a normal open never pays for them.
        ...(url.searchParams.get('debug') === '1' ? { titleDebug: await probeTitleSeams(ctx) } : {}),
        pluginVersion: await pluginVersion(),
        ...(label === undefined ? {} : { sessionLabel: label.trim() }),
        boundWorkspace: ownership.bound?.workspace ?? '',
        boundRepo: ownership.bound?.repo ?? '',
      }
      const report = timer.report({ ok: true, value })
      noteStages(report.stagesMs)
      if (wantsPerf) value.perf = report
      writeJson(res, { ok: true, value })
      return true
    }

    const workspace = url.searchParams.get('workspace') ?? ''
    const path = url.searchParams.get('path') ?? ''
    writeJson(res, { ok: true, value: await readPanelDocument(root, settings, workspace, path) })
  } catch (error) {
    writeJson(res, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
  return true
}
