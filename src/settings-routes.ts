/**
 * Host handlers of the settings page and the panel's PR column.
 *
 * `/feature-workbench/api/settings` reads and writes the plugin's configuration
 * row, `/token` stores or removes the Gitee token through the credential seam,
 * and `/pulls` reports pull requests for the feature branches.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WorkbenchSettings } from './config.js'
import type { WorkbenchContext } from './dsh.js'
import type { FetchLike } from './gitee.js'
import { readJsonBody, resolveRouteRoot, writeJson } from './panel-routes.js'
import {
  readConfigSnapshot,
  removeToken,
  storeToken,
  writeConfigSnapshot,
} from './settings-store.js'
import { collectPulls } from './pulls.js'

/** Prefix of the routes that need the configuration editor and credentials. */
export const SETTINGS_API_PATH = '/feature-workbench/settings-api'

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
      if (method === 'GET') {
        writeJson(res, { ok: true, value: snapshot.tokens })
        return true
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        const host = typeof body.host === 'string' ? body.host.trim().toLowerCase() : ''
        const token = typeof body.token === 'string' ? body.token : ''
        writeJson(res, { ok: true, value: await storeToken(ctx, host, token, hosts) })
        return true
      }
      if (method === 'DELETE') {
        const host = (url.searchParams.get('host') ?? '').trim().toLowerCase()
        writeJson(res, { ok: true, value: await removeToken(ctx, host, hosts) })
        return true
      }
      writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
      return true
    }
    if (method !== 'GET') {
      writeJson(res, { ok: false, error: `不支持的方法 ${method}` })
      return true
    }
    const sessionId = url.searchParams.get('sessionId') ?? ''
    const root = await resolveRouteRoot(ctx, settings, sessionId)
    const refresh = url.searchParams.get('refresh') === '1'
    writeJson(res, {
      ok: true,
      value: await collectPulls(ctx, settings, { root, refresh, fetchImpl: options.fetchImpl }),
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
