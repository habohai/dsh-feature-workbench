/**
 * Panel data: project scanning, document classification, and bounded reads.
 *
 * The Web panel never talks to Git; it asks the Host for a snapshot. The same
 * conventions the tools use decide what appears here.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import type { WorkbenchSettings } from './config.js'
import { canonicalPath, currentBranch, defaultBranch, git, isDirty, isDirectory, pathExists, repositoryRoot, worktreeEntries } from './git.js'
import { requireWorkspaceName } from './layout.js'
import type { DocKind } from './layout.js'
import type {
  LocalRepository,
  PanelDoc,
  PanelDocKind,
  PanelDocument,
  PanelRepo,
  PanelSnapshot,
  PanelWorkspaceDetail,
  PanelWorkspaceSummary,
} from './panel-types.js'
import { scanProject } from './workspaces.js'
import { mapLimit } from './async.js'
import { describeWorkspaceRepos, isWorkspaceDirectory, listDocs } from './docs.js'
import { readManifest } from './workspace-manifest.js'
import { describeReferences } from './refs.js'
import { releaseStatus } from './integration.js'
import { publishWorkbenchChange } from './events.js'
import { invalidateLegacyScan } from './legacy-scan.js'

/** Largest document the panel serves to the browser. */
export const MAX_DOCUMENT_BYTES = 512 * 1024

/** How long one scan is reused for repeated panel loads. */
const CACHE_TTL_MS = 30_000

/** Stale window served immediately while a refresh runs behind the request. */
const STALE_TTL_MS = 10 * 60_000

/** One cached Workspace detail and the time it was produced. */
interface DetailCacheEntry {
  at: number
  value: PanelWorkspaceDetail
}

/** Details already read, keyed by project root and Workspace name. */
const detailCache = new Map<string, DetailCacheEntry>()
/** Details currently being read, so two cards of one Workspace share the read. */
const detailInflight = new Map<string, Promise<PanelWorkspaceDetail>>()

/** Shared raw scans, so the panel and the PR column do not scan twice. */
const scanCache = new Map<string, { at: number, value: Awaited<ReturnType<typeof scanProject>> }>()
const scanInflight = new Map<string, Promise<Awaited<ReturnType<typeof scanProject>>>>()

/** Which slices of the project one scan covered. */
interface ScanSlices {
  /** Whether `git status` was read. */
  status: 0 | 1
  /** Whether the scan stopped at card headers. */
  light: 0 | 1
}

/** Every slice combination a scan can cover, narrowest first. */
const SCAN_SLICES: readonly ScanSlices[] = [
  { status: 0, light: 0 },
  { status: 0, light: 1 },
  { status: 1, light: 0 },
  { status: 1, light: 1 },
]

/**
 * Cache key of one scan.
 *
 * The key names the project and the slices the scan covered; the root alone is
 * not a key, because one project holds a status and a status-less scan at once.
 * @param root - canonical project root.
 * @param slices - what the scan read.
 * @returns the cache key.
 */
function scanKeyOf(root: string, slices: ScanSlices): string {
  return `${root}|${slices.status}|${slices.light}`
}

/**
 * Whether a cached scan already read everything a request needs.
 * @param have - slices a cached scan covered.
 * @param want - slices the request asks for.
 * @returns whether the cached value can answer the request.
 */
function scanCovers(have: ScanSlices, want: ScanSlices): boolean {
  // A status read answers a status-less one; a full scan answers a light one.
  return have.status >= want.status && have.light <= want.light
}

/**
 * Scan the project once and reuse the result briefly.
 *
 * The panel and the PR column ask for different slices of the same Git state;
 * caching the raw scan keeps the two requests from walking the project twice.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param options - status, cache bypass, and cancellation. The legacy walk is
 *   its own explicit action, so this cache never covers it.
 * @returns the raw scan.
 */
export async function scanProjectCached(
  root: string,
  settings: WorkbenchSettings,
  options: { includeStatus?: boolean, lightweight?: boolean, refresh?: boolean, signal?: AbortSignal } = {},
): Promise<Awaited<ReturnType<typeof scanProject>>> {
  const want: ScanSlices = {
    status: options.includeStatus === true ? 1 : 0,
    light: options.lightweight === true ? 1 : 0,
  }
  const key = scanKeyOf(root, want)
  // A scan that already read a superset of the slices can serve a narrower
  // request, so a full scan can answer the light list without reading the
  // project again.
  let cached = scanCache.get(key)
  if (cached === undefined && options.refresh !== true) {
    for (const candidate of SCAN_SLICES) {
      if (!scanCovers(candidate, want)) continue
      if (candidate.status === want.status && candidate.light === want.light) continue
      const hit = scanCache.get(scanKeyOf(root, candidate))
      if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) {
        cached = hit
        break
      }
    }
  }
  if (options.refresh !== true && cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
  const pending = scanInflight.get(key)
  if (pending !== undefined) return pending
  const run = scanProject(root, settings, {
    includeStatus: options.includeStatus === true,
    // Only the explicit legacy action walks the project root; a cached scan
    // never pays for it, whichever slices it is asked to cover.
    includeLegacy: false,
    lightweight: options.lightweight === true,
    signal: options.signal,
  }).then((value) => {
    scanCache.set(key, { at: Date.now(), value })
    return value
  }).finally(() => {
    scanInflight.delete(key)
  })
  scanInflight.set(key, run)
  return run
}

/**
 * Classify one Markdown document by its path inside a workspace.
 *
 * `docs/README.md` is the directory guide and is not listed.
 * @param settings - normalized plugin settings.
 * @param relativePath - path relative to the workspace directory.
 * @returns the document descriptor, or undefined for files the panel skips.
 */
export function classifyDoc(settings: WorkbenchSettings, relativePath: string): PanelDoc | undefined {
  const normalized = relativePath.split(sep).join('/')
  const docs = settings.docsDir
  if (!normalized.startsWith(`${docs}/`)) return undefined
  const rest = normalized.slice(docs.length + 1)
  if (rest === 'README.md') return undefined
  const kindOf = (kind: PanelDocKind, label: string, extra: { pr?: string; author?: string } = {}): PanelDoc => {
    const doc: PanelDoc = { path: normalized, kind, label }
    if (extra.pr !== undefined) doc.pr = extra.pr
    if (extra.author !== undefined) doc.author = extra.author
    return doc
  }
  if (rest === 'prd.md') return kindOf('prd', 'PRD')
  if (rest === 'design.md') return kindOf('design', '设计')
  const pr = /^pr\/([^/]+)\/(review|qa)(?:-([^/]+))?\.md$/u.exec(rest)
  if (pr !== null) {
    const [, id, file, author] = pr
    return kindOf(
      file === 'review' ? 'review' : 'qa',
      file === 'review' ? `PR ${id}` : `PR ${id} · QA`,
      { pr: id, author: author ?? 'agent' },
    )
  }
  if (rest.startsWith('bugs/')) return kindOf('bug', 'Bug')
  return kindOf('note', '笔记')
}

/**
 * Read the lightweight list the panel paints before anything else.
 *
 * Every item is a card header: name, directory, repository count, branches, and
 * who works there. No documents, no repository table, no `git status`, so the
 * response does not grow with the amount of uncommitted work in the project.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param options - cache bypass and cancellation.
 * @returns the list response served to the panel.
 */
export async function scanPanelList(
  root: string,
  settings: WorkbenchSettings,
  options: { refresh?: boolean, signal?: AbortSignal } = {},
): Promise<PanelSnapshot> {
  const scan = await scanProjectCached(root, settings, {
    includeStatus: false,
    lightweight: true,
    ...(options.refresh === true ? { refresh: true } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const workspaces: PanelWorkspaceSummary[] = scan.workspaces.map(workspace => ({
    name: workspace.name,
    dir: workspace.dir,
    repoCount: workspace.repos.length,
    // Several worktrees of one feature usually share a branch; a header needs the
    // distinct set, not one entry per repository.
    branches: [...new Set(workspace.repos.map(repo => repo.branch).filter(branch => branch !== ''))],
  }))
  return {
    root,
    workspaces,
    warnings: scan.warnings,
    boundWorkspace: '',
    boundRepo: '',
    scannedAt: new Date().toISOString(),
    truncated: scan.warnings.some(warning => warning.includes('truncated')),
  }
}

/**
 * Read one Workspace's detail: its repository table, documents, and Git state.
 *
 * This is the query a card expansion makes, so it reads exactly that Workspace:
 * its worktrees, its documents, its uncommitted state, and its release state.
 * Other Workspaces of the project are never touched, which is what keeps the
 * cost of this request independent of how many requirements the project holds.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param slot - Workspace directory name.
 * @param options - cache bypass and cancellation.
 * @returns the detail payload for that Workspace.
 * @throws when the project has no Workspace with that name.
 */
export async function scanPanelDetail(
  root: string,
  settings: WorkbenchSettings,
  slot: string,
  options: { refresh?: boolean, signal?: AbortSignal } = {},
): Promise<PanelWorkspaceDetail> {
  const name = requireWorkspaceName(slot)
  if (!(await isWorkspaceDirectory(join(root, name)))) throw new Error(`没有名为 ${name} 的 Workspace`)
  const key = `${root}|detail|${name}`
  const cached = detailCache.get(key)
  if (options.refresh !== true && cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
  // Two cards that expand at once ask for the same Workspace; they share one read.
  const pending = detailInflight.get(key)
  if (pending !== undefined) return pending
  const run = readPanelWorkspace(root, settings, name, options.signal).then((value) => {
    detailCache.set(key, { at: Date.now(), value })
    return value
  }).finally(() => {
    detailInflight.delete(key)
  })
  detailInflight.set(key, run)
  return run
}

/**
 * Read one Workspace's repository table, documents, and Git state.
 *
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param name - Workspace directory name.
 * @param signal - cancellation of the Git calls.
 * @returns the detail payload.
 */
async function readPanelWorkspace(
  root: string,
  settings: WorkbenchSettings,
  name: string,
  signal?: AbortSignal,
): Promise<PanelWorkspaceDetail> {
  const workspaceDir = join(root, name)
  const describe = { signal, timeoutMs: settings.gitTimeoutMs, includeStatus: true }
  const [described, docs, references, manifest] = await Promise.all([
    describeWorkspaceRepos(workspaceDir, settings, describe),
    listDocs(workspaceDir, settings),
    describeReferences(workspaceDir, { signal, timeoutMs: settings.gitTimeoutMs }),
    readManifest(workspaceDir),
  ])
  const repos: PanelRepo[] = await Promise.all(described.map(async (repo): Promise<PanelRepo> => {
    const entry = manifest.repos[repo.name]
    const row: PanelRepo = {
      name: repo.name,
      repository: repo.repository,
      path: repo.path,
      branch: repo.branch,
      dirty: repo.dirty === true,
    }
    if (entry?.integrationBranch !== undefined) row.integrationBranch = entry.integrationBranch
    if (entry?.kind === 'contract') row.kind = 'contract'
    row.release = await releaseStatus(repo.path, describe, entry?.integrationBranch)
    return row
  }))
  const documents: PanelDoc[] = []
  for (const path of docs) {
    const doc = classifyDoc(settings, path)
    if (doc !== undefined) documents.push(doc)
  }
  return {
    root,
    workspace: {
      name,
      dir: workspaceDir,
      repos,
      docs: documents,
      ...(references.length === 0 ? {} : { references }),
    },
    warnings: [],
    scannedAt: new Date().toISOString(),
  }
}

/**
 * Forget cached snapshots, so a tool that changes the tree shows up at once.
 * @param root - project root, or every root when omitted.
 */
export function invalidatePanel(root?: string): void {
  publishWorkbenchChange(root === undefined ? { kind: 'panel' } : { kind: 'panel', root })
  // A 24-hour legacy answer outlives the change that made it wrong (an adopted
  // or migrated worktree, for example), so a mutation drops it too.
  void invalidateLegacyScan(root).catch(() => undefined)
  if (root === undefined) {
    detailCache.clear()
    detailInflight.clear()
    scanCache.clear()
    scanInflight.clear()
    return
  }
  // Cache keys are `<root>|...`, never the bare root: deleting the root itself
  // would leave every variant in place, so a cache hit outlived the change that
  // should have invalidated it.
  for (const key of [...detailCache.keys()]) if (key.startsWith(`${root}|`)) detailCache.delete(key)
  for (const key of [...detailInflight.keys()]) if (key.startsWith(`${root}|`)) detailInflight.delete(key)
  for (const key of [...scanCache.keys()]) if (key.startsWith(`${root}|`)) scanCache.delete(key)
  for (const key of [...scanInflight.keys()]) if (key.startsWith(`${root}|`)) scanInflight.delete(key)
}

/**
 * Read one document the panel requested.
 *
 * Only Markdown files under `<root>/<workspace>/<docsDir>/` are readable, the
 * resolved path must stay under that directory, and the response is bounded.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param workspace - workspace directory name.
 * @param relativePath - path relative to the workspace directory.
 * @returns the bounded document text.
 * @throws when the path is outside the docs directory or unreadable.
 */
export async function readPanelDocument(
  root: string,
  settings: WorkbenchSettings,
  workspace: string,
  relativePath: string,
): Promise<PanelDocument> {
  const name = requireWorkspaceName(workspace)
  const normalized = String(relativePath).split('/').join(sep)
  if (normalized === '' || normalized.split(sep).includes('..') || !normalized.endsWith('.md')) {
    throw new Error('文档路径必须是 docs 目录下的 .md 文件')
  }
  if (!normalized.startsWith(`${settings.docsDir}${sep}`)) {
    throw new Error(`文档路径必须在 ${settings.docsDir}/ 下`)
  }
  const docsDir = join(root, name, settings.docsDir)
  if (!(await isDirectory(docsDir))) throw new Error(`文档目录不存在：${docsDir}`)
  const canonicalDocs = await canonicalPath(docsDir)
  const target = join(canonicalDocs, normalized.slice(settings.docsDir.length + 1))
  const canonicalTarget = await canonicalPath(target)
  const inside = relative(canonicalDocs, canonicalTarget)
  if (inside === '' || inside.startsWith('..') || inside.split(sep).includes('..')) {
    throw new Error('文档路径越界')
  }
  const info = await stat(canonicalTarget)
  if (!info.isFile()) throw new Error('文档路径不是普通文件')
  const truncated = info.size > MAX_DOCUMENT_BYTES
  const buffer = await readFile(canonicalTarget)
  const text = buffer.subarray(0, truncated ? MAX_DOCUMENT_BYTES : buffer.length).toString('utf8')
  return { path: normalized.split(sep).join('/'), text, bytes: info.size, truncated }
}

/**
 * List the checkouts the create form can offer.
 *
 * The project root's own checkouts come first. A plain folder that groups
 * several checkouts — `frontend-workspaces`, for example — is not a workspace
 * (it has no `FEATURE.md`) but its checkouts are still selectable. Nested
 * checkouts are resolved to the main checkout behind them, so creating a
 * worktree never starts from a linked worktree.
 * @param root - canonical project root.
 * @param settings - normalized plugin settings.
 * @param options - cancellation and timeout.
 * @returns repositories sorted by group, then name.
 */
export async function listLocalRepositories(
  root: string,
  settings: WorkbenchSettings,
  options: { signal?: AbortSignal; fetch?: boolean } = {},
): Promise<LocalRepository[]> {
  const gitOptions = { signal: options.signal, timeoutMs: settings.gitTimeoutMs }
  const found = new Map<string, LocalRepository>()
  const add = async (directory: string, group: string): Promise<void> => {
    if (await repositoryRoot(directory, gitOptions) !== await canonicalPath(directory)) return
    const worktrees = await worktreeEntries(directory, gitOptions)
    const main = worktrees[0]
    const source = main === undefined ? await canonicalPath(directory) : await canonicalPath(main.path)
    if (found.has(source)) return
    const remote = await git(['-C', source, 'remote', 'get-url', 'origin'], { ...gitOptions, allowFailure: true })
    const origin = remote.ok ? remote.stdout.trim() : ''
    // Trunk + drift: the create form shows them so a repository picked from the
    // list starts from the default branch, not whatever the checkout has now.
    if (options.fetch === true && origin !== '') {
      // A listing refresh must not stall on one slow remote.
      await git(['-C', source, 'fetch', '--prune', 'origin'], {
        ...gitOptions,
        timeoutMs: Math.max(settings.gitTimeoutMs, 15_000),
        allowFailure: true,
      })
    }
    const refs = await git(['-C', source, 'for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin'], {
      ...gitOptions,
      allowFailure: true,
    })
    const branches = refs.ok
      ? refs.stdout.split('\n').map(line => line.trim())
        .filter(line => line !== '' && line !== 'origin' && line !== 'origin/HEAD')
        : []
    const trunk = await defaultBranch(source, gitOptions)
    const head = await currentBranch(source, gitOptions)
    const dirty = await isDirty(source, gitOptions)
    let ahead: number | undefined
    let behind: number | undefined
    if (trunk !== undefined) {
      const counts = await git(['-C', source, 'rev-list', '--left-right', '--count', `HEAD...origin/${trunk}`], {
        ...gitOptions,
        allowFailure: true,
      })
      if (counts.ok) {
        const [left, right] = counts.stdout.trim().split(/\s+/u)
        const aheadValue = Number.parseInt(left ?? '', 10)
        const behindValue = Number.parseInt(right ?? '', 10)
        if (Number.isFinite(aheadValue)) ahead = aheadValue
        if (Number.isFinite(behindValue)) behind = behindValue
      }
    }
    found.set(source, {
      name: basename(source),
      path: source,
      origin,
      group,
      ...(trunk === undefined ? {} : { defaultBranch: trunk }),
      ...(head === undefined || head === '' ? {} : { currentBranch: head }),
      dirty,
      branches,
      ...(ahead === undefined ? {} : { ahead }),
      ...(behind === undefined ? {} : { behind }),
    })
  }
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  // Enumerate candidates cheaply, then inspect them a few at a time: every
  // repository costs several Git calls (and an optional fetch), so a serial walk
  // made opening this form slow on a machine with dozens of checkouts.
  const candidates: Array<{ directory: string, group: string }> = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const directory = join(root, entry.name)
    if (await isWorkspaceDirectory(directory)) continue
    const isRootCheckout = await repositoryRoot(directory, gitOptions) === await canonicalPath(directory)
    if (isRootCheckout) {
      candidates.push({ directory, group: '' })
      continue
    }
    // A plain folder of checkouts: offer its children, one level deep.
    let children
    try {
      children = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (!child.isDirectory() || child.name.startsWith('.')) continue
      candidates.push({ directory: join(directory, child.name), group: entry.name })
    }
  }
  await mapLimit(candidates, options.fetch === true ? 3 : 6, async (candidate) => {
    await add(candidate.directory, candidate.group)
  })
  return [...found.values()].sort((left, right) => (
    left.group === right.group
      ? left.name.localeCompare(right.name)
      : left.group.localeCompare(right.group)
  ))
}
