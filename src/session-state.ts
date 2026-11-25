/**
 * Durable Session projections.
 *
 * DSH keeps a small projection record per Session under
 * `storages/session_projcache/sessions`: it already folds the accepted title and
 * the current working directory, including Sessions that are no longer running.
 * Reading it gives the panel names and ownership without replaying any log.
 */

import { readFile, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** One Session's durable projection. */
export interface SessionProjection {
  /** Accepted title, when the Session has one. */
  title?: string
  /** Current working directory. */
  cwd?: string
  /** Creation time, for ordering. */
  createdAt?: number
  /** Time of the last prompt, for ordering. */
  lastPromptAt?: number
  /** Sessions that never received a prompt carry no useful state. */
  blank?: boolean
}

/** How long one scan of the projection directory is reused. */
const CACHE_TTL_MS = 60_000

/** Upper bound on records read in one scan. */
const MAX_FILES = 300

let cached: { at: number, value: Record<string, SessionProjection> } | undefined

/**
 * Directory holding the Session projection records.
 * @returns absolute path.
 */
function projectionsDir(): string {
  const home = process.env.DSH_HOME
  const base = home !== undefined && home !== '' ? home : join(homedir(), '.dsh')
  return join(base, 'storages', 'session_projcache', 'sessions')
}

/**
 * Read every Session projection, keyed by Session id.
 *
 * Unreadable or malformed records are skipped; the caller sees fewer sessions
 * rather than an error. Results are cached briefly because a panel request may
 * consult them twice.
 * @returns Session id → title and cwd.
 */
export async function readSessionProjections(): Promise<Record<string, SessionProjection>> {
  if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
  const value: Record<string, SessionProjection> = {}
  let names: string[]
  try {
    names = (await readdir(projectionsDir()))
      .filter(name => name.startsWith('session-') && name.endsWith('.json'))
      .slice(0, MAX_FILES)
  } catch {
    cached = { at: Date.now(), value }
    return value
  }
  for (const name of names) {
    try {
      const parsed = JSON.parse(await readFile(join(projectionsDir(), name), 'utf8')) as {
        record?: {
          identity?: { createdAt?: unknown }
          rows?: {
            title?: { val?: unknown }
            workingDirectory?: { val?: unknown }
            sessionListMetadata?: { val?: { blank?: unknown, lastPromptAt?: unknown } }
          }
        }
      }
      const id = name.slice(0, -'.json'.length)
      const rows = parsed.record?.rows
      const title = rows?.title?.val
      const cwd = rows?.workingDirectory?.val
      const createdAt = parsed.record?.identity?.createdAt
      const listMeta = rows?.sessionListMetadata?.val
      const projection: SessionProjection = {}
      if (typeof title === 'string' && title.trim() !== '') projection.title = title.trim()
      if (typeof cwd === 'string' && cwd !== '') projection.cwd = cwd
      if (typeof createdAt === 'number') projection.createdAt = createdAt
      if (typeof listMeta?.lastPromptAt === 'number') projection.lastPromptAt = listMeta.lastPromptAt
      if (listMeta?.blank === true) projection.blank = true
      if (projection.title !== undefined || projection.cwd !== undefined || projection.createdAt !== undefined) value[id] = projection
    } catch {
      // A corrupt record only loses its own Session.
    }
  }
  cached = { at: Date.now(), value }
  return value
}

/**
 * Forget the cached projections (tests and explicit refreshes).
 */
export function invalidateSessionProjections(): void {
  cached = undefined
}
