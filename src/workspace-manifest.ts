/**
 * Workspace manifest: user intent that Git cannot infer.
 *
 * It records reference repositories (read-only, fixed branch) and, per
 * development repository, the optional integration/release branch. The file is
 * plugin-owned and regenerated into WORKSPACE.md on every sync.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** One read-only reference repository pinned to an existing branch. */
export interface WorkspaceReference {
  /** Directory name under `<workspace>/refs`. */
  slot: string
  /** Main checkout or Git URL the reference came from. */
  source: string
  /** Branch the user picked. */
  branch: string
  /** Resolved revision, usually `origin/<branch>`. */
  ref: string
}

/** Per-repository intent. */
export interface RepoManifestEntry {
  /** Optional shared integration/release branch; absent means "direct release". */
  integrationBranch?: string
  /**
   * A contract repository: writable like a development repository, but outside
   * this Workspace's release flow. Its branch is a short-lived `feat` that merges
   * and tags on its own, so it is never pinned to the Workspace feature branch.
   */
  kind?: 'contract'
}

/** On-disk manifest shape. */
export interface WorkspaceManifest {
  version: 1
  refs: WorkspaceReference[]
  repos: Record<string, RepoManifestEntry>
}

/** File name inside the Workspace directory. */
export const MANIFEST_NAME = '.dsh-workspace.json'

/** Serializes writes so concurrent updates never interleave. */
let writeChain: Promise<void> = Promise.resolve()

/**
 * Path of a Workspace's manifest.
 * @param workspaceDir - absolute Workspace directory.
 * @returns absolute manifest path.
 */
export function manifestPath(workspaceDir: string): string {
  return join(workspaceDir, MANIFEST_NAME)
}

/**
 * Read a Workspace manifest, tolerating a missing or corrupt file.
 * @param workspaceDir - absolute Workspace directory.
 * @returns the manifest, defaulting to an empty one.
 */
export async function readManifest(workspaceDir: string): Promise<WorkspaceManifest> {
  try {
    const raw = await readFile(manifestPath(workspaceDir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<WorkspaceManifest>
    const refs = Array.isArray(parsed.refs)
      ? parsed.refs.filter((entry): entry is WorkspaceReference =>
        entry !== null && typeof entry === 'object'
        && typeof entry.slot === 'string' && entry.slot !== ''
        && typeof entry.branch === 'string' && entry.branch !== '')
        .map(entry => ({
          slot: entry.slot,
          source: typeof entry.source === 'string' ? entry.source : '',
          branch: entry.branch,
          ref: typeof entry.ref === 'string' && entry.ref !== '' ? entry.ref : `origin/${entry.branch}`,
        }))
      : []
    const repos: Record<string, RepoManifestEntry> = {}
    for (const [slot, value] of Object.entries(parsed.repos ?? {})) {
      if (value === null || typeof value !== 'object') continue
      const entry = value as { integrationBranch?: unknown, kind?: unknown }
      const branch = typeof entry.integrationBranch === 'string' && entry.integrationBranch.trim() !== ''
        ? entry.integrationBranch.trim()
        : undefined
      const kind = entry.kind === 'contract' ? 'contract' as const : undefined
      if (branch === undefined && kind === undefined) continue
      repos[slot] = { ...(branch === undefined ? {} : { integrationBranch: branch }), ...(kind === undefined ? {} : { kind }) }
    }
    return { version: 1, refs, repos }
  } catch {
    return { version: 1, refs: [], repos: {} }
  }
}

/**
 * Write a manifest atomically, queued behind earlier writes.
 * @param workspaceDir - absolute Workspace directory.
 * @param manifest - value to persist.
 */
function writeManifest(workspaceDir: string, manifest: WorkspaceManifest): Promise<void> {
  const run = async (): Promise<void> => {
    const target = manifestPath(workspaceDir)
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
  const task = writeChain.then(run, run)
  writeChain = task.catch(() => undefined)
  return task
}

/**
 * Apply one read-modify-write cycle.
 * @param workspaceDir - absolute Workspace directory.
 * @param mutate - changes to apply.
 * @returns the persisted manifest.
 */
async function update(
  workspaceDir: string,
  mutate: (manifest: WorkspaceManifest) => void,
): Promise<WorkspaceManifest> {
  const manifest = await readManifest(workspaceDir)
  mutate(manifest)
  await writeManifest(workspaceDir, manifest)
  return manifest
}

/**
 * Record or replace one reference repository.
 * @param workspaceDir - absolute Workspace directory.
 * @param reference - reference to store, keyed by slot.
 */
export async function putReference(workspaceDir: string, reference: WorkspaceReference): Promise<void> {
  await update(workspaceDir, (manifest) => {
    manifest.refs = [...manifest.refs.filter(entry => entry.slot !== reference.slot), reference]
  })
}

/**
 * Remove one reference entry.
 * @param workspaceDir - absolute Workspace directory.
 * @param slot - reference directory name.
 * @returns the removed entry, when present.
 */
export async function dropReference(workspaceDir: string, slot: string): Promise<WorkspaceReference | undefined> {
  const manifest = await readManifest(workspaceDir)
  const previous = manifest.refs.find(entry => entry.slot === slot)
  if (previous === undefined) return undefined
  await update(workspaceDir, (next) => {
    next.refs = next.refs.filter(entry => entry.slot !== slot)
  })
  return previous
}

/**
 * Set (or clear) one development repository's integration branch.
 * @param workspaceDir - absolute Workspace directory.
 * @param slot - repository worktree directory name.
 * @param branch - branch name, or undefined to clear.
 */
export async function setIntegrationBranch(
  workspaceDir: string,
  slot: string,
  branch: string | undefined,
): Promise<void> {
  await update(workspaceDir, (manifest) => {
    const entry = manifest.repos[slot]
    const next = { ...entry }
    delete next.integrationBranch
    if (branch !== undefined && branch.trim() !== '') next.integrationBranch = branch.trim()
    if (next.integrationBranch === undefined && next.kind === undefined) delete manifest.repos[slot]
    else manifest.repos[slot] = next
  })
}

/**
 * Apply one integration branch to every development repository slot.
 * @param workspaceDir - absolute Workspace directory.
 * @param slots - repository slot names.
 * @param branch - branch name, or undefined to clear all.
 */
export async function setIntegrationBranchAll(
  workspaceDir: string,
  slots: readonly string[],
  branch: string | undefined,
): Promise<void> {
  await update(workspaceDir, (manifest) => {
    for (const slot of slots) {
      // A contract repository releases by its own branch and tag.
      if (manifest.repos[slot]?.kind === 'contract') continue
      const entry = manifest.repos[slot]
      const next = { ...entry }
      delete next.integrationBranch
      if (branch !== undefined && branch.trim() !== '') next.integrationBranch = branch.trim()
      if (next.integrationBranch === undefined && next.kind === undefined) delete manifest.repos[slot]
      else manifest.repos[slot] = next
    }
  })
}

/**
 * Mark (or unmark) a slot as a contract repository.
 * @param workspaceDir - absolute Workspace directory.
 * @param slot - repository worktree directory name.
 * @param kind - `contract`, or undefined for an ordinary development repository.
 */
export async function setRepoKind(
  workspaceDir: string,
  slot: string,
  kind: 'contract' | undefined,
): Promise<void> {
  await update(workspaceDir, (manifest) => {
    const entry = manifest.repos[slot]
    if (kind === undefined) {
      if (entry === undefined || entry.kind === undefined) return
      const next = { ...entry }
      delete next.kind
      if (next.integrationBranch === undefined) delete manifest.repos[slot]
      else manifest.repos[slot] = next
      return
    }
    manifest.repos[slot] = { ...entry, kind: 'contract' }
  })
}

/**
 * One repository worktree's declared kind.
 * @param workspaceDir - absolute Workspace directory.
 * @param slot - repository slot.
 * @returns `contract` when the slot is a contract repository.
 */
export async function repoKindOf(workspaceDir: string, slot: string): Promise<'contract' | undefined> {
  const manifest = await readManifest(workspaceDir)
  return manifest.repos[slot]?.kind
}

/**
 * One repository's configured integration branch.
 * @param workspaceDir - absolute Workspace directory.
 * @param slot - repository slot.
 * @returns the branch name, when configured.
 */
export async function integrationBranchOf(workspaceDir: string, slot: string): Promise<string | undefined> {
  const manifest = await readManifest(workspaceDir)
  return manifest.repos[slot]?.integrationBranch
}
