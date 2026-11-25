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
import type { SessionQueryServiceLike, ToolRunContext, WorkbenchContext } from './dsh.js'
import type { FetchLike } from './gitee.js'
import { boundWorkspaceOf } from './bound.js'
import { canonicalPath, isDirectory } from './git.js'
import { isInside } from './git.js'
import { listLocalRepositories } from './panel-data.js'
import { adoptWorktree, createFeature, removeFeatureWorktrees, removeWorktree, unbindSession } from './workspaces.js'
import { forgetWorktree, listRemembered, moveSessionsOut, rememberWorktree, workspaceOwnerMap, workspaceOwners, sessionsUsing } from './bindings.js'
import { currentBranch } from './git.js'
import { optionalService, readJsonBody, resolveRouteRoot, resolveSessionTitles, writeJson } from './panel-routes.js'
import { titlesFromOverviewCache } from './session-titles.js'
import {
  readConfigSnapshot,
  removeToken,
  storeToken,
  writeConfigSnapshot,
} from './settings-store.js'
import { collectPulls } from './pulls.js'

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
 * Refuse to take a directory that live Sessions are working in, unless the
 * caller explicitly takes it over; a takeover unbinds those Sessions to the
 * project root first.
 * @param ctx - plugin context.
 * @param root - canonical project root.
 * @param target - directory about to be bound.
 * @param sessionId - Session doing the binding.
 * @param takeover - whether the caller agreed to unbind the others.
 */
async function claimDirectory(
  ctx: WorkbenchContext,
  root: string,
  target: string,
  sessionIds: readonly string[],
  takeover: boolean,
): Promise<void> {
  // Ownership is exclusive: a Workspace belongs to at most one Session at a
  // time, whether that Session sits in it or only remembers it.
  const others = (await workspaceOwners(ctx, root, target))
    .filter(row => row.sessionId !== '' && !sessionIds.includes(row.sessionId))
  if (others.length === 0) return
  if (!takeover) {
    throw new Error(
      `这个目录正被 ${others.length} 个会话绑定：${others.map(row => row.sessionId).join('、')}；`
      + '确认要接管请传 takeover: true，它们会先被解绑回项目根目录',
    )
  }
  for (const owner of others) await forgetWorktree(owner.sessionId, target)
  await moveSessionsOut(ctx, root, target, AbortSignal.timeout(10_000))
}

export async function handleSettingsRequest(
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
        fetch: body.fetch === true,
      })
      if (body.enter === true && agent !== undefined) {
        const row = result.repos.find(item => item.status !== 'failed')
        if (row !== undefined) {
          result.entered = await ctx.workingDirectory.set(agent, row.path, exec.signal)
          await rememberPath(ctx, sessionId, root, await canonicalPath(row.path))
        }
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
      const raw = typeof body.path === 'string' ? body.path : ''
      if (raw === '') throw new Error('path 不能为空')
      const canonicalRoot = await canonicalPath(root)
      const target = await resolveFeatureDir(ctx, canonicalRoot, raw)
      await claimDirectory(ctx, canonicalRoot, target, [sessionId, agent.session.id ?? sessionId], body.takeover === true)
      const before = await boundWorkspaceOf(ctx, canonicalRoot, agent.session)
      const cwd = await ctx.workingDirectory.set(agent, target, AbortSignal.timeout(10_000))
      const bound = await boundWorkspaceOf(ctx, canonicalRoot, agent.session)
      await rememberPath(ctx, sessionId, canonicalRoot, await canonicalPath(cwd))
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
      const agents = optionalService(() => ctx.agents)
      const liveIds = new Set((agents?.list() ?? []).map(agent => agent.session.id ?? '').filter(id => id !== ''))
      // All known Sessions, not just the live ones: the picker mirrors the DSH
      // Session list. Live ones can be bound immediately; the rest are shown
      // but cannot take a working directory.
      const query = typeof ctx.get === 'function'
        ? ctx.get('sessionQuery') as SessionQueryServiceLike | undefined
        : undefined
      const records: Array<{ id: string, cwd: string, origin?: string }> = []
      try {
        for (const record of await query?.listSessions() ?? []) {
          const id = record.header.id ?? ''
          if (id === '' || record.header.origin === 'subagent') continue
          records.push({ id, cwd: record.header.cwd ?? '', ...(record.header.origin === undefined ? {} : { origin: record.header.origin }) })
        }
      } catch {
        // Fall back to live Sessions when the query service is unavailable.
      }
      for (const agent of agents?.list() ?? []) {
        const id = agent.session.id ?? ''
        if (id === '' || records.some(record => record.id === id)) continue
        let cwd = ''
        try {
          cwd = ctx.workingDirectory.get(agent.session)
        } catch {
          cwd = ''
        }
        records.push({ id, cwd })
      }
      const cachedTitles = await titlesFromOverviewCache()
      const liveTitles = (await resolveSessionTitles(ctx, [...liveIds])).titles
      const owners = await workspaceOwnerMap(ctx, root)
      const ownersBySession: Record<string, string[]> = {}
      for (const [path, owner] of Object.entries(owners)) {
        ownersBySession[owner] = [...(ownersBySession[owner] ?? []), path]
      }
      writeJson(res, {
        ok: true,
        value: {
          sessions: records.slice(0, 80).map(record => {
            const title = liveTitles[record.id] ?? cachedTitles[record.id]
            return {
              id: record.id,
              ...(title === undefined ? {} : { title }),
              cwd: record.cwd,
              live: liveIds.has(record.id),
              workspaces: ownersBySession[record.id] ?? [],
            }
          }),
        },
      })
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
      const targetId = agent?.session.id ?? ''
      if (agent === undefined || targetId === '') throw new Error('目标会话不在本进程内，无法绑定')
      const dir = await resolveFeatureDir(ctx, root, raw)
      await claimDirectory(ctx, root, dir, [targetId], body.takeover === true)
      const cwd = await ctx.workingDirectory.set(agent, dir, AbortSignal.timeout(10_000))
      await rememberPath(ctx, targetId, root, await canonicalPath(cwd))
      writeJson(res, { ok: true, value: { sessionId: targetId, cwd } })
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
      const raw = typeof body.path === 'string' ? body.path : ''
      if (raw === '') throw new Error('path 不能为空')
      const target = await resolveFeatureDir(ctx, root, raw)
      await claimDirectory(ctx, root, target, [sessionId, agent.session.id ?? sessionId], body.takeover === true)
      const previous = await boundWorkspaceOf(ctx, root, agent.session)
      const cwd = await ctx.workingDirectory.set(agent, target, AbortSignal.timeout(10_000))
      await rememberPath(ctx, sessionId, root, await canonicalPath(cwd))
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
      const cwd = await unbindSession(ctx, await canonicalPath(root), agent, AbortSignal.timeout(10_000))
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
