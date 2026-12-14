/**
 * Configuration normalization for the workspace workbench.
 *
 * The bundle declares no `Config` schema (that would need a schemastery import),
 * so values are read defensively from the loader row and validated here.
 */

/** Deployment defaults; every field is documented in `cordis.patch.yml`. */
export interface WorkbenchSettings {
  /** Parent directory of workspace directories; empty means the Session project. */
  root: string
  /** Prefix for branches whose workspace name has no recognized kind prefix. */
  branchPrefix: string
  /** Documentation directory name inside a workspace. */
  docsDir: string
  /** Whether to add the convention paragraph to every agent's system prompt. */
  promptSection: boolean
  /** Whether `workspace_create` enters the first new worktree. */
  autoEnter: boolean
  /** Timeout for one Git invocation. */
  gitTimeoutMs: number
  /** How many Git processes may run at once, across every request. */
  gitConcurrency: number
  /** Gitee instances whose remotes get a PR column; `gitee.com` covers the SaaS instance. */
  giteeHosts: string[]
  /** GitHub instances whose remotes get a PR column; `github.com` covers the SaaS instance. */
  githubHosts: string[]
}

/** Defaults used when the loader row omits a field. */
export const DEFAULTS: Readonly<WorkbenchSettings> = Object.freeze({
  root: '',
  branchPrefix: 'feat',
  docsDir: 'docs',
  promptSection: true,
  autoEnter: false,
  gitTimeoutMs: 120_000,
  gitConcurrency: 4,
  giteeHosts: ['gitee.com'],
  githubHosts: ['github.com'],
})

/** Largest Git concurrency a settings value may ask for. */
const MAX_GIT_CONCURRENCY = 32

/** One Gitee instance host, optionally with a port and no scheme. */
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/u

/**
 * Normalize a list of Gitee instance hosts.
 * @param value - array from configuration, or undefined.
 * @returns lowercase hosts without duplicates; an empty array disables the PR column.
 * @throws when an entry is not a host name.
 */
export function normalizeHosts(
  value: unknown,
  field = 'giteeHosts',
  fallback: readonly string[] = DEFAULTS.giteeHosts,
): string[] {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value)) throw new Error(`feature-workbench: ${field} must be an array of host names`)
  const hosts: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw new Error(`feature-workbench: ${field} entries must be strings`)
    const host = entry.trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/\/+$/u, '')
    if (host === '') continue
    if (!HOST_PATTERN.test(host)) throw new Error(`feature-workbench: invalid host ${JSON.stringify(entry)}`)
    if (!hosts.includes(host)) hosts.push(host)
  }
  return hosts
}

/**
 * Coerce one string field.
 * @param value - candidate from the loader row.
 * @param fallback - value used when the field is absent or blank.
 * @returns the trimmed string.
 */
function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/**
 * Normalize a row's `config` object into complete settings.
 * @param raw - loader-supplied config, possibly absent.
 * @returns settings with deployment defaults filled in.
 * @throws when a path-bearing setting is empty or escapes its directory.
 */
export function normalizeConfig(raw: unknown): WorkbenchSettings {
  const value = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const branchPrefix = text(value.branchPrefix, DEFAULTS.branchPrefix).replace(/^\/+|\/+$/gu, '')
  const docsDir = text(value.docsDir, DEFAULTS.docsDir).replace(/^\/+|\/+$/gu, '')
  for (const [name, candidate] of [['branchPrefix', branchPrefix], ['docsDir', docsDir]] as const) {
    if (candidate === '' || candidate.split('/').includes('..')) {
      throw new Error(`feature-workbench: invalid ${name} ${JSON.stringify(value[name])}`)
    }
  }
  const timeout = Number(value.gitTimeoutMs)
  const concurrency = Number(value.gitConcurrency)
  return {
    giteeHosts: normalizeHosts(value.giteeHosts),
    githubHosts: normalizeHosts(value.githubHosts ?? DEFAULTS.githubHosts, 'githubHosts', DEFAULTS.githubHosts),
    root: text(value.root, DEFAULTS.root),
    branchPrefix,
    docsDir,
    promptSection: typeof value.promptSection === 'boolean' ? value.promptSection : DEFAULTS.promptSection,
    autoEnter: typeof value.autoEnter === 'boolean' ? value.autoEnter : DEFAULTS.autoEnter,
    gitTimeoutMs: Number.isFinite(timeout) && timeout >= 5_000 ? timeout : DEFAULTS.gitTimeoutMs,
    gitConcurrency: Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= MAX_GIT_CONCURRENCY
      ? concurrency
      : DEFAULTS.gitConcurrency,
  }
}
