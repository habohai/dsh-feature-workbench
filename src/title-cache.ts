/**
 * Accepted Session titles, kept on disk.
 *
 * A title is written once and then read on every panel open, but resolving one
 * otherwise means folding a Session log — the single most expensive step of a
 * first paint, and the one that costs the same after every restart. The cache
 * only ever holds display strings; a stale label is harmless and is corrected
 * the next time the Session reports a title.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pluginHomeDir } from './plugin-home.js'

/** Files older than this are ignored, so a renamed Session heals within a day. */
const MAX_AGE_MS = 24 * 60 * 60 * 1_000

/** Upper bound on remembered titles. */
const MAX_ENTRIES = 500

/** One remembered title. */
interface Entry {
  title: string
  at: number
}

/** A merged map of Session id to display title. */
type Cache = Record<string, Entry>

/** Path of the cache file inside the plugin's own directory. */
function cacheFile(): string {
  return join(pluginHomeDir(), 'titles.json')
}

/**
 * Read the cache, tolerating a missing or corrupt file.
 * @returns the parsed cache, or an empty object.
 */
async function readCache(): Promise<Cache> {
  try {
    const parsed: unknown = JSON.parse(await readFile(cacheFile(), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const cache: Cache = {}
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue
      const entry = value as { title?: unknown, at?: unknown }
      if (typeof entry.title !== 'string' || entry.title.trim() === '') continue
      cache[id] = { title: entry.title, at: typeof entry.at === 'number' ? entry.at : 0 }
    }
    return cache
  } catch {
    return {}
  }
}

/**
 * Titles already known for these Sessions.
 * @param ids - Session ids the caller is about to label.
 * @returns the fresh subset, keyed by Session id.
 */
export async function cachedTitles(ids: readonly string[]): Promise<Record<string, string>> {
  const cache = await readCache()
  const now = Date.now()
  const titles: Record<string, string> = {}
  for (const id of ids) {
    const entry = cache[id]
    if (entry === undefined || now - entry.at > MAX_AGE_MS) continue
    titles[id] = entry.title
  }
  return titles
}

/**
 * Remember titles resolved elsewhere.
 * @param titles - Session id to display title.
 */
export async function rememberTitles(titles: Record<string, string>): Promise<void> {
  const fresh = Object.entries(titles).filter(([, title]) => title.trim() !== '')
  if (fresh.length === 0) return
  try {
    const cache = await readCache()
    const now = Date.now()
    for (const [id, title] of fresh) cache[id] = { title, at: now }
    const kept = Object.entries(cache)
      .sort((left, right) => right[1].at - left[1].at)
      .slice(0, MAX_ENTRIES)
    const dir = pluginHomeDir()
    await mkdir(dir, { recursive: true })
    const target = cacheFile()
    const staging = `${target}.tmp`
    await writeFile(staging, JSON.stringify(Object.fromEntries(kept)), 'utf8')
    await rename(staging, target)
  } catch {
    // A cache that cannot be written still leaves the path correct.
  }
}
