/**
 * Panel data access: the browser asks this bundle's Host routes.
 *
 * HTTP is always 200 and every response carries `{ ok, value, error }`; this
 * module unwraps that envelope into a value or a readable error.
 */

import type {
  ApiEnvelope,
  GiteeTokenStatus,
  PanelDocument,
  PanelPulls,
  PanelSnapshot,
  SettingsSnapshot,
  WorkbenchConfigValues,
} from '../panel-types.js'

/** Route prefix of the read-only panel data. */
const BASE = '/feature-workbench/api'

/** Route prefix of the routes that need configuration and credentials. */
const SETTINGS_BASE = '/feature-workbench/settings-api'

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
 * @returns features, repository branches, documents, and legacy worktrees.
 */
export function fetchFeatures(sessionId: string | undefined, refresh: boolean): Promise<PanelSnapshot> {
  return callRoute<PanelSnapshot>('features', {
    sessionId,
    refresh: refresh ? '1' : undefined,
  })
}

/**
 * Read one document for the panel.
 * @param sessionId - Session the panel belongs to.
 * @param feature - feature directory name.
 * @param path - document path relative to the feature directory.
 * @returns the bounded document text.
 */
export function fetchDocument(
  sessionId: string | undefined,
  feature: string,
  path: string,
): Promise<PanelDocument> {
  return callRoute<PanelDocument>('doc', { sessionId, feature, path })
}

/**
 * Call one settings route and unwrap its envelope.
 * @param method - HTTP method.
 * @param path - route name below the settings prefix.
 * @param body - optional JSON body.
 * @returns the route value.
 * @throws with a readable message on transport or envelope failure.
 */
async function callSettings<T>(method: string, path: string, body?: unknown): Promise<T> {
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
 * Read pull requests for the feature branches.
 * @param sessionId - Session whose project is scanned.
 * @param refresh - whether the Host should bypass its cache.
 * @returns per-feature pull lists and the token state.
 */
export function fetchPulls(sessionId: string | undefined, refresh: boolean): Promise<PanelPulls> {
  return callSettings<PanelPulls>('GET', `pulls?sessionId=${encodeURIComponent(sessionId ?? '')}${refresh ? '&refresh=1' : ''}`)
}
