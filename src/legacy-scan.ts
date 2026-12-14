/**
 * The explicit legacy-worktree scan and its on-disk cache.
 *
 * Finding worktrees parked directly in the project root costs two Git calls per
 * candidate directory, so opening a panel tab never does it. The user asks for
 * it with `扫描遗留工作树`; the answer is stored for a day in the plugin's own
 * data directory, and a second ask inside that window runs no Git at all.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import type { PanelLegacy, PanelLegacyScan } from './panel-types.js'
import { pluginHomeDir } from './plugin-home.js'
import { createReadCache } from './read-cache.js'
import { findLegacyWorktrees } from './workspaces.js'

/** How long an explicit scan answer is reused before the action walks again. */
export const LEGACY_SCAN_TTL_MS = 24 * 60 * 60 * 1000

/** One root's stored answer. */
interface StoredScan {
  /** ISO timestamp of the walk, not of the read that returned it. */
  at: string
  legacy: PanelLegacy[]
}

/** On-disk shape: one answer per project root. */
interface StoredFile {
  version: 1
  roots: Record<string, StoredScan>
}

/** Serialises writes so a scan of one root cannot erase another's answer. */
let writeChain: Promise<void> = Promise.resolve()

/**
 * Walks already running.
 *
 * The reuse window is the answer's disk timestamp, so the cache here supplies
 * the other half of the shared read-cache contract: two clicks on the same
 * button share one walk.
 */
const walking = createReadCache<StoredScan>(LEGACY_SCAN_TTL_MS)

/**
 * Path of the legacy-scan cache.
 * @returns absolute path under the plugin home, never inside a project.
 */
export function legacyScanFile(): string {
  return join(pluginHomeDir(), 'legacy-scan.json')
}

/**
 * Read the cache, tolerating a missing, corrupt, or foreign file.
 * @returns the parsed answers, never undefined.
 */
async function readStore(): Promise<StoredFile> {
  try {
    const parsed = JSON.parse(await readFile(legacyScanFile(), 'utf8')) as Partial<StoredFile>
    const roots: Record<string, StoredScan> = {}
    for (const [root, entry] of Object.entries(parsed.roots ?? {})) {
      if (typeof entry?.at !== 'string' || !Array.isArray(entry.legacy)) continue
      roots[root] = { at: entry.at, legacy: entry.legacy }
    }
    return { version: 1, roots }
  } catch {
    return { version: 1, roots: {} }
  }
}

/**
 * Write the cache atomically, queued behind earlier writes.
 * @param store - value to persist.
 */
function writeStore(store: StoredFile): Promise<void> {
  const run = async (): Promise<void> => {
    const target = legacyScanFile()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
  const task = writeChain.then(run, run)
  writeChain = task.catch(() => undefined)
  return task
}

/**
 * Whether a stored answer is still inside the reuse window.
 * @param entry - stored answer.
 * @param now - comparison instant, for tests and deterministic callers.
 * @returns whether the answer can be served without a walk.
 */
function isFresh(entry: StoredScan, now: number): boolean {
  const at = Date.parse(entry.at)
  return Number.isFinite(at) && now - at < LEGACY_SCAN_TTL_MS
}

/**
 * Answer the explicit legacy scan, reusing a fresh on-disk result.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param options - cancellation of the Git calls.
 * @returns the stray worktrees, when they were read, and where they came from.
 */
export async function scanLegacyWorktrees(
  root: string,
  settings: WorkbenchSettings,
  options: { signal?: AbortSignal } = {},
): Promise<PanelLegacyScan> {
  const stored = (await readStore()).roots[root]
  if (stored !== undefined && isFresh(stored, Date.now())) {
    return { root, legacy: stored.legacy, scannedAt: stored.at, cached: true }
  }
  // The disk answer is stale or gone, so anything remembered for this root is
  // stale too and a new walk has to happen. An in-flight walk has no entry yet,
  // so it is kept and joined instead of being restarted.
  if (walking.read(root) !== undefined) walking.delete(root)
  const fresh = await walking.load(root, async () => {
    const legacy = await findLegacyWorktrees(root, settings, { signal: options.signal })
    const at = new Date().toISOString()
    // Re-read before writing: a concurrent scan of another root may have landed.
    const next = await readStore()
    next.roots[root] = { at, legacy }
    await writeStore(next)
    return { at, legacy }
  })
  return { root, legacy: fresh.legacy, scannedAt: fresh.at, cached: false }
}

/**
 * Drop cached answers, so the next explicit scan walks again.
 *
 * Called after a change to the worktree layout: a migrated or adopted worktree
 * must not keep showing in a 24-hour-old answer.
 * @param root - project root, or every root when omitted.
 */
export async function invalidateLegacyScan(root?: string): Promise<void> {
  if (root === undefined) walking.clear()
  else walking.delete(root)
  const store = await readStore()
  if (root === undefined) {
    if (Object.keys(store.roots).length === 0) return
    store.roots = {}
  } else {
    if (store.roots[root] === undefined) return
    delete store.roots[root]
  }
  await writeStore(store)
}
