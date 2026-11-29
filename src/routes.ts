/**
 * The panel-data route: workspaces and document text.
 *
 * Settings and pull requests need more services (configuration editor and
 * credentials), so they live on their own prefix and their own plugin row; a
 * profile without those services still gets the read-only panel.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WorkbenchSettings } from './config.js'
import type { WorkbenchContext } from './dsh.js'
import type { FetchLike } from './gitee.js'
import { handlePanelRequest, PANEL_API_PATH, writeJson } from './panel-routes.js'

/** Options that let tests run without network. */
export interface WorkbenchRouteOptions {
  fetchImpl?: FetchLike
}

/** One prefix route the Host web server accepts. */
export interface WorkbenchRoute {
  kind: 'prefix'
  path: string
  handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
}

/**
 * Serve one request below the plugin's API prefix.
 * @param ctx - plugin context.
 * @param settings - normalized plugin settings.
 * @param options - fetch override for tests.
 * @param req - HTTP request.
 * @param res - HTTP response.
 */
async function handle(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  options: WorkbenchRouteOptions,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (await handlePanelRequest(ctx, settings, req, res)) return
  const url = new URL(req.url ?? '/', 'http://localhost')
  writeJson(res, { ok: false, error: `未知路由：${url.pathname}` })
}

/**
 * Register the single API route for the lifetime of the plugin.
 * @param ctx - plugin context; requires the web server, sessions, config editor, and credentials.
 * @param settings - normalized plugin settings.
 * @param options - fetch override for tests.
 */
export function registerWorkbenchRoutes(
  ctx: WorkbenchContext,
  settings: WorkbenchSettings,
  options: WorkbenchRouteOptions = {},
): void {
  const webServer = (() => {
    try {
      return ctx.webServer
    } catch {
      return undefined
    }
  })()
  if (webServer === undefined) return
  const route: WorkbenchRoute = {
    kind: 'prefix',
    path: PANEL_API_PATH,
    handler: (req, res) => handle(ctx, settings, options, req, res),
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => webServer.register(route), 'feature-workbench: api route')
  } else {
    webServer.register(route)
  }
}
