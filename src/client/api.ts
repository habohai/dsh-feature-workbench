/**
 * Panel data access: the browser asks this bundle's Host routes.
 *
 * HTTP is always 200 and every response carries `{ ok, value, error }`; this
 * module unwraps that envelope into a value or a readable error.
 */

import type {
  ApiEnvelope,
  GiteeTokenStatus,
  LocalRepository,
  PanelDocument,
  PanelPulls,
  PanelSnapshot,
  PanelWorkspaceDetail,
  SettingsSnapshot,
  WorkbenchConfigValues,
} from '../panel-types.js'

/** Route prefix of the read-only panel data. */
const BASE = '/workspace/api'

/** Route prefix of the routes that need configuration and credentials. */
const SETTINGS_BASE = '/workspace/settings-api'

/** How long a batch read stays shared between the two mounted panel tabs. */
const SHARED_READ_TTL_MS = 5_000

/** One response kept for the other tab; the key is the request URL. */
const sharedReads = new Map<string, { at: number; value: unknown }>()
const sharedInflight = new Map<string, Promise<unknown>>()

/**
 * Serve one batch read from a cache shared by every mounted panel surface.
 *
 * Opening the Session view and the management tab mounts two surfaces that want
 * the same ownership and Session lists; without sharing them the project is
 * read twice. Mutations and SSE changes clear this cache.
 * @param key - request identity.
 * @param run - the request to perform on a miss.
 * @returns the response, possibly an earlier one issued by the other tab.
 */
function sharedGet<T>(key: string, run: () => Promise<T>): Promise<T> {
  const cached = sharedReads.get(key)
  if (cached !== undefined && Date.now() - cached.at < SHARED_READ_TTL_MS) return Promise.resolve(cached.value as T)
  const pending = sharedInflight.get(key)
  if (pending !== undefined) return pending as Promise<T>
  const task = run().then((value) => {
    sharedReads.set(key, { at: Date.now(), value })
    return value
  }).finally(() => {
    sharedInflight.delete(key)
  })
  sharedInflight.set(key, task)
  return task
}

/** One list response kept for the other tab, with what it already contains. */
interface FeatureRead {
  at: number
  includesLegacy: boolean
  value: PanelSnapshot
}

const featureReads = new Map<string, FeatureRead>()
const featureInflight = new Map<string, { includesLegacy: boolean; promise: Promise<PanelSnapshot> }>()

/** How long one Workspace's detail stays fresh for a remount. */
const DETAIL_TTL_MS = 5_000

/** Details the panel already fetched, keyed by Session and Workspace. */
const detailReads = new Map<string, { at: number; value: PanelWorkspaceDetail }>()
const detailInflight = new Map<string, Promise<PanelWorkspaceDetail>>()

/** Self-heal runs already triggered per Session, so two tabs do not repeat one. */
const cleanupRuns = new Map<string, Promise<{ removed: string[] }>>()

/**
 * Forget every shared batch after a mutation or an SSE change.
 *
 * A stale ownership list is worse than a duplicate request, so anything that
 * changes state drops the cache instead of trusting its short TTL.
 */
export function invalidateSharedReads(): void {
  sharedReads.clear()
  featureReads.clear()
  featureInflight.clear()
  // A Workspace's repository table and documents change as often as the list:
  // dropping the list but keeping a detail would show a card that disagrees with
  // the header above it.
  detailReads.clear()
  detailInflight.clear()
}

/**
 * Call one Host route and unwrap its envelope.
 * @param method - route name below the prefix.
 * @param params - query parameters; empty values are omitted.
 * @returns the route value.
 * @throws when the transport fails or the envelope reports an error.
 */
async function callRoute<T>(method: string, params: Record<string, string | undefined>): Promise<T> {
  const url = new URL(`${BASE}/${method}`, window.location.origin)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, value)
  }
  const response = await fetch(url.toString(), { headers: { accept: 'application/json' } })
  if (response.status === 404) {
    throw new Error('面板接口未注册（404）：插件 Host 端更新后需要重启 DeepSeek Harness')
  }
  if (!response.ok) throw new Error(`请求失败：HTTP ${response.status}`)
  const envelope = (await response.json()) as ApiEnvelope<T>
  if (!envelope.ok) throw new Error(envelope.error ?? '请求失败')
  if (envelope.value === undefined) throw new Error('响应缺少数据')
  return envelope.value
}

/**
 * Fetch one snapshot of the Session's project.
 * @param sessionId - Session the panel belongs to.
 * @param refresh - whether the Host should bypass its short-lived cache.
 * @returns workspaces, repository branches, documents, and legacy worktrees.
 */
export function fetchFeatures(
  sessionId: string | undefined,
  refresh: boolean,
  options: { legacy?: boolean } = {},
): Promise<PanelSnapshot> {
  const wantedLegacy = options.legacy === true
  const key = sessionId ?? ''
  // The management tab already carries the legacy list, so the Session view can
  // reuse its response; the reverse needs the extra batch, so it refetches.
  if (!refresh) {
    const cached = featureReads.get(key)
    if (cached !== undefined && Date.now() - cached.at < SHARED_READ_TTL_MS && (!wantedLegacy || cached.includesLegacy)) {
      return Promise.resolve(cached.value)
    }
    const pending = featureInflight.get(key)
    if (pending !== undefined && (!wantedLegacy || pending.includesLegacy)) return pending.promise
  }
  const request = callRoute<PanelSnapshot>('workspaces', {
    sessionId,
    refresh: refresh ? '1' : undefined,
    legacy: wantedLegacy ? '1' : '0',
  }).then((value) => {
    featureReads.set(key, { at: Date.now(), includesLegacy: wantedLegacy, value })
    return value
  }).finally(() => {
    if (featureInflight.get(key)?.promise === request) featureInflight.delete(key)
  })
  featureInflight.set(key, { includesLegacy: wantedLegacy, promise: request })
  return request
}

/**
 * Read one Workspace's detail: its repository table, documents, and Git state.
 *
 * The panel only asks for a Workspace whose card is expanded, so opening the
 * page never pays for repositories nobody is looking at.
 * @param sessionId - Session the panel belongs to.
 * @param workspace - Workspace directory name.
 * @param refresh - whether the Host should bypass its short-lived cache.
 * @returns the detail payload for that Workspace.
 */
export function fetchWorkspaceDetail(
  sessionId: string | undefined,
  workspace: string,
  refresh = false,
): Promise<PanelWorkspaceDetail> {
  const key = `${sessionId ?? ''}|${workspace}`
  if (!refresh) {
    const cached = detailReads.get(key)
    if (cached !== undefined && Date.now() - cached.at < DETAIL_TTL_MS) return Promise.resolve(cached.value)
    const pending = detailInflight.get(key)
    if (pending !== undefined) return pending
  }
  const request = callRoute<PanelWorkspaceDetail>('workspaces', {
    sessionId,
    // TEMP(03): the detail contract becomes `GET /workspace/api/workspaces/<slot>`
    // in ticket 03; this query parameter is the bridge until then.
    detail: workspace,
    refresh: refresh ? '1' : undefined,
  }).then((value) => {
    detailReads.set(key, { at: Date.now(), value })
    return value
  }).finally(() => {
    if (detailInflight.get(key) === request) detailInflight.delete(key)
  })
  detailInflight.set(key, request)
  return request
}

/**
 * Read one document for the panel.
 * @param sessionId - Session the panel belongs to.
 * @param workspace - workspace directory name.
 * @param path - document path relative to the workspace directory.
 * @returns the bounded document text.
 */
export function fetchDocument(
  sessionId: string | undefined,
  workspace: string,
  path: string,
): Promise<PanelDocument> {
  return callRoute<PanelDocument>('doc', { sessionId, workspace, path })
}

/**
 * Call one settings route and unwrap its envelope.
 * @param method - HTTP method.
 * @param path - route name below the settings prefix.
 * @param body - optional JSON body.
 * @param options - set `invalidate: false` for a write that cannot change the
 *   shared ownership and Session lists (a background self-heal, for example).
 * @returns the route value.
 * @throws with a readable message on transport or envelope failure.
 */
async function callSettings<T>(
  method: string,
  path: string,
  body?: unknown,
  options: { invalidate?: boolean } = {},
): Promise<T> {
  const url = new URL(`${SETTINGS_BASE}/${path}`, window.location.origin)
  const response = await fetch(url.toString(), {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (response.status === 404) {
    throw new Error('设置接口未注册（404）：插件 Host 端更新后需要重启 DeepSeek Harness')
  }
  if (!response.ok) throw new Error(`请求失败：HTTP ${response.status}`)
  const envelope = (await response.json()) as ApiEnvelope<T>
  if (!envelope.ok) throw new Error(envelope.error ?? '请求失败')
  if (envelope.value === undefined) throw new Error('响应缺少数据')
  // Anything but a read may have changed the lists the other tab shares.
  if (method !== 'GET' && options.invalidate !== false) invalidateSharedReads()
  return envelope.value
}

/**
 * Read the plugin configuration and token status.
 * @returns the settings page snapshot.
 */
export function fetchSettings(): Promise<SettingsSnapshot> {
  return callSettings<SettingsSnapshot>('GET', 'settings')
}

/**
 * Persist a settings patch.
 * @param patch - fields to change.
 * @returns the snapshot after the write.
 */
export function saveSettings(patch: Partial<WorkbenchConfigValues>): Promise<SettingsSnapshot> {
  return callSettings<SettingsSnapshot>('POST', 'settings', patch)
}

/**
 * Store the token of one Gitee instance in the credential store.
 * @param host - instance host.
 * @param token - the token value.
 * @returns the new token status.
 */
export function saveGiteeToken(host: string, token: string): Promise<GiteeTokenStatus> {
  return callSettings<GiteeTokenStatus>('POST', 'token', { host, token })
}

/**
 * Remove the stored token of one Gitee instance.
 * @param host - instance host.
 * @returns the new token status.
 */
export function clearGiteeToken(host: string): Promise<GiteeTokenStatus> {
  return callSettings<GiteeTokenStatus>('DELETE', `token?host=${encodeURIComponent(host)}`)
}

/**
 * Read pull requests for the workspace branches.
 * @param sessionId - Session whose project is scanned.
 * @param refresh - whether the Host should bypass its cache.
 * @returns per-workspace pull lists and the token state.
 */
export function fetchPulls(
  sessionId: string | undefined,
  refresh: boolean,
  options: { scope?: 'session' | 'project' } = {},
): Promise<PanelPulls> {
  const scope = options.scope === 'session' ? '&scope=session' : ''
  const path = `pulls?sessionId=${encodeURIComponent(sessionId ?? '')}${refresh ? '&refresh=1' : ''}${scope}`
  if (refresh) return callSettings<PanelPulls>('GET', path)
  return sharedGet(path, () => callSettings<PanelPulls>('GET', path))
}


/** Outcome of one workspace created from the panel. */
export interface CreatedWorkspace {
  ok: boolean
  workspace: string
  workspaceDir: string
  repos: Array<{ name: string; slot?: string; status: string; path: string; branch: string; error?: string; occupied?: string }>
  entered: string
  warnings: string[]
}

/**
 * List the main checkouts the create form can offer.
 * @param sessionId - Session whose project is scanned.
 * @returns local repositories sorted by name.
 */
export function fetchLocalRepositories(
  sessionId: string | undefined,
  options: { fetch?: boolean } = {},
): Promise<LocalRepository[]> {
  const suffix = options.fetch === true ? '&fetch=1' : ''
  return callSettings<LocalRepository[]>('GET', `repos?sessionId=${encodeURIComponent(sessionId ?? '')}${suffix}`)
}

/**
 * Create a workspace from the panel form.
 * @param sessionId - Session that will own it.
 * @param input - workspace name, repositories, and whether to enter it.
 * @returns the created workspace.
 */
export function createWorkspace(
  sessionId: string | undefined,
  input: {
    workspace: string
    repos: Array<{ name?: string; slot?: string; source?: string; branch?: string; base?: string; release?: boolean; integrationBranch?: string; kind?: 'dev' | 'contract' }>
    refs?: Array<{ name?: string; slot?: string; source?: string; branch: string }>
    enter: boolean
    /** Fetch origin before creating (the base then follows the remote trunk). */
    fetch?: boolean
  },
): Promise<CreatedWorkspace> {
  return callSettings<CreatedWorkspace>('POST', `create?sessionId=${encodeURIComponent(sessionId ?? '')}`, input)
}

/**
 * Point the Session's working directory at an existing worktree.
 * @param sessionId - Session to move.
 * @param path - target directory.
 * @returns the new cwd and the workspace it binds.
 */
export function bindWorkspace(
  sessionId: string | undefined,
  path: string,
  options: { takeover?: boolean } = {},
): Promise<{ cwd: string; boundWorkspace: string; previousFeature: string; previousRepo: string }> {
  return callSettings<{ cwd: string; boundWorkspace: string; previousFeature: string; previousRepo: string }>(
    'POST',
    `bind?sessionId=${encodeURIComponent(sessionId ?? '')}`,
    { path, ...options },
  )
}

/**
 * SSE endpoint that reports Host-side panel changes.
 * @param sessionId - Session whose project the panel reflects.
 * @returns absolute URL for EventSource.
 */
export function eventsUrl(sessionId: string | undefined): string {
  const url = new URL(`${BASE}/events`, window.location.origin)
  if (sessionId !== undefined && sessionId !== '') url.searchParams.set('sessionId', sessionId)
  return url.toString()
}

/** One live Session as the assign picker lists it. */
export interface LiveSession {
  id: string
  title?: string
  cwd: string
  /** Workspace directories this Session has bound. */
  workspaces?: string[]
  /** Whether the Session is currently running in this Host. */
  live?: boolean
}

/**
 * List the live Sessions with their titles, for the assign picker.
 * @returns live sessions.
 */
export function fetchSessions(sessionId: string | undefined, all = false): Promise<{ sessions: LiveSession[] }> {
  const path = `sessions?sessionId=${encodeURIComponent(sessionId ?? '')}${all ? '&all=1' : ''}`
  return sharedGet(path, () => callSettings<{ sessions: LiveSession[] }>('GET', path))
}

/**
 * Bind a Workspace to a specific live Session.
 * @param path - Workspace directory.
 * @param sessionId - target Session id.
 * @param takeover - whether to release the current owner.
 * @returns the target Session's new working directory.
 */
export function assignWorkspace(
  path: string,
  sessionId: string,
  takeover = false,
  callerSessionId?: string,
): Promise<{ sessionId: string; cwd: string; pending?: boolean }> {
  return callSettings<{ sessionId: string; cwd: string; pending?: boolean }>('POST', 'assign', {
    path,
    sessionId,
    takeover,
    callerSessionId: callerSessionId ?? '',
  })
}

/**
 * Release every Session bound to a Workspace.
 * @param path - Workspace directory.
 * @param callerSessionId - Session asking, used to resolve the project root.
 * @returns ids of the released Sessions.
 */
export function releaseWorkspace(path: string, callerSessionId?: string): Promise<{ released: string[] }> {
  return callSettings<{ released: string[] }>('POST', 'release', { path, callerSessionId: callerSessionId ?? '' })
}

/**
 * Move the Session back to the project root without releasing its Workspace.
 * @param sessionId - Session to move.
 * @returns the new working directory.
 */
export function leaveWorkspace(sessionId: string | undefined): Promise<{ cwd: string, previousWorkspace: string }> {
  return callSettings<{ cwd: string, previousWorkspace: string }>(
    'POST',
    `leave?sessionId=${encodeURIComponent(sessionId ?? '')}`,
    {},
  )
}

/** Branch lists for pickers. */
export interface BranchChoices {
  remote: string[]
  local: string[]
}

/**
 * List a repository's existing branches (remote first).
 * @param path - repository or worktree path.
 * @returns branch names.
 */
export function fetchBranches(path: string): Promise<BranchChoices> {
  return callSettings<BranchChoices>('GET', `branches?path=${encodeURIComponent(path)}`)
}

/**
 * Add, refresh, or remove a read-only reference repository.
 * @param input - workspace and action payload.
 * @returns the resulting reference, when any.
 */
export function referenceAction(input: {
  action: 'add' | 'remove' | 'refresh'
  workspace: string
  slot?: string
  name?: string
  source?: string
  branch?: string
  sessionId?: string
}): Promise<{ action: string, reference?: { slot: string, ref: string } }> {
  return callSettings('POST', 'reference', input)
}

/**
 * Set, clear, or apply-all the integration/release branch.
 * @param input - workspace and action payload.
 * @returns the resulting release status, when any.
 */
export function integrationAction(input: {
  action: 'set' | 'clear' | 'apply-all' | 'refresh'
  workspace: string
  slot?: string
  branch?: string
  sessionId?: string
}): Promise<{ action: string, release?: { state: string } }> {
  return callSettings('POST', 'integration', input)
}

/**
 * Create a Session whose working directory is a Workspace.
 * @param workspace - Workspace directory name.
 * @param sessionId - caller Session, used to resolve the project root.
 * @returns the created Session id and its directory.
 */
export function createSessionInWorkspace(
  workspace: string,
  sessionId?: string,
  options: { takeover?: boolean } = {},
): Promise<{ sessionId: string, cwd: string, released: string[], via?: 'controller' | 'manual' }> {
  return callSettings<{ sessionId: string, cwd: string, released: string[], via?: 'controller' | 'manual' }>(
    'POST',
    `new-session?sessionId=${encodeURIComponent(sessionId ?? '')}`,
    { workspace, ...options },
  )
}

/**
 * Give a detached contract worktree its short-lived development branch.
 * @param workspace - Workspace name.
 * @param slot - repository worktree directory name.
 * @param branch - branch to create or switch to; the Workspace feature branch by default.
 * @param sessionId - caller Session, used to resolve the project root.
 * @returns the branch now checked out.
 */
export function switchDevBranch(
  workspace: string,
  slot: string,
  branch: string,
  sessionId?: string,
): Promise<{ branch: string, path: string }> {
  return callSettings<{ branch: string, path: string }>(
    'POST',
    `dev-branch?sessionId=${encodeURIComponent(sessionId ?? '')}`,
    { workspace, slot, branch },
  )
}

/** A bound Workspace whose Session header is still the project root. */
export interface LegacyBinding {
  workspace: string
  owner: string
  ownerTitle: string
  headerCwd: string
  running: boolean
  needsMigration: boolean
  /** Whether the owner Session is loaded, and can therefore lend its history. */
  ownerLive?: boolean
}

/** A Session that was migrated into another one and can still be archived. */
export interface SupersededSession {
  sessionId: string
  supersededBy: string
  title: string
  /** Title of the replacement Session, when the Host could resolve it. */
  targetTitle?: string
  /** Workspace the replacement took over. */
  workspace?: string
}

/** Legacy bindings plus Sessions left behind by a migration. */
export interface LegacyReport {
  bindings: LegacyBinding[]
  superseded: SupersededSession[]
}

/** Remove empty DSH projects this plugin created for Workspaces. */
export function cleanupProjects(sessionId?: string): Promise<{ removed: string[] }> {
  // Both tabs self-heal the same project on mount; one run per Session is
  // enough, and it must not invalidate the batches the other tab is reading.
  const key = sessionId ?? ''
  const existing = cleanupRuns.get(key)
  if (existing !== undefined) return existing
  const task = callSettings<{ removed: string[] }>(
    'POST',
    `cleanup-projects?sessionId=${encodeURIComponent(key)}`,
    {},
    { invalidate: false },
  ).catch((error: unknown) => {
    cleanupRuns.delete(key)
    throw error
  })
  cleanupRuns.set(key, task)
  return task
}

/** Read the bindings that predate Workspace-created Sessions. */
export function fetchLegacyBindings(sessionId?: string): Promise<LegacyReport> {
  const path = `legacy-bindings?sessionId=${encodeURIComponent(sessionId ?? '')}`
  return sharedGet(path, () => callSettings<LegacyReport>('GET', path))
}

/** Move a bound Session into a Workspace-created Session that keeps a short digest. */
export function migrateSession(workspace: string, sessionId?: string, turns = 3): Promise<{ sessionId: string, cwd: string, previous: string, turns: number, via?: 'controller' | 'manual' }> {
  return callSettings('POST', `migrate-session?sessionId=${encodeURIComponent(sessionId ?? '')}`, { workspace, turns })
}

/** Archive the Session left behind by a migration. */
export function archiveSession(target: string): Promise<{ sessionId: string }> {
  return callSettings('POST', 'archive-session', { sessionId: target })
}

/** One file of a local PR range diff. */
export interface PrDiffFile {
  path: string
  added: number
  deleted: number
  binary: boolean
}

/** Changed files of a local PR range. */
export interface PrDiffSummary {
  baseRef: string
  headRef: string
  /** Absolute repository worktree the file paths are relative to. */
  worktree: string
  files: PrDiffFile[]
  truncated: boolean
  /** Explanation when a merged/closed PR has no local range. */
  note?: string
}

/** One file comparison of a local PR range. */
export interface PrDiffPatch {
  baseRef: string
  headRef: string
  patch: string
  truncated: boolean
}

/**
 * List the files between a PR's target and source branches, computed locally.
 * @param input - workspace, repository slot, branches, and caller Session.
 * @returns changed files and the refs actually used.
 */
export function fetchPrDiff(input: {
  workspace: string
  slot: string
  base: string
  head: string
  state?: string
  number?: number
  sessionId?: string
}): Promise<PrDiffSummary> {
  const query = new URLSearchParams({
    workspace: input.workspace,
    slot: input.slot,
    base: input.base,
    head: input.head,
    state: input.state ?? '',
    number: input.number === undefined ? '' : String(input.number),
    sessionId: input.sessionId ?? '',
  })
  return callSettings<PrDiffSummary>('GET', `diff?${query.toString()}`)
}

/**
 * Compare one file in a local PR range.
 * @param input - range plus the repository-relative path.
 * @returns the unified diff text.
 */
export function fetchPrPatch(input: {
  workspace: string
  slot: string
  base: string
  head: string
  file: string
  sessionId?: string
}): Promise<PrDiffPatch> {
  const query = new URLSearchParams({
    workspace: input.workspace,
    slot: input.slot,
    base: input.base,
    head: input.head,
    file: input.file,
    sessionId: input.sessionId ?? '',
  })
  return callSettings<PrDiffPatch>('GET', `diff?${query.toString()}`)
}

/** One commit row of a branch history page. */
export interface CommitRow {
  sha: string
  short: string
  author: string
  at: string
  subject: string
}

/** One working-tree change file. */
export interface ChangeFile {
  path: string
  added: number
  deleted: number
  binary: boolean
  group: 'staged' | 'unstaged' | 'untracked'
}

/** Branch history plus the working-tree state. */
export interface HistoryPage {
  branch: string
  head: string
  worktree: string
  commits: CommitRow[]
  hasMore: boolean
  changes: ChangeFile[]
}

/** One file changed by a commit. */
export interface CommitFile {
  path: string
  added: number
  deleted: number
  binary: boolean
}

/** One patch result. */
export interface HistoryPatch {
  patch: string
  truncated: boolean
  binary?: boolean
}

/**
 * Read the checked-out branch's newest commits and the working-tree changes.
 * @param input - workspace, slot, pagination, and caller Session.
 * @returns the history page.
 */
export function fetchHistory(input: {
  workspace: string
  slot: string
  skip?: number
  limit?: number
  sessionId?: string
}): Promise<HistoryPage> {
  const query = new URLSearchParams({
    workspace: input.workspace,
    slot: input.slot,
    skip: String(input.skip ?? 0),
    limit: String(input.limit ?? 20),
    sessionId: input.sessionId ?? '',
  })
  return callSettings<HistoryPage>('GET', `history?${query.toString()}`)
}

/**
 * List the files one commit changed.
 * @param input - workspace, slot, revision, and caller Session.
 * @returns the changed files.
 */
export function fetchCommitFiles(input: {
  workspace: string
  slot: string
  rev: string
  sessionId?: string
}): Promise<{ files: CommitFile[] }> {
  const query = new URLSearchParams({
    workspace: input.workspace,
    slot: input.slot,
    kind: 'commit',
    rev: input.rev,
    sessionId: input.sessionId ?? '',
  })
  return callSettings<{ files: CommitFile[] }>('GET', `history-diff?${query.toString()}`)
}

/**
 * Read one file's patch inside a commit.
 * @param input - workspace, slot, revision, file, and caller Session.
 * @returns the patch.
 */
export function fetchCommitFilePatch(input: {
  workspace: string
  slot: string
  rev: string
  file: string
  sessionId?: string
}): Promise<HistoryPatch> {
  const query = new URLSearchParams({
    workspace: input.workspace,
    slot: input.slot,
    kind: 'commit',
    rev: input.rev,
    file: input.file,
    sessionId: input.sessionId ?? '',
  })
  return callSettings<HistoryPatch>('GET', `history-diff?${query.toString()}`)
}

/**
 * Read one working-tree file's patch.
 * @param input - workspace, slot, group, path, and caller Session.
 * @returns the patch.
 */
export function fetchWorktreePatch(input: {
  workspace: string
  slot: string
  group: ChangeFile['group']
  file: string
  sessionId?: string
}): Promise<HistoryPatch> {
  const query = new URLSearchParams({
    workspace: input.workspace,
    slot: input.slot,
    kind: input.group,
    file: input.file,
    sessionId: input.sessionId ?? '',
  })
  return callSettings<HistoryPatch>('GET', `history-diff?${query.toString()}`)
}

/** One live Session that already sits inside a directory. */
export interface OccupiedSession {
  sessionId: string
  cwd: string
}

/**
 * Live Sessions (other than this one) whose working directory is inside a path.
 * @param sessionId - asking Session.
 * @param path - workspace or worktree directory.
 * @returns the occupying Sessions.
 */
export function fetchOccupancy(sessionId: string | undefined, path: string): Promise<{ sessions: OccupiedSession[] }> {
  return callSettings<{ sessions: OccupiedSession[] }>(
    'GET',
    `occupancy?sessionId=${encodeURIComponent(sessionId ?? '')}&path=${encodeURIComponent(path)}`,
  )
}


/** Outcome of deleting a Worktrees directory. */
export interface DeletedWorktrees {
  ok: boolean
  workspace: string
  workspaceDir: string
  removed: Array<{ repo: string; path: string; branch: string }>
  keptDocs: boolean
  deleted: boolean
  warnings: string[]
}

/**
 * Remove every worktree of a Worktrees directory, optionally the directory too.
 * @param sessionId - Session whose project is used.
 * @param input - workspace, mode, and whether to discard uncommitted changes.
 * @returns what was removed and what was kept.
 */
export function deleteSingleWorktree(
  sessionId: string | undefined,
  workspace: string,
  slot: string,
): Promise<{ ok: boolean; workspace: string; repo: string; path: string; branch: string; removed: boolean; branchDeleted: boolean; message: string }> {
  return callSettings<{ ok: boolean; workspace: string; repo: string; path: string; branch: string; removed: boolean; branchDeleted: boolean; message: string }>('POST', `remove?sessionId=${encodeURIComponent(sessionId ?? '')}`, { workspace, repo: slot })
}

/** Remove a whole Worktrees directory. */
export function deleteWorktrees(
  sessionId: string | undefined,
  input: { workspace: string; mode: 'worktrees' | 'all'; force?: boolean },
): Promise<DeletedWorktrees> {
  return callSettings<DeletedWorktrees>('POST', `delete?sessionId=${encodeURIComponent(sessionId ?? '')}`, input)
}

/**
 * Drop this Session's binding by moving its working directory to the project root.
 * @param sessionId - Session to unbind.
 * @returns the new working directory.
 */
export function unbindWorkspace(sessionId: string | undefined): Promise<{ cwd: string }> {
  return callSettings<{ cwd: string }>('POST', `unbind?sessionId=${encodeURIComponent(sessionId ?? '')}`, {})
}


/** One remembered worktree of a Session. */
export interface BindingEntry {
  path: string
  workspace: string
  slot: string
  branch: string
  lastUsedAt: string
  valid?: boolean
}

/** Remembered worktrees plus the one currently active. */
export interface BindingsSnapshot {
  active?: { workspace: string; slot: string; path: string }
  entries: BindingEntry[]
}

/**
 * Read the worktrees a Session remembers.
 * @param sessionId - owning Session.
 * @returns remembered entries and the active one.
 */
export function fetchBindings(sessionId: string | undefined): Promise<BindingsSnapshot> {
  const path = `bindings?sessionId=${encodeURIComponent(sessionId ?? '')}`
  return sharedGet(path, () => callSettings<BindingsSnapshot>('GET', path))
}

/**
 * Switch a Session to a remembered worktree.
 * @param sessionId - owning Session.
 * @param path - worktree path.
 * @returns the new active binding and the refreshed list.
 */
export function switchWorktree(
  sessionId: string | undefined,
  path: string,
  options: { takeover?: boolean } = {},
): Promise<BindingsSnapshot & { cwd: string }> {
  return callSettings<BindingsSnapshot & { cwd: string }>(
    'POST',
    `switch?sessionId=${encodeURIComponent(sessionId ?? '')}`,
    { path, ...options },
  )
}

/**
 * Forget a remembered worktree (does not touch files).
 * @param sessionId - owning Session.
 * @param path - worktree path.
 * @returns the refreshed list.
 */
export function forgetWorktreeRecord(
  sessionId: string | undefined,
  path: string,
): Promise<{ entries: BindingEntry[] }> {
  return callSettings<{ entries: BindingEntry[] }>(
    'POST',
    `forget?sessionId=${encodeURIComponent(sessionId ?? '')}`,
    { path },
  )
}


/**
 * Adopt an existing worktree into a workspace directory.
 * @param sessionId - Session whose project is used.
 * @param input - workspace, existing path, and destination slot.
 * @returns the move result.
 */
export function adoptIntoFeature(
  sessionId: string | undefined,
  input: { workspace: string; path: string; slot?: string },
): Promise<{ ok: boolean; workspace: string; repo: string; from: string; to: string; branch: string; message: string }> {
  return callSettings<{ ok: boolean; workspace: string; repo: string; from: string; to: string; branch: string; message: string }>(
    'POST',
    `adopt?sessionId=${encodeURIComponent(sessionId ?? '')}`,
    input,
  )
}
