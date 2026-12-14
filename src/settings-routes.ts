/**
 * Host handlers of the settings page and the panel's PR column.
 *
 * `/workspace/api/settings` reads and writes the plugin's configuration
 * row, `/token` stores or removes the Gitee token through the credential seam,
 * and `/pulls` reports pull requests for the workspace branches.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import type {
  AgentDefaultModelLike,
  SessionTitleServiceLike,
  ModelSelectionStateLike,
  SessionControllerLike,
  SessionQueryServiceLike,
  SessionRecordLike,
  ToolRunContext,
  WorkbenchContext,
  WorkspaceEntityLike,
  WorkspaceRegistryLike,
} from './dsh.js'
import type { FetchLike } from './gitee.js'
import { boundWorkspaceOf } from './bound.js'
import { randomUUID } from 'node:crypto'
import { canonicalPath, git, gitCallStats, isDirectory, repositoryRoot } from './git.js'
import { recordRequest } from './perf.js'
import { branchForFeature, requireRepositoryName, requireWorkspaceName, workspacePath } from './layout.js'
import { listPrFiles, prFilePatch } from './pr-diff.js'
import { commitFiles, commitPatch, listHistory, worktreePatch } from './history.js'
import { isInside } from './git.js'
import { invalidatePanel, listLocalRepositories } from './panel-data.js'
import { adoptWorktree, createFeature, removeFeatureWorktrees, removeWorktree, scanProject, unbindSession } from './workspaces.js'
import { forgetWorktree, listRemembered, moveSessionsOut, rememberWorktree, workspaceOwnerMap, workspaceOwners, sessionsUsing } from './bindings.js'
import { currentBranch } from './git.js'
import { optionalService, readJsonBody, resolveRouteRoot, resolveSessionTitles, withTimeout, writeJson } from './panel-routes.js'
import {
  readConfigSnapshot,
  removeToken,
  storeToken,
  writeConfigSnapshot,
} from './settings-store.js'
import { collectPulls } from './pulls.js'
import { addReference, listReferenceBranches, refreshReference, removeReference } from './refs.js'
import { refreshIntegrationStatus, releaseStatus } from './integration.js'
import { repoKindOf, setIntegrationBranch, setIntegrationBranchAll } from './workspace-manifest.js'
import { bindingsOf, bindInLedger, releaseInLedger, sessionsOf, touchSessionInLedger, workspaceNameOf } from './ledger.js'
import { readSessionProjections } from './session-state.js'

/** Prefix of the routes that need the configuration editor and credentials. */
export const SETTINGS_API_PATH = '/workspace/settings-api'

/** Options that let tests run without network. */
export interface SettingsRouteOptions {
  fetchImpl?: FetchLike
}

/**
 * Serve one settings or PR request.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param options - fetch override for tests.
 * @param req - HTTP request.
 * @param res - HTTP response.
 * @returns whether the request belonged to this module.
 */
/**
 * Remember a worktree for a Session, deriving its workspace, slot, and branch.
 * @param ctx - plugin context.
 * @param sessionId - owning Session.
 * @param root - canonical project root.
 * @param target - canonical worktree path.
 */
async function rememberPath(ctx: WorkbenchContext, sessionId: string, root: string, target: string): Promise<void> {
  if (sessionId === '') return
  const bound = await boundWorkspaceOf(ctx, root, { header: { cwd: target } })
  if (bound === undefined) return
  const workspaceDir = await canonicalPath(join(root, bound.workspace))
  const branch = bound.repo === '' ? '' : await currentBranch(target, { timeoutMs: 10_000 }).catch(() => '')
  await rememberWorktree(sessionId, root, {
    path: workspaceDir,
    workspace: bound.workspace,
    slot: '',
    branch,
  })
}

/**
 * Resolve any path inside a Worktrees directory to that directory itself.
 *
 * Binding is workspace-level: a Session belongs to one Worktrees directory, even
 * when its working directory is a repository worktree inside it.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param raw - user-supplied path.
 * @returns the canonical workspace directory.
 */
async function resolveFeatureDir(ctx: WorkbenchContext, root: string, raw: string): Promise<string> {
  const target = await canonicalPath(raw)
  if (!isInside(target, root)) throw new Error('目标路径不在项目目录内')
  if (!(await isDirectory(target))) throw new Error(`目录不存在：${target}`)
  const bound = await boundWorkspaceOf(ctx, root, { header: { cwd: target } })
  if (bound === undefined) throw new Error('目标不在任何 Workspace 目录内；请选择一个 Workspace')
  return canonicalPath(join(root, bound.workspace))
}

/**
 * Record a binding in the plugin ledger after a cwd change.
 * @param root - canonical project root.
 * @param target - directory the Session now sits in.
 * @param sessionId - owning Session.
 * @param source - provenance label.
 */
async function rememberInLedger(
  root: string,
  target: string,
  sessionId: string,
  source: 'bind' | 'assign' | 'switch' | 'create' | 'adopt',
): Promise<void> {
  if (sessionId === '') return
  const canonicalRoot = await canonicalPath(root)
  const name = workspaceNameOf(await canonicalPath(target), canonicalRoot)
  if (name === undefined) return
  await bindInLedger(canonicalRoot, name, sessionId, { source })
}

/**
 * Refuse to take a directory that live Sessions are working in, unless the
 * caller explicitly takes it over; a takeover unbinds those Sessions to the
 * project root first.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param target - directory about to be bound.
 * @param sessionId - Session doing the binding.
 * @param takeover - whether the caller agreed to unbind the others.
 */
/**
 * Whether a Session's own Agent is inside a turn right now.
 *
 * Read from the Host's `turn` projection, which counts a turn waiting for an
 * approval or an answer as running. Absent services or an unexpected shape read
 * as "not running": the guard must never block a switch on a guess.
 * @param ctx - plugin context.
 * @param sessionId - Session to inspect.
 * @returns whether a turn is open.
 */
function turnRunning(ctx: WorkbenchContext, sessionId: string): boolean {
  if (sessionId === '') return false
  const projections = optionalService(() => ctx.get?.('sessionProjections')) as
    | { snapshot?: (session: unknown) => { values?: Record<string, unknown> } }
    | undefined
  if (typeof projections?.snapshot !== 'function') return false
  const session = optionalService(() => ctx.sessions)?.get(sessionId)
  if (session === undefined) return false
  try {
    const values = projections.snapshot(session).values
    // The Host registers this projection as `turnBoundary`; the older `turn` key
    // is accepted defensively so a rename cannot silently disable the guard.
    const turn = (values?.turnBoundary ?? values?.turn) as { openTurnStartSeq?: unknown } | undefined
    return typeof turn?.openTurnStartSeq === 'number'
  } catch {
    return false
  }
}

/** Text of one derived message content array, trimmed to a bounded length. */
function messageText(content: unknown, maxChars = 600): string {
  if (typeof content === 'string') return content.slice(0, maxChars)
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const text = (block as { text?: unknown }).text
    if (typeof text === 'string' && text.trim() !== '') parts.push(text.trim())
  }
  return parts.join('\n').slice(0, maxChars)
}

/**
 * Make sure DSH has a project for a Workspace directory, and attach a Session to it.
 *
 * A Session created in a directory DSH has never seen belongs to no project, so
 * the sidebar shows it nowhere. Creating the project is idempotent, and
 * `attachSession` is what actually places the Session in the project's list.
 * @param ctx - plugin context.
 * @param directory - Workspace directory.
 * @param sessionId - Session to attach, when it should join that project.
 */
async function ensureProject(ctx: WorkbenchContext, directory: string, sessionId?: string): Promise<void> {
  const registry = optionalService(() => ctx.get?.('workspaceRegistry')) as WorkspaceRegistryLike | undefined
  if (registry?.create === undefined) return
  try {
    const project = await registry.create(directory, directory.split('/').filter(Boolean).at(-1) ?? directory)
    if (sessionId !== undefined && sessionId !== '' && project?.attachSession !== undefined) {
      await project.attachSession(sessionId)
    }
    // A project we just created but could not attach a Session to would only show
    // up as an empty group in the sidebar; remove that empty registration.
    if (sessionId !== undefined && sessionId !== '' && project !== undefined) {
      const entity = project as WorkspaceEntityLike & { sessionIds?: readonly string[], id?: string }
      if ((entity.sessionIds?.length ?? 1) === 0 && entity.id !== undefined && registry.delete !== undefined) {
        await registry.delete(entity.id)
      }
    }
  } catch {
    // Grouping is best effort; the Session itself still works without a project.
  }
}

/**
 * A conversation-less Session already created for this Workspace.
 *
 * The Host reuses it instead of minting another, and its `blank` metadata is the
 * same flag the sidebar uses to keep it out of the tree until the first prompt.
 * A Session that is currently open is left alone: reusing it would retarget a
 * conversation the user is looking at.
 * @param ctx - plugin context.
 * @param directory - canonical Workspace directory.
 * @returns a reusable Session id, or undefined.
 */
async function reusableBlank(ctx: WorkbenchContext, directory: string): Promise<string | undefined> {
  let projections: Record<string, { blank?: boolean, cwd?: string }> = {}
  try {
    projections = await readSessionProjections() as Record<string, { blank?: boolean, cwd?: string }>
  } catch {
    return undefined
  }
  for (const id of Object.keys(projections)) {
    const projection = projections[id]
    if (projection?.blank !== true || projection.cwd === undefined) continue
    let cwd = ''
    try {
      cwd = await canonicalPath(projection.cwd)
    } catch {
      continue
    }
    if (cwd !== directory) continue
    if (optionalService(() => ctx.sessions)?.get(id) !== undefined) continue
    return id
  }
  return undefined
}

/**
 * Create a Session that DSH itself places in a Workspace.
 *
 * `sessionController.create({ workspaceId })` is the platform's own
 * new-conversation path: it takes the directory from the project, records the
 * default model route, composes the Agent preset, and attaches the Session to
 * that project. Creating through `agents.create` instead is what left Sessions
 * visible nowhere and failing their first turn, so the Host path is preferred
 * and the manual one only covers a Host that mounts no session controller.
 * @param ctx - plugin context.
 * @param directory - Workspace directory the Session should work in.
 * @param source - Session whose route the fallback path should reuse.
 * @returns the new Session id and the path that produced it.
 */
async function createWorkspaceSession(
  ctx: WorkbenchContext,
  directory: string,
  source?: SessionRecordLike,
  options: { reuseBlank?: boolean } = {},
): Promise<{ id: string, via: 'controller' | 'manual' }> {
  const controller = optionalService(() => ctx.get?.('sessionController')) as SessionControllerLike | undefined
  const registry = optionalService(() => ctx.get?.('workspaceRegistry')) as WorkspaceRegistryLike | undefined
  if (controller?.create !== undefined && registry?.create !== undefined) {
    try {
      const title = directory.split('/').filter(Boolean).at(-1) ?? directory
      const project = await registry.create(directory, title)
      const projectId = project?.id ?? ''
      if (projectId !== '') {
        // DSH lists a conversation-less Session only after its first prompt, so a
        // fresh blank per click would pile up invisible ones. Its own "new
        // conversation" flow reuses the Workspace's blank instead.
        const reuse = options.reuseBlank === true ? await reusableBlank(ctx, await canonicalPath(directory)) : undefined
        const created = await controller.create({
          workspaceId: projectId,
          ...(reuse === undefined ? {} : { sessionId: reuse }),
        })
        const sessionId = created?.sessionId ?? ''
        if (sessionId !== '') return { id: sessionId, via: 'controller' }
      }
    } catch {
      // A Host that refuses the in-process call still gets a working Session
      // through the manual path below.
    }
  }
  const agents = optionalService(() => ctx.agents)
  if (agents?.create === undefined) throw new Error('当前 Host 不支持创建会话')
  const route = await resolveAgentRoute(ctx, source)
  const created = await agents.create({
    sessionId: `session-${randomUUID()}`,
    meta: { cwd: directory },
    ...(route === undefined ? {} : { agentOptions: route }),
  })
  const id = created?.agent?.id ?? ''
  if (id === '') throw new Error('会话已创建但没有返回 id')
  await ensureProject(ctx, directory, id)
  return { id, via: 'manual' }
}

/**
 * Header facts of every persisted Session: its directory and its direct parent.
 *
 * `ctx.sessions` only answers for Sessions loaded in this process, but a
 * replacement created by an earlier migration is just a stored Session. The
 * query service reads the store, which is what keeps that history usable.
 * @param ctx - plugin context.
 * @returns Session id → header facts, empty when the service is absent.
 */
async function readSessionHeaders(ctx: WorkbenchContext): Promise<Map<string, { cwd: string, parentSession: string, origin: string }>> {
  const map = new Map<string, { cwd: string, parentSession: string, origin: string }>()
  const query = optionalService(() => ctx.get?.('sessionQuery')) as SessionQueryServiceLike | undefined
  if (query?.listSessions === undefined) return map
  try {
    for (const record of await query.listSessions()) {
      const id = record.header.id ?? ''
      if (id === '') continue
      map.set(id, {
        cwd: record.header.cwd ?? '',
        parentSession: record.header.parentSession ?? '',
        origin: record.header.origin ?? '',
      })
    }
  } catch {
    // The store is optional; live Sessions still drive the migration offer.
  }
  return map
}

/**
 * Summarize the last few user/assistant exchanges of the Session being replaced.
 * @param ctx - plugin context.
 * @param sessionId - Session being migrated away from.
 * @param source - its live record.
 * @param turns - how many recent user messages to keep.
 * @returns the digest text and how many exchanges it covers.
 */
async function buildMigrationDigest(
  source: SessionRecordLike,
  turns: number,
): Promise<{ text: string, turns: number }> {
  let messages: readonly { role?: string, content?: unknown }[] = []
  try {
    messages = source.deriveMessages?.() ?? []
  } catch {
    messages = []
  }
  const blocks: string[] = []
  let counted = 0
  for (let index = messages.length - 1; index >= 0 && counted < turns; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    const role = message.role ?? ''
    if (role !== 'user' && role !== 'assistant') continue
    const text = messageText(message.content)
    if (text === '') continue
    blocks.unshift(`${role === 'user' ? '用户' : '助手'}：${text}`)
    if (role === 'user') counted += 1
  }
  const header = `【从旧会话迁移的上下文摘要】以下是最近 ${counted} 轮对话，仅作背景参考，后续请以当前工作目录为准。`
  return {
    text: counted === 0 ? `${header}\n（原会话没有可迁移的对话内容。）` : `${header}\n${blocks.join('\n')}`,
    turns: counted,
  }
}

/**
 * Give the migrated Session a readable title instead of the digest's first line.
 * @param ctx - plugin context.
 * @param sessionId - new Session id.
 * @param previousTitle - title of the Session it replaces, when known.
 * @returns the title the new Session carries.
 */
async function appendMigrationTitle(ctx: WorkbenchContext, sessionId: string, previousTitle: string): Promise<string> {
  const session = optionalService(() => ctx.sessions)?.get(sessionId) as
    | { append?: (type: string, data: unknown) => void }
    | undefined
  const title = previousTitle.trim() === '' ? '迁移后的会话' : `${previousTitle.trim()}（迁移）`
  if (session === undefined) return title
  // The title service owns this event: a hand-written payload without
  // `messageSeqs` and a `source` makes the whole stored log fail its format
  // check, which locks the Session out of the history view entirely.
  const titles = optionalService(() => ctx.get?.('sessionTitle')) as SessionTitleServiceLike | undefined
  if (titles?.rename !== undefined) {
    try {
      titles.rename(session, title)
      return title
    } catch {
      // Fall through to the explicit payload below.
    }
  }
  if (session.append === undefined) return title
  try {
    session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
  } catch {
    // A title is cosmetic; the migration itself already succeeded.
  }
  return title
}

/**
 * Route a newly created Agent should run on.
 *
 * A Session created programmatically carries no model selection, and an Agent
 * without a provider and model fails its first turn ("has no provider/model").
 * The source Session's recorded choice is the closest thing to "keep working
 * the way you were"; the Host default covers a Session that recorded none.
 * @param ctx - plugin context.
 * @param source - Session whose choice should carry over, when known.
 * @returns a route, or undefined when neither source names one.
 */
async function resolveAgentRoute(
  ctx: WorkbenchContext,
  source?: SessionRecordLike,
): Promise<{ provider: string, model: string, reasoningEffort?: string } | undefined> {
  if (source !== undefined) {
    const projections = optionalService(() => ctx.get?.('sessionProjections')) as
      | { snapshot?: (session: unknown) => { values?: Record<string, unknown> } }
      | undefined
    if (typeof projections?.snapshot === 'function') {
      try {
        const state = projections.snapshot(source).values?.modelSelection as ModelSelectionStateLike | undefined
        const chosen = state?.pending ?? state?.lastUsed
        const provider = typeof chosen?.provider === 'string' ? chosen.provider : ''
        const model = typeof chosen?.model === 'string' ? chosen.model : ''
        if (provider !== '' && model !== '') {
          return {
            provider,
            model,
            ...(chosen?.reasoningEffort === undefined ? {} : { reasoningEffort: String(chosen.reasoningEffort) }),
          }
        }
      } catch {
        // An unreadable projection falls through to the Host default.
      }
    }
  }
  const fallback = optionalService(() => ctx.get?.('agentDefaultModel')) as AgentDefaultModelLike | undefined
  try {
    const selection = fallback?.currentSelection?.()
    if (selection !== undefined && selection.provider !== '' && selection.model !== '') {
      return {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: String(selection.reasoningEffort) }),
      }
    }
  } catch {
    // Without a default the Session stays unselected; the panel can repair it.
  }
  return undefined
}

/**
 * Record a route for a Session that has none, so its first turn can run.
 *
 * A migration made by an older version left the replacement with no selection;
 * the Session is only writable while it is live, which is exactly when the user
 * opens it, so the repair happens on the panel load that follows.
 * @param ctx - plugin context.
 * @param sessionId - Session to repair.
 * @param route - route to record.
 * @returns whether a selection was recorded.
 */
async function repairSessionRoute(
  ctx: WorkbenchContext,
  sessionId: string,
  route: { provider: string, model: string, reasoningEffort?: string } | undefined,
): Promise<boolean> {
  if (route === undefined || sessionId === '') return false
  const session = optionalService(() => ctx.sessions)?.get(sessionId)
  if (session === undefined) return false
  const projections = optionalService(() => ctx.get?.('sessionProjections')) as
    | { snapshot?: (session: unknown) => { values?: Record<string, unknown> } }
    | undefined
  if (typeof projections?.snapshot === 'function') {
    try {
      const state = projections.snapshot(session).values?.modelSelection as ModelSelectionStateLike | undefined
      const chosen = state?.pending ?? state?.lastUsed
      if (typeof chosen?.provider === 'string' && typeof chosen?.model === 'string' && chosen.provider !== '') return false
    } catch {
      // An unreadable projection is treated as "no selection".
    }
  }
  const target = session as unknown as { append?: (type: string, data: unknown) => void }
  if (target.append === undefined) return false
  try {
    target.append('model/selection', {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    })
    return true
  } catch {
    return false
  }
}

/**
 * Copy the sandbox mode and approval policy of the Session being replaced.
 *
 * A Session created programmatically starts on the Host defaults, which are
 * stricter than what the user had chosen by hand; the replacement would then
 * refuse paths the old Session used to write. Only values the source really
 * carries are copied, and a Host that refuses the event leaves it at its default.
 * @param ctx - plugin context.
 * @param source - Session whose settings should carry over.
 * @param sessionId - Session to configure.
 */
async function inheritSessionPolicy(
  ctx: WorkbenchContext,
  source: SessionRecordLike,
  sessionId: string,
): Promise<void> {
  const projections = optionalService(() => ctx.get?.('sessionProjections')) as
    | { snapshot?: (session: unknown) => { values?: Record<string, unknown> } }
    | undefined
  if (typeof projections?.snapshot !== 'function' || sessionId === '') return
  let values: Record<string, unknown> | undefined
  try {
    values = projections.snapshot(source).values
  } catch {
    return
  }
  const target = optionalService(() => ctx.sessions)?.get(sessionId) as
    | { append?: (type: string, data: unknown) => void }
    | undefined
  if (target?.append === undefined) return
  const sandbox = values?.sandboxMode
  if (typeof sandbox === 'string' && sandbox !== '') {
    try {
      target.append('sandbox/mode', { mode: sandbox })
    } catch {
      // The Host keeps its default; nothing else breaks.
    }
  }
  const approval = values?.approvalState as { policy?: unknown } | undefined
  if (typeof approval?.policy === 'string' && approval.policy !== '') {
    try {
      target.append('approval/policy', { policy: approval.policy })
    } catch {
      // Same as above.
    }
  }
}

/**
 * Queue the migration digest as pending input for the replacement's first turn.
 *
 * The digest must NOT be appended as `user/message`: no turn exists yet, so it
 * would become surface node 0, while the stored-log format only admits the
 * system prompt there ("system/message requires a protected first surface
 * head"). The log would then refuse to load and the migrated Session would be
 * locked out of the history view. Pending Inbox input is projection state, not
 * surface state, so it passes the format check and is claimed as an ordinary
 * user message right after the system prompt when the first turn starts.
 * `next-step` keeps it inside that turn instead of opening a turn of its own.
 * @param ctx - plugin context.
 * @param sessionId - new Session id.
 * @param digest - text produced by {@link buildMigrationDigest}.
 */
async function appendMigrationDigest(
  ctx: WorkbenchContext,
  sessionId: string,
  digest: { text: string },
): Promise<void> {
  const session = optionalService(() => ctx.sessions)?.get(sessionId) as
    | { append?: (type: string, data: unknown) => void }
    | undefined
  try {
    // The stored-log format identifies every queued message: without `id` the
    // Session fails validation on load and its whole history stops opening.
    session?.append?.('agent/inbox/spliced', {
      target: 'next-step',
      start: 0,
      inserted: [{
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: digest.text }],
        source: { kind: 'user' },
      }],
    })
  } catch {
    // A digest is best-effort: the migration itself already succeeded.
  }
}

/**
 * Refuse a working-directory change while the Session is mid-turn.
 * @param ctx - plugin context.
 * @param sessionId - Session to inspect.
 * @param force - caller explicitly accepted the interruption.
 */
function assertNotRunning(ctx: WorkbenchContext, sessionId: string, force: unknown): void {
  if (force === true) return
  if (!turnRunning(ctx, sessionId)) return
  throw new Error('这个会话正在执行任务，等这一轮结束再切换工作目录（切早了后续工具调用会换根）')
}

async function claimDirectory(
  ctx: WorkbenchContext,
  root: string,
  target: string,
  sessionIds: readonly string[],
  takeover: boolean,
): Promise<void> {
  // Ownership is exclusive and the ledger is authoritative; live Sessions whose
  // cwd points here are reconciled rather than trusted on their own.
  const canonicalRoot = await canonicalPath(root)
  const name = workspaceNameOf(target, canonicalRoot)
  const others: Array<{ sessionId: string, cwd: string }> = []
  if (name !== undefined) {
    const binding = (await bindingsOf(canonicalRoot))[name]
    if (binding !== undefined && !sessionIds.includes(binding.owner)) others.push({ sessionId: binding.owner, cwd: '' })
  }
  for (const row of await sessionsUsing(ctx, root, target)) {
    if (row.sessionId === '' || sessionIds.includes(row.sessionId)) continue
    if (!others.some(other => other.sessionId === row.sessionId)) others.push(row)
  }
  if (others.length === 0) return
  if (!takeover) {
    const owners = others.map(row => row.sessionId).join('、')
    throw new Error(
      `这个 Workspace 正被 ${others.length} 个会话绑定（${owners}）；`
      + '确认接管后原会话会先解绑回项目根目录，再绑定到本会话',
    )
  }
  if (name !== undefined) await releaseInLedger(canonicalRoot, name)
  for (const owner of others) if (owner.cwd !== '') await forgetWorktree(owner.sessionId, target)
  await moveSessionsOut(ctx, root, target, AbortSignal.timeout(10_000))
}

/**
 * Answer one settings request, recording its cost.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param options - route options such as the credential store.
 * @param req - incoming request.
 * @param res - response to write.
 * @returns whether this route owned the request.
 */
export async function handleSettingsRequest(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  options: SettingsRouteOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const started = performance.now()
  const url = (req.url ?? '/').split('?')[0]
  const before = gitCallStats().total
  try {
    return await handleSettingsRequestInner(ctx, settings, options, req, res)
  } finally {
    await recordRequest('settings', performance.now() - started, {
      url,
      git: gitCallStats().total - before,
    })
  }
}

async function handleSettingsRequestInner(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  options: SettingsRouteOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const pathname = url.pathname.replace(/\/+$/u, '')
  const method = req.method ?? 'GET'
  const owned = pathname === `${SETTINGS_API_PATH}/settings`
    || pathname === `${SETTINGS_API_PATH}/token`
    || pathname === `${SETTINGS_API_PATH}/pulls`
    || pathname === `${SETTINGS_API_PATH}/repos`
    || pathname === `${SETTINGS_API_PATH}/create`
    || pathname === `${SETTINGS_API_PATH}/bind`
    || pathname === `${SETTINGS_API_PATH}/delete`
    || pathname === `${SETTINGS_API_PATH}/remove`
    || pathname === `${SETTINGS_API_PATH}/unbind`
    || pathname === `${SETTINGS_API_PATH}/bindings`
    || pathname === `${SETTINGS_API_PATH}/switch`
    || pathname === `${SETTINGS_API_PATH}/forget`
    || pathname === `${SETTINGS_API_PATH}/occupancy`
    || pathname === `${SETTINGS_API_PATH}/adopt`
    || pathname === `${SETTINGS_API_PATH}/sessions`
    || pathname === `${SETTINGS_API_PATH}/assign`
    || pathname === `${SETTINGS_API_PATH}/release`
    || pathname === `${SETTINGS_API_PATH}/leave`
    || pathname === `${SETTINGS_API_PATH}/branches`
    || pathname === `${SETTINGS_API_PATH}/dev-branch`
    || pathname === `${SETTINGS_API_PATH}/reference`
    || pathname === `${SETTINGS_API_PATH}/integration`
    || pathname === `${SETTINGS_API_PATH}/diff`
    || pathname === `${SETTINGS_API_PATH}/history`
    || pathname === `${SETTINGS_API_PATH}/history-diff`
    || pathname === `${SETTINGS_API_PATH}/new-session`
    || pathname === `${SETTINGS_API_PATH}/legacy-bindings`
    || pathname === `${SETTINGS_API_PATH}/migrate-session`
    || pathname === `${SETTINGS_API_PATH}/archive-session`
    || pathname === `${SETTINGS_API_PATH}/cleanup-projects`
  if (!owned) return false
  try {
    if (pathname === `${SETTINGS_API_PATH}/settings`) {
      if (method === 'GET') {
        writeJson(res, { ok: true, value: await readConfigSnapshot(ctx) })
        return true
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        writeJson(res, { ok: true, value: await writeConfigSnapshot(ctx, body) })
        return true
      }
      writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/token`) {
      const snapshot = await readConfigSnapshot(ctx)
      const hosts = snapshot.config.giteeHosts
      const githubHosts = snapshot.config.githubHosts
      if (method === 'GET') {
        writeJson(res, { ok: true, value: snapshot.tokens })
        return true
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        const host = typeof body.host === 'string' ? body.host.trim().toLowerCase() : ''
        const token = typeof body.token === 'string' ? body.token : ''
        writeJson(res, { ok: true, value: await storeToken(ctx, host, token, hosts, githubHosts) })
        return true
      }
      if (method === 'DELETE') {
        const host = (url.searchParams.get('host') ?? '').trim().toLowerCase()
        writeJson(res, { ok: true, value: await removeToken(ctx, host, hosts, githubHosts) })
        return true
      }
      writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/repos`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const root = await resolveRouteRoot(ctx, settings, sessionId)
      writeJson(res, {
        ok: true,
        value: await listLocalRepositories(root, settings, { fetch: url.searchParams.get('fetch') === '1' }),
      })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/create`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId')
        ?? (typeof body.sessionId === 'string' ? body.sessionId : '')
      const root = await resolveRouteRoot(ctx, settings, sessionId)
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      const exec: ToolRunContext = {
        signal: AbortSignal.timeout(600_000),
        ...(agent === undefined ? {} : { agent }),
      }
      // Pin the resolved root: the create call may have no live agent to read
      // the project directory from.
      const scoped = { ...settings, root }
      const result = await createFeature(ctx, scoped, exec, {
        workspace: typeof body.workspace === 'string' ? body.workspace : '',
        repos: (Array.isArray(body.repos) ? body.repos : []) as never,
        refs: (Array.isArray(body.refs) ? body.refs : []) as never,
        // Fetching is the default: the base should follow the remote trunk unless
        // the caller explicitly opts out.
        fetch: body.fetch !== false,
      })
      if (body.enter === true && agent !== undefined) {
        const row = result.repos.find(item => item.status !== 'failed')
        // A docs-only Workspace binds at its directory; with repositories the
        // first usable worktree is the natural landing spot.
        const target = row?.path ?? result.workspaceDir
        result.entered = await ctx.workingDirectory.set(agent, target, exec.signal)
        await rememberPath(ctx, sessionId, root, await canonicalPath(target))
        await rememberInLedger(root, result.entered, agent.session.id ?? sessionId, 'create')
      }
      writeJson(res, { ok: true, value: result })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/bind`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId')
        ?? (typeof body.sessionId === 'string' ? body.sessionId : '')
      const root = await resolveRouteRoot(ctx, settings, sessionId)
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      if (agent === undefined) throw new Error('当前会话不在本进程内，无法切换工作目录')
      assertNotRunning(ctx, sessionId, body.force)
      const raw = typeof body.path === 'string' ? body.path : ''
      if (raw === '') throw new Error('path 不能为空')
      const canonicalRoot = await canonicalPath(root)
      const target = await resolveFeatureDir(ctx, canonicalRoot, raw)
      await claimDirectory(ctx, canonicalRoot, target, [sessionId, agent.session.id ?? sessionId], body.takeover === true)
      const before = await boundWorkspaceOf(ctx, canonicalRoot, agent.session)
      const cwd = await ctx.workingDirectory.set(agent, target, AbortSignal.timeout(10_000))
      const bound = await boundWorkspaceOf(ctx, canonicalRoot, agent.session)
      await rememberPath(ctx, sessionId, canonicalRoot, await canonicalPath(cwd))
      await rememberInLedger(canonicalRoot, cwd, agent.session.id ?? sessionId, 'bind')
      writeJson(res, {
        ok: true,
        value: {
          cwd,
          boundWorkspace: bound?.workspace ?? '',
          previousFeature: before?.workspace ?? '',
          previousRepo: before?.repo ?? '',
        },
      })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/remove`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const root = await resolveRouteRoot(ctx, settings, sessionId)
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      const result = await removeWorktree(ctx, { ...settings, root }, {
        signal: AbortSignal.timeout(600_000),
        ...(agent === undefined ? {} : { agent }),
      }, {
        workspace: typeof body.workspace === 'string' ? body.workspace : '',
        repo: typeof body.repo === 'string' ? body.repo : '',
      })
      if (result.removed && agent !== undefined) {
        const cwd = await canonicalPath(ctx.workingDirectory.get(agent.session))
        if (isInside(cwd, result.path)) {
          await ctx.workingDirectory.set(agent, root, AbortSignal.timeout(10_000))
        }
      }
      writeJson(res, result.ok ? { ok: true, value: result } : { ok: false, error: result.message })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/delete`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId')
        ?? (typeof body.sessionId === 'string' ? body.sessionId : '')
      const root = await resolveRouteRoot(ctx, settings, sessionId)
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      const exec: ToolRunContext = {
        signal: AbortSignal.timeout(600_000),
        ...(agent === undefined ? {} : { agent }),
      }
      const mode = body.mode === 'all' ? 'all' as const : body.mode === 'worktrees' ? 'worktrees' as const : undefined
      const result = await removeFeatureWorktrees(ctx, { ...settings, root }, exec, {
        workspace: typeof body.workspace === 'string' ? body.workspace : '',
        ...(mode === undefined ? {} : { mode }),
        ...(body.force === true ? { force: true } : {}),
        ...(body.deleteBranch === true ? { deleteBranch: true } : {}),
      })
      writeJson(res, { ok: true, value: result })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/sessions`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      // Live Sessions with human titles, for the assign picker. Titles are not in
      // the Session header, so they are read in one batch.
      const root = await resolveRouteRoot(ctx, settings, url.searchParams.get('sessionId') ?? '')
      const canonicalRoot = await canonicalPath(root)
      const agents = optionalService(() => ctx.agents)
      const liveRows = (agents?.list() ?? []).map(agent => {
        let cwd = ''
        try {
          cwd = ctx.workingDirectory.get(agent.session)
        } catch {
          cwd = ''
        }
        return { id: agent.session.id ?? '', cwd }
      }).filter(row => row.id !== '')
      const bindings = await bindingsOf(canonicalRoot)
      const meta = await sessionsOf(canonicalRoot)
      const workspacesBySession: Record<string, string[]> = {}
      for (const [name, binding] of Object.entries(bindings)) {
        // A released Workspace keeps its entry with no owner; it belongs to nobody.
        if (binding.owner === '') continue
        const absolute = join(canonicalRoot, name)
        workspacesBySession[binding.owner] = [...(workspacesBySession[binding.owner] ?? []), absolute]
      }
      // A live cwd inside a Workspace is treated as its binding for display even
      // before the next reconciliation writes it to the ledger.
      for (const row of liveRows) {
        if (row.cwd === '') continue
        const name = workspaceNameOf(await canonicalPath(row.cwd), canonicalRoot)
        if (name === undefined) continue
        const absolute = join(canonicalRoot, name)
        const owned = workspacesBySession[row.id] ?? []
        if (!owned.includes(absolute)) workspacesBySession[row.id] = [...owned, absolute]
      }
      // Every Session that has been used (not blank), running first and then by
      // recency, plus closed owners of a Workspace. DSH has no archive flag in
      // local storage, so "blank" is what we filter out.
      // Polling view: running Sessions and Workspace owners only, no projection
      // scan. The full used-Session list is loaded only when a picker opens.
      const includeAll = url.searchParams.get('all') === '1'
      const projections = includeAll ? await withTimeout(readSessionProjections(), 800, {}) : {}
      const ordered = Object.entries(projections)
        .filter(([id]) => !liveRows.some(row => row.id === id))
        .filter(([, projection]) => projection.blank !== true)
        .sort((left, right) => (right[1].lastPromptAt ?? right[1].createdAt ?? 0) - (left[1].lastPromptAt ?? left[1].createdAt ?? 0))
        .map(([id]) => id)
      const ids = [...new Set([
        ...liveRows.map(row => row.id),
        ...ordered,
        ...Object.keys(workspacesBySession),
      ])].slice(0, includeAll ? 60 : 12)
      const resolved = (await resolveSessionTitles(ctx, ids, { budgetMs: 0 })).titles
      const sessions = ids.map(id => {
        const row = liveRows.find(candidate => candidate.id === id)
        const projection = projections[id]
        const title = projection?.title ?? meta[id]?.title ?? resolved[id]
        return {
          id,
          ...(title === undefined ? {} : { title }),
          cwd: row?.cwd ?? projection?.cwd ?? meta[id]?.cwd ?? '',
          live: row !== undefined,
          workspaces: workspacesBySession[id] ?? [],
        }
      })
      writeJson(res, { ok: true, value: { sessions } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/assign`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const raw = typeof body.path === 'string' ? body.path : ''
      const wanted = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (raw === '' || wanted === '') throw new Error('path 与 sessionId 不能为空')
      const root = await resolveRouteRoot(ctx, settings, typeof body.callerSessionId === 'string' ? body.callerSessionId : '')
      const agent = optionalService(() => ctx.agents)?.get(wanted)
      const dir = await resolveFeatureDir(ctx, root, raw)
      const canonicalRoot = await canonicalPath(root)
      const name = workspaceNameOf(dir, canonicalRoot)
      if (name === undefined) throw new Error('目标不在任何 Workspace 目录内')
      if (agent === undefined || agent.session.id === undefined) {
        // The target Session is not running: record the assignment only. Its cwd
        // is never changed from here — that would inject a working-directory
        // notice into a Session the user is not looking at. A live previous owner
        // is unbound first so exclusivity still holds.
        await moveSessionsOut(ctx, root, dir, AbortSignal.timeout(10_000))
        await bindInLedger(canonicalRoot, name, wanted, { source: 'assign', pending: true })
        writeJson(res, { ok: true, value: { sessionId: wanted, cwd: '', pending: true } })
        return true
      }
      const targetId = agent.session.id
      await claimDirectory(ctx, root, dir, [targetId], body.takeover === true)
      const cwd = await ctx.workingDirectory.set(agent, dir, AbortSignal.timeout(10_000))
      await rememberPath(ctx, targetId, root, await canonicalPath(cwd))
      await rememberInLedger(root, cwd, targetId, 'assign')
      writeJson(res, { ok: true, value: { sessionId: targetId, cwd } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/release`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const raw = typeof body.path === 'string' ? body.path : ''
      if (raw === '') throw new Error('path 不能为空')
      const root = await resolveRouteRoot(ctx, settings, typeof body.callerSessionId === 'string' ? body.callerSessionId : '')
      const dir = await resolveFeatureDir(ctx, root, raw)
      // Release whoever owns it, then let the Sessions leave the directory.
      const canonicalRoot = await canonicalPath(root)
      const name = workspaceNameOf(dir, canonicalRoot)
      const previousOwner = name === undefined ? undefined : (await bindingsOf(canonicalRoot))[name]?.owner
      if (name !== undefined) await releaseInLedger(canonicalRoot, name)
      if (previousOwner !== undefined) await forgetWorktree(previousOwner, dir)
      const owners = await workspaceOwners(ctx, root, dir)
      for (const owner of owners) if (owner.sessionId !== '') await forgetWorktree(owner.sessionId, dir)
      await moveSessionsOut(ctx, root, dir, AbortSignal.timeout(10_000))
      writeJson(res, { ok: true, value: { released: owners.map(owner => owner.sessionId) } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/adopt`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId')
        ?? (typeof body.sessionId === 'string' ? body.sessionId : '')
      const root = await resolveRouteRoot(ctx, settings, sessionId)
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      const result = await adoptWorktree(ctx, { ...settings, root }, {
        signal: AbortSignal.timeout(600_000),
        ...(agent === undefined ? {} : { agent }),
      }, {
        workspace: typeof body.workspace === 'string' ? body.workspace : '',
        path: typeof body.path === 'string' ? body.path : '',
        ...(typeof body.slot === 'string' ? { repo: body.slot } : {}),
      })
      writeJson(res, { ok: true, value: result })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/occupancy`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, sessionId))
      const raw = url.searchParams.get('path') ?? ''
      if (raw === '') throw new Error('path 不能为空')
      const target = await resolveFeatureDir(ctx, root, raw)
      const sessions = (await workspaceOwners(ctx, root, target)).filter(row => row.sessionId !== sessionId)
      // The ledger owner counts even when that Session is closed.
      const name = workspaceNameOf(target, await canonicalPath(root))
      const owner = name === undefined ? undefined : (await bindingsOf(await canonicalPath(root)))[name]?.owner
      if (owner !== undefined && owner !== sessionId && !sessions.some(row => row.sessionId === owner)) {
        sessions.push({ sessionId: owner, cwd: '' })
      }
      writeJson(res, { ok: true, value: { sessions } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/bindings`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, sessionId))
      const entries = await listRemembered(sessionId, root)
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      const active = agent === undefined ? undefined : await boundWorkspaceOf(ctx, root, agent.session)
      writeJson(res, {
        ok: true,
        value: {
          active: active === undefined ? undefined : { workspace: active.workspace, slot: active.repo, path: active.cwd },
          entries,
        },
      })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/switch`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId')
        ?? (typeof body.sessionId === 'string' ? body.sessionId : '')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, sessionId))
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      if (agent === undefined) throw new Error('当前会话不在本进程内，无法切换工作树')
      assertNotRunning(ctx, sessionId, body.force)
      const raw = typeof body.path === 'string' ? body.path : ''
      if (raw === '') throw new Error('path 不能为空')
      const target = await resolveFeatureDir(ctx, root, raw)
      await claimDirectory(ctx, root, target, [sessionId, agent.session.id ?? sessionId], body.takeover === true)
      const previous = await boundWorkspaceOf(ctx, root, agent.session)
      const cwd = await ctx.workingDirectory.set(agent, target, AbortSignal.timeout(10_000))
      await rememberPath(ctx, sessionId, root, await canonicalPath(cwd))
      await rememberInLedger(root, cwd, agent.session.id ?? sessionId, 'switch')
      const active = await boundWorkspaceOf(ctx, root, agent.session)
      writeJson(res, {
        ok: true,
        value: {
          cwd,
          active: active === undefined ? undefined : { workspace: active.workspace, slot: active.repo, path: active.cwd },
          previous: previous === undefined ? undefined : { workspace: previous.workspace, slot: previous.repo, path: previous.cwd },
          entries: await listRemembered(sessionId, root),
        },
      })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/forget`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId')
        ?? (typeof body.sessionId === 'string' ? body.sessionId : '')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, sessionId))
      const raw = typeof body.path === 'string' ? body.path : ''
      if (raw === '') throw new Error('path 不能为空')
      await forgetWorktree(sessionId, await resolveFeatureDir(ctx, root, raw))
      writeJson(res, { ok: true, value: { entries: await listRemembered(sessionId, root) } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/legacy-bindings`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const caller = url.searchParams.get('sessionId') ?? ''
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, caller))
      const rows: Array<{
        workspace: string
        owner: string
        ownerTitle: string
        headerCwd: string
        running: boolean
        needsMigration: boolean
        ownerLive: boolean
      }> = []
      const bindings = await bindingsOf(root)
      const metas = await sessionsOf(root)
      // A Session created in a Workspace is often not live any more (it is the
      // previous session of this window), so its header must be read from the
      // Session store: that is where the parent link of an older migration lives.
      const headers = await readSessionHeaders(ctx)
      const pending: Array<{ workspace: string, owner: string, parent: string, headerCwd: string, running: boolean, needsMigration: boolean, ownerLive: boolean }> = []
      const migrated = new Map<string, string>()
      for (const [workspace, binding] of Object.entries(bindings)) {
        const dir = join(root, workspace)
        const declared = binding.owner
        // Ownership follows the Session that is actually working in the directory.
        // The ledger can name a Session that merely sits there (or left it) while
        // the Workspace already has a Session of its own; without this the panel
        // shows one owner and the migration banner talks about another. A released
        // entry has no owner, so a Session that starts working there claims it.
        const inside = await sessionsUsing(ctx, root, dir)
        const natives = inside.filter(row => headers.get(row.sessionId)?.cwd === dir)
        const ownerInside = declared !== undefined && declared !== '' && inside.some(row => row.sessionId === declared)
        // Never pick arbitrarily: one candidate, or the Session created there.
        const preferred = !ownerInside
          ? natives[0]?.sessionId ?? (inside.length === 1 ? inside[0].sessionId : undefined)
          : natives.length > 0 && !natives.some(row => row.sessionId === declared)
            ? natives[0].sessionId
            : undefined
        if (preferred !== undefined && preferred !== declared) {
          binding.owner = preferred
          await bindInLedger(root, workspace, preferred, { source: 'cwd' })
        }
        const owner = binding.owner
        if (owner === undefined || owner === '') continue
        const live = optionalService(() => ctx.sessions)?.get(owner)
        const known = headers.get(owner)
        const headerCwd = live?.header?.cwd ?? known?.cwd ?? ''
        if (headerCwd === '') continue
        const parent = live?.header?.parentSession ?? known?.parentSession ?? ''
        const moved = headerCwd === dir
        // A project earns its place only when a Session actually lives there: an
        // un-migrated owner cannot be attached, so registering one would leave an
        // empty group in the sidebar. Repairing an older migration still matters,
        // because a persisted Session without a project stays invisible.
        if (moved) {
          await ensureProject(ctx, dir, owner)
          migrated.set(owner, workspace)
        }
        // A stored Session can still be replaced: the replacement simply carries
        // no history. Offering it anyway is what keeps an idle legacy binding
        // fixable instead of stuck with a header nobody can change.
        pending.push({
          workspace,
          owner,
          parent,
          headerCwd,
          running: live === undefined ? false : turnRunning(ctx, owner),
          needsMigration: !moved,
          ownerLive: live !== undefined,
        })
      }
      const titleIds = [...new Set([
        ...pending.map(row => row.owner),
        ...pending.map(row => row.parent).filter(id => id !== ''),
        ...migrated.keys(),
        ...Object.values(metas).flatMap(meta => (meta.supersededBy === undefined ? [] : [meta.supersededBy])),
      ])]
      const titles = titleIds.length === 0 ? {} : (await resolveSessionTitles(ctx, titleIds)).titles
      for (const row of pending) {
        rows.push({
          workspace: row.workspace,
          owner: row.owner,
          ownerTitle: titles[row.owner] ?? metas[row.owner]?.title ?? '',
          headerCwd: row.headerCwd,
          running: row.running,
          needsMigration: row.needsMigration,
          ownerLive: row.ownerLive,
        })
      }
      const superseded: Array<{ sessionId: string, supersededBy: string, title: string, targetTitle: string, workspace: string }> = []
      /** Sessions whose migration link is already reported. */
      const recorded = new Set<string>()
      for (const [sessionId, meta] of Object.entries(metas)) {
        if (meta.supersededBy === undefined || meta.supersededBy === '') continue
        recorded.add(sessionId)
        superseded.push({
          sessionId,
          supersededBy: meta.supersededBy,
          title: titles[sessionId] ?? meta.title ?? '',
          targetTitle: titles[meta.supersededBy] ?? '',
          // The replacement's Workspace is what the old Session left behind.
          workspace: migrated.get(meta.supersededBy) ?? '',
        })
      }
      // Older plugin versions created the replacement without recording the link.
      // The replacement still names its parent, so rebuild the offer from that.
      for (const [owner, workspace] of migrated) {
        const parent = headers.get(owner)?.parentSession ?? pending.find(row => row.owner === owner)?.parent ?? ''
        if (parent === '' || recorded.has(parent)) continue
        recorded.add(parent)
        superseded.push({
          sessionId: parent,
          supersededBy: owner,
          title: titles[parent] ?? metas[parent]?.title ?? '',
          targetTitle: titles[owner] ?? metas[owner]?.title ?? '',
          workspace,
        })
      }
      // A Session migrated by an older version has no model selection, so its
      // first turn fails. It is writable only while live, which is exactly when
      // the user has opened it and the panel loads.
      const callerSession = caller === '' ? undefined : optionalService(() => ctx.sessions)?.get(caller)
      const route = await resolveAgentRoute(ctx, callerSession)
      const repaired: string[] = []
      for (const id of new Set([...pending.map(row => row.owner), ...(caller === '' ? [] : [caller])])) {
        if (await repairSessionRoute(ctx, id, route)) repaired.push(id)
      }
      writeJson(res, { ok: true, value: { bindings: rows, superseded, repaired } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/cleanup-projects`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const caller = url.searchParams.get('sessionId') ?? ''
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, caller))
      const registry = optionalService(() => ctx.get?.('workspaceRegistry')) as WorkspaceRegistryLike | undefined
      if (registry?.list === undefined || registry.delete === undefined) {
        writeJson(res, { ok: true, value: { removed: [] } })
        return true
      }
      const bindings = await bindingsOf(root)
      const removed: string[] = []
      for (const project of registry.list()) {
        const path = project.path ?? ''
        const name = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : ''
        // Only remove an empty project that our own binding created for a
        // Workspace whose Session header still points elsewhere.
        if (name === '' || name.includes('/')) continue
        const bound = bindings[name]
        if (bound === undefined || bound.owner === undefined || bound.owner === '') continue
        if ((project.sessionIds?.length ?? 0) > 0) continue
        try {
          const sessions = optionalService(() => ctx.sessions)?.get(bound.owner)
          const headerCwd = sessions?.header?.cwd ?? ''
          if (headerCwd === path) continue
          if (await registry.delete(project.id)) removed.push(path)
        } catch {
          // Cleanup is best effort; a project that cannot be removed is harmless.
        }
      }
      writeJson(res, { ok: true, value: { removed } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/migrate-session`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const workspace = requireWorkspaceName(typeof body.workspace === 'string' ? body.workspace : '')
      const caller = url.searchParams.get('sessionId') ?? ''
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, caller))
      const target = join(root, workspace)
      if (!(await isDirectory(target))) throw new Error(`Workspace 不存在：${target}`)
      const owner = (await bindingsOf(root))[workspace]?.owner
      if (owner === undefined || owner === '') throw new Error('这个 Workspace 当前没有绑定会话，直接新建会话即可')
      if (turnRunning(ctx, owner)) throw new Error('原会话正在执行任务，等这一轮结束再迁移')
      const source = optionalService(() => ctx.sessions)?.get(owner)
      const turns = Math.min(10, Math.max(1, Number(body.turns ?? 3) || 3))
      // A Session that is not running cannot lend its history; the replacement is
      // created empty rather than refusing the only way to fix the binding.
      const digest = source === undefined
        ? { text: '【迁移】原会话当前未运行，未复制历史；后续请以当前工作目录为准。', turns: 0 }
        : await buildMigrationDigest(source, turns)
      // DSH owns Session creation: that is what makes the replacement a member
      // of the Workspace project with a working model route.
      const created = await createWorkspaceSession(ctx, target, source)
      const id = created.id
      if (source !== undefined) await inheritSessionPolicy(ctx, source, id)
      const previousTitle = (await sessionsOf(root))[owner]?.title
        ?? (await resolveSessionTitles(ctx, [owner])).titles[owner]
        ?? ''
      const title = await appendMigrationTitle(ctx, id, previousTitle)
      await appendMigrationDigest(ctx, id, digest)
      await releaseInLedger(root, workspace)
      await rememberInLedger(root, target, id, 'create')
      // Record the title here: the ledger is what names Sessions that are not
      // live, so a missing title reads as 「未命名会话」 in the ownership hint.
      await touchSessionInLedger(root, id, { title })
      await touchSessionInLedger(root, owner, { supersededBy: id })
      writeJson(res, { ok: true, value: { sessionId: id, cwd: target, previous: owner, turns: digest.turns, via: created.via } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/archive-session`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (sessionId === '') throw new Error('sessionId 不能为空')
      const registry = optionalService(() => ctx.get?.('workspaceRegistry')) as WorkspaceRegistryLike | undefined
      if (registry?.archiveSession === undefined) throw new Error('当前 Host 不支持归档会话')
      await registry.archiveSession(sessionId)
      writeJson(res, { ok: true, value: { sessionId } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/new-session`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const workspace = requireWorkspaceName(typeof body.workspace === 'string' ? body.workspace : '')
      const caller = url.searchParams.get('sessionId') ?? ''
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, caller))
      const target = join(root, workspace)
      if (!(await isDirectory(target))) throw new Error(`Workspace 不存在：${target}`)
      // Binding stays exclusive: the new Session may only take the Workspace when
      // nobody else owns or sits in it, unless the caller confirmed a takeover.
      const others: string[] = []
      const owner = (await bindingsOf(root))[workspace]?.owner
      if (owner !== undefined && owner !== '') others.push(owner)
      for (const row of await sessionsUsing(ctx, root, target)) {
        if (row.sessionId !== '' && !others.includes(row.sessionId)) others.push(row.sessionId)
      }
      if (others.length > 0 && body.takeover !== true) {
        throw new Error(`这个 Workspace 已绑定在 ${others.length} 个会话上（${others.join('、')}）；确认接管后原会话会先解绑并回到项目根目录，再新建会话`)
      }
      if (others.length > 0) {
        await releaseInLedger(root, workspace)
        for (const previous of others) await forgetWorktree(previous, target)
        await moveSessionsOut(ctx, root, target, AbortSignal.timeout(10_000))
      }
      // The new Session's header directory is the Workspace, so DSH groups it
      // under that project and its file page starts there.
      const callerSession = caller === '' ? undefined : optionalService(() => ctx.sessions)?.get(caller)
      const created = await createWorkspaceSession(ctx, target, callerSession, { reuseBlank: true })
      const id = created.id
      // Keep the caller's sandbox and approval choices: the Host default is
      // stricter, and a Workspace Session that cannot write where the old one
      // could is a regression the user did not ask for.
      if (callerSession !== undefined) await inheritSessionPolicy(ctx, callerSession, id)
      await rememberInLedger(root, target, id, 'create')
      writeJson(res, { ok: true, value: { sessionId: id, cwd: target, released: others, via: created.via } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/branches`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const target = url.searchParams.get('path') ?? ''
      if (target === '') throw new Error('path 不能为空')
      const canonicalTarget = await canonicalPath(target)
      if (!(await isDirectory(canonicalTarget))) throw new Error(`目录不存在：${canonicalTarget}`)
      const repository = await repositoryRoot(canonicalTarget, { timeoutMs: settings.gitTimeoutMs })
      if (repository === undefined) throw new Error(`${canonicalTarget} 不是 Git 仓库`)
      const branches = await listReferenceBranches(repository, { timeoutMs: settings.gitTimeoutMs })
      writeJson(res, { ok: true, value: branches })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/dev-branch`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const workspace = requireWorkspaceName(typeof body.workspace === 'string' ? body.workspace : '')
      const slot = requireRepositoryName(typeof body.slot === 'string' ? body.slot : '')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, typeof body.sessionId === 'string' ? body.sessionId : ''))
      const workspaceDir = join(root, workspace)
      const target = join(workspaceDir, slot)
      if (!(await isDirectory(target))) throw new Error(`worktree 不存在：${target}`)
      const wanted = typeof body.branch === 'string' && body.branch.trim() !== ''
        ? body.branch.trim()
        : branchForFeature(workspace, settings.branchPrefix)
      const options = { signal: AbortSignal.timeout(30_000), timeoutMs: settings.gitTimeoutMs }
      // A detached contract worktree gets its short-lived branch only now: switch
      // to it when it already exists, otherwise create it from the current HEAD.
      const created = await git(['-C', target, 'switch', '-c', wanted], { ...options, allowFailure: true })
      if (!created.ok) {
        const switched = await git(['-C', target, 'switch', wanted], { ...options, allowFailure: true })
        if (!switched.ok) throw new Error(`切到分支 ${wanted} 失败：${switched.detail}`)
      }
      invalidatePanel(root)
      writeJson(res, { ok: true, value: { branch: wanted, path: target } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/reference`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const workspace = typeof body.workspace === 'string' ? body.workspace : ''
      const action = typeof body.action === 'string' ? body.action : 'add'
      if (workspace === '') throw new Error('workspace 不能为空')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, typeof body.sessionId === 'string' ? body.sessionId : ''))
      const exec = { signal: AbortSignal.timeout(120_000) }
      const reference = action === 'remove'
        ? await removeReference(root, settings, exec, workspace, String(body.slot ?? '')).then(() => undefined)
        : action === 'refresh'
          ? await refreshReference(root, settings, exec, workspace, String(body.slot ?? ''))
          : await addReference(root, settings, exec, workspace, {
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.source === 'string' ? { source: body.source } : {}),
            ...(typeof body.slot === 'string' ? { slot: body.slot } : {}),
            branch: String(body.branch ?? ''),
          })
      invalidatePanel(root)
      writeJson(res, { ok: true, value: { action, ...(reference === undefined ? {} : { reference }) } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/history`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const workspace = requireWorkspaceName(url.searchParams.get('workspace') ?? '')
      const slot = requireRepositoryName(url.searchParams.get('slot') ?? '')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, url.searchParams.get('sessionId') ?? ''))
      const worktree = join(workspacePath(root, workspace), slot)
      if (!(await isDirectory(worktree))) throw new Error(`仓库不存在：${worktree}`)
      const skip = Number(url.searchParams.get('skip') ?? '0')
      const limit = Number(url.searchParams.get('limit') ?? '20')
      const page = await listHistory(worktree, settings, {
        skip: Number.isFinite(skip) ? skip : 0,
        limit: Number.isFinite(limit) ? limit : 20,
        signal: AbortSignal.timeout(60_000),
      })
      writeJson(res, { ok: true, value: page })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/history-diff`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const workspace = requireWorkspaceName(url.searchParams.get('workspace') ?? '')
      const slot = requireRepositoryName(url.searchParams.get('slot') ?? '')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, url.searchParams.get('sessionId') ?? ''))
      const worktree = join(workspacePath(root, workspace), slot)
      if (!(await isDirectory(worktree))) throw new Error(`仓库不存在：${worktree}`)
      const kind = url.searchParams.get('kind') ?? 'commit'
      const signal = AbortSignal.timeout(60_000)
      if (kind === 'commit') {
        const rev = url.searchParams.get('rev') ?? ''
        if (rev === '') throw new Error('rev 不能为空')
        const file = url.searchParams.get('file') ?? ''
        if (file === '') {
          writeJson(res, { ok: true, value: { files: await commitFiles(worktree, settings, rev, signal) } })
          return true
        }
        writeJson(res, { ok: true, value: await commitPatch(worktree, settings, rev, signal, file) })
        return true
      }
      const group = kind === 'staged' || kind === 'unstaged' || kind === 'untracked' ? kind : undefined
      if (group === undefined) throw new Error(`不支持的 kind：${kind}`)
      const file = url.searchParams.get('file') ?? ''
      if (file === '') throw new Error('file 不能为空')
      writeJson(res, { ok: true, value: await worktreePatch(worktree, settings, group, file, signal) })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/diff`) {
      if (method !== 'GET') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const workspace = requireWorkspaceName(url.searchParams.get('workspace') ?? '')
      const slot = requireRepositoryName(url.searchParams.get('slot') ?? '')
      const base = url.searchParams.get('base') ?? ''
      const head = url.searchParams.get('head') ?? ''
      const file = url.searchParams.get('file')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, url.searchParams.get('sessionId') ?? ''))
      const workspaceDir = workspacePath(root, workspace)
      const worktree = join(workspaceDir, slot)
      if (!(await isDirectory(worktree))) throw new Error(`仓库不存在：${worktree}`)
      const signal = AbortSignal.timeout(60_000)
      if (file !== null && file !== '') {
        const summary = await listPrFiles(worktree, settings, workspaceDir, slot, base, head, signal)
        const patch = await prFilePatch(worktree, settings, summary.baseRef, summary.headRef, file, signal)
        writeJson(res, { ok: true, value: patch })
        return true
      }
      const state = url.searchParams.get('state') ?? ''
      const number = Number(url.searchParams.get('number') ?? '')
      const summary = await listPrFiles(worktree, settings, workspaceDir, slot, base, head, signal, {
        ...(state === '' ? {} : { state }),
        ...(Number.isFinite(number) && number > 0 ? { number } : {}),
      })
      writeJson(res, { ok: true, value: summary })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/integration`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const workspace = typeof body.workspace === 'string' ? body.workspace : ''
      const action = typeof body.action === 'string' ? body.action : 'set'
      if (workspace === '') throw new Error('workspace 不能为空')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, typeof body.sessionId === 'string' ? body.sessionId : ''))
      const workspaceDir = join(root, workspace)
      if (!(await isDirectory(workspaceDir))) throw new Error(`Workspace 不存在：${workspaceDir}`)
      const branch = typeof body.branch === 'string' && body.branch.trim() !== '' ? body.branch.trim() : undefined
      const slot = typeof body.slot === 'string' ? body.slot.trim() : ''
      if (action === 'refresh') {
        if (slot === '') throw new Error('refresh 需要 slot')
        const release = await refreshIntegrationStatus(root, settings, { signal: AbortSignal.timeout(120_000) }, workspace, slot)
        invalidatePanel(root)
        writeJson(res, { ok: true, value: { action, release } })
        return true
      }
      if (action === 'apply-all') {
        if (branch === undefined) throw new Error('apply-all 需要 branch')
        const scan = await scanProject(root, settings, { includeLegacy: false })
        const target = scan.workspaces.find(candidate => candidate.name === workspace)
        await setIntegrationBranchAll(workspaceDir, (target?.repos ?? []).map(repo => repo.name), branch)
      } else {
        if (slot === '') throw new Error('slot 不能为空')
        // A contract repository leaves through its own branch and tag, so the
        // Workspace integration branch would never describe it.
        if (await repoKindOf(workspaceDir, slot) === 'contract') {
          throw new Error(`${slot} 是契约仓库：它的改动走自己的分支→PR→tag，不参与集成发布分支`)
        }
        if (action === 'clear') await setIntegrationBranch(workspaceDir, slot, undefined)
        else {
          if (branch === undefined) throw new Error('set 需要 branch')
          await setIntegrationBranch(workspaceDir, slot, branch)
        }
      }
      const target = join(workspaceDir, slot)
      const release = slot === '' ? undefined : await releaseStatus(target, { timeoutMs: settings.gitTimeoutMs }, branch)
      invalidatePanel(root)
      writeJson(res, { ok: true, value: { action, ...(release === undefined ? {} : { release }) } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/leave`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId')
        ?? (typeof body.sessionId === 'string' ? body.sessionId : '')
      const root = await canonicalPath(await resolveRouteRoot(ctx, settings, sessionId))
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      if (agent === undefined) throw new Error('当前会话不在本进程内，无法退出目录')
      assertNotRunning(ctx, sessionId, body.force)
      // Leave the Workspace directory but keep its ownership: the ledger binding
      // and the remembered shortcut are untouched.
      const previous = await boundWorkspaceOf(ctx, root, agent.session)
      const cwd = await ctx.workingDirectory.set(agent, root, AbortSignal.timeout(10_000))
      writeJson(res, { ok: true, value: { cwd, previousWorkspace: previous?.workspace ?? '' } })
      return true
    }
    if (pathname === `${SETTINGS_API_PATH}/unbind`) {
      if (method !== 'POST') {
        writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
        return true
      }
      const body = await readJsonBody(req)
      const sessionId = url.searchParams.get('sessionId')
        ?? (typeof body.sessionId === 'string' ? body.sessionId : '')
      const root = await resolveRouteRoot(ctx, settings, sessionId)
      const agent = sessionId === '' ? undefined : optionalService(() => ctx.agents)?.get(sessionId)
      if (agent === undefined) throw new Error('当前会话不在本进程内，无法解绑')
      const canonicalRoot = await canonicalPath(root)
      const previous = await boundWorkspaceOf(ctx, canonicalRoot, agent.session)
      if (previous !== undefined) {
        const bindings = await bindingsOf(canonicalRoot)
        if (bindings[previous.workspace]?.owner === (agent.session.id ?? sessionId)) {
          await releaseInLedger(canonicalRoot, previous.workspace)
        }
      }
      const cwd = await unbindSession(ctx, canonicalRoot, agent, AbortSignal.timeout(10_000))
      writeJson(res, { ok: true, value: { cwd } })
      return true
    }
    if (method !== 'GET') {
      writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
      return true
    }
    const sessionId = url.searchParams.get('sessionId') ?? ''
    const root = await resolveRouteRoot(ctx, settings, sessionId)
    const refresh = url.searchParams.get('refresh') === '1'
    // The session tab only needs the bound Workspace; asking for the whole
    // project made every open wait on unrelated repositories.
    const scope = url.searchParams.get('scope') === 'session' ? 'session' : 'project'
    let onlyFeature: string | undefined
    if (scope === 'session' && sessionId !== '') {
      const session = optionalService(() => ctx.sessions)?.get(sessionId)
      const bound = await boundWorkspaceOf(ctx, await canonicalPath(root), session)
      onlyFeature = bound?.workspace
    }
    writeJson(res, {
      ok: true,
      value: await collectPulls(ctx, settings, {
        root,
        refresh,
        fetchImpl: options.fetchImpl,
        scope,
        ...(onlyFeature === undefined ? {} : { onlyFeature }),
      }),
    })
  } catch (error) {
    writeJson(res, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
  return true
}
/**
 * Register the settings and PR routes for the lifetime of their plugin row.
 * @param ctx - plugin context; requires the web server, sessions, config editor, and credentials.
 * @param settings - normalized plugin settings.
 * @param options - fetch override for tests.
 */
export function registerSettingsRoutes(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  options: SettingsRouteOptions = {},
): void {
  let webServer
  try {
    webServer = ctx.webServer
  } catch {
    webServer = undefined
  }
  if (webServer === undefined) return
  const route = {
    kind: 'prefix' as const,
    path: SETTINGS_API_PATH,
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      await handleSettingsRequest(ctx, settings, options, req, res)
    },
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => webServer.register(route), 'feature-workbench: settings api route')
  } else {
    webServer.register(route)
  }
}
