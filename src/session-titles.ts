/**
 * Session title fallbacks.
 *
 * The authoritative source is the Host's `sessionQuery` seam, but not every
 * profile mounts it and older builds do not expose session titles at all. DSH
 * already persists accepted titles in its projection cache, so that cache is
 * read as a last resort — strictly for display, with every failure swallowed.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** How long one cache scan is reused. */
const CACHE_TTL_MS = 5_000

/** Upper bound on shard files read in one scan. */
const MAX_SHARDS = 64

/** Cached scan result. */
let cached: { at: number, titles: Record<string, string> } | undefined

/** Cached per-Session log lookups. */
const logCache = new Map<string, { at: number, title: string }>()

/** Refuse to decompress logs larger than this. */
const MAX_LOG_BYTES = 64 * 1024 * 1024

/** Upper bound on the decoded text kept from one log. */
const MAX_TEXT_BYTES = 64 * 1024 * 1024

/** Zstandard frame magic, used to walk concatenated frames. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Decode a session log, which DSH appends as many concatenated zstd frames.
 *
 * Node's one-shot decoder stops after the first frame on older runtimes, so a
 * multi-frame log is walked frame by frame. Single-frame logs take the fast path.
 * @param buffer - raw log file bytes.
 * @returns decoded JSONL text, capped by MAX_TEXT_BYTES.
 */
function decodeLog(buffer: Buffer): string {
  let frames = 0
  let cursor = buffer.indexOf(ZSTD_MAGIC)
  while (cursor >= 0) {
    frames += 1
    cursor = buffer.indexOf(ZSTD_MAGIC, cursor + ZSTD_MAGIC.length)
  }
  if (frames <= 1) return zstdDecompressSync(buffer).toString('utf8')
  const parts: string[] = []
  let size = 0
  let offset = 0
  while (offset < buffer.length && size < MAX_TEXT_BYTES) {
    const index = buffer.indexOf(ZSTD_MAGIC, offset)
    if (index < 0) break
    try {
      const text = zstdDecompressSync(buffer.subarray(index)).toString('utf8')
      if (text.length > 0) {
        parts.push(text)
        size += text.length
      }
    } catch {
      // A false magic inside compressed data simply fails to decode.
    }
    offset = index + ZSTD_MAGIC.length
  }
  return parts.join('')
}

/**
 * Directory holding the DSH projection cache.
 * @returns absolute path.
 */
function overviewCacheDir(): string {
  const home = process.env.DSH_HOME
  const base = home !== undefined && home !== '' ? home : join(homedir(), '.dsh')
  return join(base, 'storages', 'dsh-context', 'overview-cache.v3')
}

/**
 * Read Session titles from DSH's projection cache.
 *
 * The cache stores one shard per file with `sessions[].materialization.values.title`
 * and the Session id in `materialization.facts.id`. Unknown or unreadable
 * shards are skipped, so a format change degrades to "no title".
 * @returns id → title for every Session found in the cache.
 */
export async function titlesFromOverviewCache(): Promise<Record<string, string>> {
  if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.titles
  const titles: Record<string, string> = {}
  let names: string[]
  try {
    names = (await readdir(overviewCacheDir())).filter(name => name.startsWith('shard-') && name.endsWith('.json')).slice(0, MAX_SHARDS)
  } catch {
    cached = { at: Date.now(), titles }
    return titles
  }
  for (const name of names) {
    let raw: string
    try {
      raw = await readFile(join(overviewCacheDir(), name), 'utf8')
    } catch {
      continue
    }
    try {
      const parsed = JSON.parse(raw) as { sessions?: Array<{ materialization?: { facts?: { id?: unknown }, values?: { title?: unknown } } }> }
      for (const session of parsed.sessions ?? []) {
        const id = session.materialization?.facts?.id
        const title = session.materialization?.values?.title
        if (typeof id !== 'string' || typeof title !== 'string' || title.trim() === '') continue
        titles[id] = title.trim()
      }
    } catch {
      // A corrupt shard only loses its own titles.
    }
  }
  cached = { at: Date.now(), titles }
  return titles
}

/**
 * Forget the cached scan; tests and the panel both call this after a rename.
 */
export function invalidateOverviewCache(): void {
  cached = undefined
}


/**
 * Root directory holding every Session log directory.
 * @returns absolute path.
 */
function sessionsRoot(): string {
  const home = process.env.DSH_HOME
  const base = home !== undefined && home !== '' ? home : join(homedir(), '.dsh')
  return join(base, 'sessions')
}

/**
 * Read the latest accepted title from a Session log.
 *
 * Titles are durable `session/title` events, so the log is authoritative when
 * no title service is mounted. The log is compressed; lookups are cached for a
 * few seconds because a log can be several megabytes.
 * @param sessionId - Session id.
 * @returns the newest title, or undefined when the log has none.
 */
export async function titleFromSessionLog(sessionId: string): Promise<string | undefined> {
  if (sessionId === '') return undefined
  const cachedTitle = logCache.get(sessionId)
  if (cachedTitle !== undefined && Date.now() - cachedTitle.at < CACHE_TTL_MS) {
    return cachedTitle.title === '' ? undefined : cachedTitle.title
  }
  let title = ''
  try {
    const projectDirs = await readdir(sessionsRoot())
    const candidates = [join(sessionId), `session-${sessionId}`]
    for (const projectDir of projectDirs) {
      for (const candidate of candidates) {
        const log = join(sessionsRoot(), projectDir, candidate, 'session.v4.jsonl.zstd')
        let info
        try {
          info = await stat(log)
        } catch {
          continue
        }
        if (!info.isFile() || info.size > MAX_LOG_BYTES) continue
        const compressed = await readFile(log)
        const text = decodeLog(compressed)
        for (const line of text.split('\n')) {
          if (!line.includes('"session/title"')) continue
          try {
            const event = JSON.parse(line) as { type?: unknown, data?: { title?: unknown } }
            const value = event.data?.title
            if (event.type === 'session/title' && typeof value === 'string' && value.trim() !== '') {
              title = value.trim()
            }
          } catch {
            // Ignore a truncated line; the newest parsed title still wins.
          }
        }
        if (title !== '') break
      }
      if (title !== '') break
    }
  } catch {
    title = ''
  }
  logCache.set(sessionId, { at: Date.now(), title })
  return title === '' ? undefined : title
}
