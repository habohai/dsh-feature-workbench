/**
 * Settings persistence: the plugin's own configuration row and the Gitee token.
 *
 * Configuration is written through the profile configuration editor, so the
 * values survive restarts and stay visible in the profile patch. The token is
 * never configuration: it goes to the credential store and only its status is
 * ever read back.
 */

import { DEFAULTS, normalizeConfig, normalizeHosts } from './config.js'
import type { WorkbenchSettings } from './config.js'
import type { CredentialsServiceLike, WorkbenchContext } from './dsh.js'
import { tokenRefForHost } from './gitee.js'
import { githubTokenRef } from './github.js'
import type { GiteeTokenStatus, SettingsSnapshot, WorkbenchConfigValues } from './panel-types.js'
import { invalidatePanel } from './panel-data.js'
import { invalidatePulls } from './pulls.js'

/** Loader row id of the plugin whose config the page edits. */
export const WORKBENCH_ROW_ID = 'feature-workbench'

/**
 * Project one settings object onto the editable value shape.
 * @param settings - normalized settings.
 * @returns the values the page renders.
 */
function toValues(settings: WorkbenchSettings): WorkbenchConfigValues {
  return {
    root: settings.root,
    branchPrefix: settings.branchPrefix,
    docsDir: settings.docsDir,
    promptSection: settings.promptSection,
    autoEnter: settings.autoEnter,
    gitTimeoutMs: settings.gitTimeoutMs,
    gitConcurrency: settings.gitConcurrency,
    giteeHosts: [...settings.giteeHosts],
    githubHosts: [...settings.githubHosts],
  }
}

/**
 * Read the credential seam without failing when the profile has none.
 * @param ctx - plugin context.
 * @returns the service, or undefined.
 */
function credentialsOf(ctx: WorkbenchContext): CredentialsServiceLike | undefined {
  try {
    return ctx.credentials
  } catch {
    return undefined
  }
}

/**
 * Credential reference of one PR instance.
 * @param host - instance host.
 * @param githubHosts - configured GitHub hosts.
 * @returns the credential reference.
 */
function refFor(host: string, githubHosts: readonly string[]): string {
  return githubHosts.includes(host) ? githubTokenRef(host) : tokenRefForHost(host)
}

/**
 * Describe the token of one PR instance.
 * @param ctx - plugin context.
 * @param host - instance host.
 * @returns status without the value.
 */
export async function readTokenStatus(
  ctx: WorkbenchContext,
  host: string,
  ref = tokenRefForHost(host),
): Promise<GiteeTokenStatus> {
  const credentials = credentialsOf(ctx)
  if (credentials === undefined) return { host, configured: false, writable: false }
  try {
    const info = await credentials.describe(ref)
    const status: GiteeTokenStatus = {
      host,
      configured: info.configured === true,
      writable: info.writable === true,
    }
    if (info.source !== undefined) status.source = info.source
    if (info.masked !== undefined) status.masked = info.masked
    return status
  } catch {
    return { host, configured: false, writable: false }
  }
}

/**
 * Describe the token of every configured Gitee instance.
 * @param ctx - plugin context.
 * @param hosts - configured hosts.
 * @returns one status per host, in configuration order.
 */
export function readTokenStatuses(
  ctx: WorkbenchContext,
  hosts: readonly string[],
  githubHosts: readonly string[] = [],
): Promise<GiteeTokenStatus[]> {
  return Promise.all(hosts.map(host => readTokenStatus(ctx, host, refFor(host, githubHosts))))
}

/**
 * Store the token of one Gitee instance in the credential store.
 * @param ctx - plugin context.
 * @param host - instance host; must be in the configured list.
 * @param token - the token value supplied by the user.
 * @param hosts - configured hosts.
 * @returns the new status.
 * @throws when the seam is absent, the host is not configured, or the value is empty.
 */
export async function storeToken(
  ctx: WorkbenchContext,
  host: string,
  token: string,
  hosts: readonly string[],
  githubHosts: readonly string[] = [],
): Promise<GiteeTokenStatus> {
  const credentials = credentialsOf(ctx)
  if (credentials === undefined) throw new Error('当前 profile 没有凭据服务，无法保存 token')
  if (!hosts.includes(host) && !githubHosts.includes(host)) {
    throw new Error(`${host} 不在 PR 实例列表里；先添加实例再保存 token`)
  }
  const value = token.trim()
  if (value === '') throw new Error('token 不能为空')
  const ref = refFor(host, githubHosts)
  await credentials.set(ref, value)
  if (githubHosts.includes(host)) {
    // Older builds mis-saved GitHub tokens under the Gitee-derived name.
    await credentials.unset(tokenRefForHost(host)).catch(() => undefined)
  }
  return readTokenStatus(ctx, host, ref)
}

/**
 * Remove the stored token of one Gitee instance.
 * @param ctx - plugin context.
 * @param host - instance host; must be in the configured list.
 * @param hosts - configured hosts.
 * @returns the new status.
 * @throws when the seam is absent or the host is not configured.
 */
export async function removeToken(
  ctx: WorkbenchContext,
  host: string,
  hosts: readonly string[],
  githubHosts: readonly string[] = [],
): Promise<GiteeTokenStatus> {
  const credentials = credentialsOf(ctx)
  if (credentials === undefined) throw new Error('当前 profile 没有凭据服务，无法清除 token')
  if (!hosts.includes(host) && !githubHosts.includes(host)) throw new Error(`${host} 不在 PR 实例列表里`)
  const ref = refFor(host, githubHosts)
  await credentials.unset(ref)
  return readTokenStatus(ctx, host, ref)
}

/**
 * Read the effective configuration and token status.
 * @param ctx - plugin context carrying the configuration editor.
 * @returns the settings page snapshot.
 * @throws when the plugin's configuration row cannot be found.
 */
export async function readConfigSnapshot(ctx: WorkbenchContext): Promise<SettingsSnapshot> {
  const editor = ctx.configEditor
  if (editor === undefined) throw new Error('当前 profile 没有配置编辑器，无法读写插件配置')
  const row = editor.configuration().find(candidate => candidate.entry.options?.id === WORKBENCH_ROW_ID)
  if (row === undefined) {
    throw new Error(`找不到配置行 ${WORKBENCH_ROW_ID}：请确认 profile 补丁里插入了该插件`)
  }
  const settings = normalizeConfig({ ...row.inherited, ...row.override })
  return {
    config: toValues(settings),
    defaults: toValues(normalizeConfig({})),
    overridden: Object.keys(row.override).length > 0,
    tokens: [
      ...await readTokenStatuses(ctx, settings.giteeHosts, settings.giteeHosts),
      ...await readTokenStatuses(ctx, settings.githubHosts, settings.githubHosts),
    ],
  }
}

/**
 * Validate one incoming settings patch.
 * @param current - effective values.
 * @param patch - fields supplied by the page.
 * @returns the next complete settings object.
 * @throws when a field has the wrong type or an invalid value.
 */
function mergeSettings(current: WorkbenchSettings, patch: Record<string, unknown>): WorkbenchSettings {
  const next: WorkbenchSettings = { ...current }
  if (patch.root !== undefined) {
    if (typeof patch.root !== 'string') throw new Error('root 必须是字符串')
    next.root = patch.root.trim()
  }
  if (patch.branchPrefix !== undefined) {
    if (typeof patch.branchPrefix !== 'string') throw new Error('branchPrefix 必须是字符串')
    next.branchPrefix = patch.branchPrefix
  }
  if (patch.docsDir !== undefined) {
    if (typeof patch.docsDir !== 'string') throw new Error('docsDir 必须是字符串')
    next.docsDir = patch.docsDir
  }
  if (patch.promptSection !== undefined) {
    if (typeof patch.promptSection !== 'boolean') throw new Error('promptSection 必须是布尔值')
    next.promptSection = patch.promptSection
  }
  if (patch.autoEnter !== undefined) {
    if (typeof patch.autoEnter !== 'boolean') throw new Error('autoEnter 必须是布尔值')
    next.autoEnter = patch.autoEnter
  }
  if (patch.gitTimeoutMs !== undefined) {
    if (typeof patch.gitTimeoutMs !== 'number' || !Number.isFinite(patch.gitTimeoutMs)) {
      throw new Error('gitTimeoutMs 必须是数字')
    }
    next.gitTimeoutMs = patch.gitTimeoutMs
  }
  if (patch.gitConcurrency !== undefined) {
    if (typeof patch.gitConcurrency !== 'number' || !Number.isInteger(patch.gitConcurrency)) {
      throw new Error('gitConcurrency 必须是整数')
    }
    next.gitConcurrency = patch.gitConcurrency
  }
  if (patch.giteeHosts !== undefined) {
    next.giteeHosts = normalizeHosts(patch.giteeHosts)
  }
  return normalizeConfig(next)
}

/**
 * Persist a settings patch through the configuration editor.
 *
 * Writing the row validates it before touching the profile patch, and the
 * loader then rebuilds this plugin with the new config.
 * @param ctx - plugin context carrying the configuration editor.
 * @param patch - fields supplied by the page.
 * @returns the settings page snapshot after the write.
 */
export async function writeConfigSnapshot(
  ctx: WorkbenchContext,
  patch: Record<string, unknown>,
): Promise<SettingsSnapshot> {
  const editor = ctx.configEditor
  if (editor === undefined) throw new Error('当前 profile 没有配置编辑器，无法保存插件配置')
  const row = editor.configuration().find(candidate => candidate.entry.options?.id === WORKBENCH_ROW_ID)
  if (row === undefined) throw new Error(`找不到配置行 ${WORKBENCH_ROW_ID}`)
  const next = mergeSettings(normalizeConfig({ ...row.inherited, ...row.override }), patch)
  const entry = editor.entries().find(candidate => candidate.options?.id === WORKBENCH_ROW_ID)
  if (entry === undefined) throw new Error(`配置行 ${WORKBENCH_ROW_ID} 当前不可编辑`)
  await editor.edit(entry, (current, inherited) => ({
    ...inherited,
    ...current,
    root: next.root,
    branchPrefix: next.branchPrefix,
    docsDir: next.docsDir,
    promptSection: next.promptSection,
    autoEnter: next.autoEnter,
    gitTimeoutMs: next.gitTimeoutMs,
    gitConcurrency: next.gitConcurrency,
    giteeHosts: next.giteeHosts,
  }))
  invalidatePanel()
  invalidatePulls()
  return readConfigSnapshot(ctx)
}

/** Defaults exported for the settings page. */
export const CONFIG_DEFAULTS: WorkbenchConfigValues = toValues({ ...DEFAULTS })
