/**
 * Right-sidebar panel of the workspace workbench.
 *
 * It is a read-only view: workspaces, the branch of every repository worktree,
 * the documents grouped by purpose, and worktrees still parked in the project
 * root. Choosing a document loads its text into the same panel.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type {
  LocalRepository,
  PanelCompleteness,
  PanelDoc,
  PanelDocument,
  PanelLegacyScan,
  PanelWorkspace,
  PanelFeaturePulls,
  PanelPull,
  PanelPulls,
  PanelRepo,
  PanelSnapshot,
} from '../panel-types.js'
import { adoptIntoFeature, archiveSession, assignWorkspace, cleanupProjects, createSessionInWorkspace, fetchCompleteness, fetchLegacyBindings, fetchLegacyWorktrees, migrateSession, fetchCommitFiles, fetchCommitFilePatch, fetchHistory, fetchPrDiff, fetchPrPatch, fetchWorktreePatch, bindWorkspace, createWorkspace, deleteSingleWorktree, deleteWorktrees, eventsUrl, fetchBindings, fetchBranches, fetchDocument, fetchFeatures, fetchLocalRepositories, fetchOccupancy, fetchPulls, fetchSessions, fetchWorkspaceDetail, forgetWorktreeRecord, integrationAction, invalidateSharedReads, leaveWorkspace, referenceAction, releaseWorkspace, switchWorktree, unbindWorkspace , switchDevBranch } from './api.js'
import type { BindingEntry, BindingsSnapshot, BranchChoices, ChangeFile, CommitFile, CommitRow, HistoryPage, LegacyBinding, LiveSession, OccupiedSession, PrDiffFile, PrDiffSummary, SupersededSession } from './api.js'
import type { CreatedWorkspace } from './api.js'
import { ErrorBoundary } from './boundary.js'
import { ACCENT, buttonStyle, ghostButton, INPUT, MONO, primaryButton, sectionLabel, TOKEN } from './theme.js'
import type { ClientContext, ClientUiWorkspace } from './types.js'

/**
 * Last snapshots per (mode, session).
 *
 * A conversation View is unmounted when another tab is selected, so without a
 * module-level cache every switch back re-fetched and flashed 扫描中. Keep the
 * last render and refresh it silently behind it.
 */
const snapshotCache = new Map<string, { at: number, value: PanelSnapshot }>()
const pullsCache = new Map<string, { at: number, value: PanelPulls }>()
const bindingsCache = new Map<string, { at: number, value: BindingsSnapshot }>()

/**
 * A Workspace as the surface shows it.
 *
 * The list summary paints the header before any detail request; `repos`, `docs`,
 * and the Git state arrive later and fill in the open card only.
 */
type WorkspaceView = PanelWorkspace & {
  /** Repository count from the list, available before any detail request. */
  repoCount: number
  /** Distinct branches from the list, available before any detail request. */
  branches: string[]
  /** Whether the repository table and documents have arrived. */
  detailLoaded: boolean
  /** Why the detail read failed, when it did. */
  detailError?: string
  /** Basic information still missing; absent until the badge read answers. */
  completeness?: PanelCompleteness
}

/**
 * Local-storage key holding the Workspaces whose cards are open.
 *
 * The two tabs keep their own expansion. The management tab is a browsing
 * surface and starts collapsed; the Session tab opens the Workspace its Session
 * is bound to. One shared key meant opening a card in either tab forced the
 * same card open in the other.
 * @param mode - which tab is asking.
 * @returns the storage key for that tab.
 */
function expandedKey(mode: SurfaceMode): string {
  return `dsh-feature-workbench.expanded.${mode}`
}

/**
 * How long a list snapshot stays fresh for a remount or a visible tab.
 *
 * The Host caches a scan for 30 seconds too, so asking sooner would only return
 * the same value; a visible tab catches up once the window passes.
 */
const SNAPSHOT_TTL_MS = 30_000

/**
 * Read the Workspaces whose cards the user left open.
 * @param mode - which tab is asking.
 * @returns the names, or undefined when this browser has no preference yet.
 */
function readExpandedNames(mode: SurfaceMode): string[] | undefined {
  try {
    const raw = window.localStorage.getItem(expandedKey(mode))
    if (raw === null) return undefined
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : undefined
  } catch {
    return undefined
  }
}

/**
 * Remember which cards are open, so reopening the panel does not collapse the
 * Workspace the user was reading.
 * @param mode - which tab is writing.
 * @param names - open Workspace names.
 */
function writeExpandedNames(mode: SurfaceMode, names: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(expandedKey(mode), JSON.stringify([...names]))
  } catch {
    // A private window has no storage; the default expansion still works.
  }
}

/** Injected by the client build; lets the footer show which bundle is running. */
declare const __DSH_WORKBENCH_CLIENT_VERSION__: string


/** Tab kind of the PR review body. */
export const REVIEW_TAB_ID = 'dsh-feature-workbench-review'

/** What the review tab should show; set right before opening the tab. */
export interface ReviewTarget {
  sessionId?: string
  workspace: string
  slot: string
  base: string
  head: string
  state: string
  number: number
  title: string
  url: string
}

let reviewTarget: ReviewTarget | undefined
const reviewListeners = new Set<() => void>()

/**
 * Point the review tab at a PR and notify a mounted body.
 * @param target - the PR to review.
 */
export function openReviewTarget(target: ReviewTarget): void {
  reviewTarget = target
  for (const listener of reviewListeners) listener()
}

/** Whether a panel is wide enough to pin a file list beside the diff. */
function useWideLayout(ref: { current: HTMLElement | null }, threshold = 760): boolean {
  const [wide, setWide] = useState(false)
  useEffect(() => {
    const element = ref.current
    if (element === null) return
    const measure = (): void => {
      const width = element.getBoundingClientRect().width
      if (width > 0) setWide(width >= threshold)
    }
    measure()
    // The dock may attach the body before its pane receives its final width.
    const timers = [0, 120, 400].map(delay => setTimeout(measure, delay))
    window.addEventListener('resize', measure)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    return () => {
      for (const timer of timers) clearTimeout(timer)
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [ref, threshold])
  return wide
}

/** Cached diff data so returning to the review tab renders immediately. */
const reviewCache = new Map<string, {
  summary: PrDiffSummary
  patches: Map<string, { patch: string, tick: number }>
}>()

/** Per-PR view state so switching tabs does not lose the file or scroll position. */
interface ReviewViewState {
  selected?: string
  split?: boolean
  wrap?: boolean
  scrollTop?: number
  line?: number
}

const reviewViews = new Map<string, ReviewViewState>()

/**
 * Stable key of one PR review view.
 * @param target - the review target.
 * @returns the map key.
 */
function reviewKeyOf(target: ReviewTarget): string {
  return `${target.workspace}/${target.slot}/${target.base}...${target.head}`
}

/** Tab kind of the branch-history body. */
export const HISTORY_TAB_ID = 'dsh-feature-workbench-history'

/** What the history tab should show; set right before opening it. */
export interface HistoryTarget {
  sessionId?: string
  workspace: string
  slot: string
  title: string
}

let historyTarget: HistoryTarget | undefined
const historyListeners = new Set<() => void>()

/**
 * Point the history tab at a repository and notify a mounted body.
 * @param target - the repository to inspect.
 */
export function openHistoryTarget(target: HistoryTarget): void {
  historyTarget = target
  for (const listener of historyListeners) listener()
}

/** Read the current history target inside React. */
function useHistoryTarget(): HistoryTarget | undefined {
  return useSyncExternalStore(
    listener => {
      historyListeners.add(listener)
      return () => historyListeners.delete(listener)
    },
    () => historyTarget,
  )
}

/** Cached history pages and patches, keyed by repository and selection. */
const historyCache = new Map<string, { page: HistoryPage, limit: number }>()
const historyPatchCache = new Map<string, string>()

/** Subscribe to review-target changes. */
function subscribeReview(listener: () => void): () => void {
  reviewListeners.add(listener)
  return () => reviewListeners.delete(listener)
}

/** Read the current review target inside React. */
function useReviewTarget(): ReviewTarget | undefined {
  return useSyncExternalStore(subscribeReview, () => reviewTarget)
}

/** Base style of the panel column. */
const PANEL: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
  color: TOKEN.text,
  fontSize: 13,
  lineHeight: 1.5,
}

/** Header row style. */
const HEADER: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '10px 12px',
  borderBottom: `1px solid ${TOKEN.border}`,
  flex: 'none',
}

/** Sticky footer holding the primary action. */
const FOOTER: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  padding: '8px 12px',
  borderTop: `1px solid ${TOKEN.border}`,
  flex: 'none',
}

/** Scrollable content style. */
const CONTENT: CSSProperties = {
  flex: '1 1 auto',
  minHeight: 0,
  overflow: 'auto',
  padding: '10px 12px 16px',
}

/**
 * Read the Session currently shown by the right sidebar.
 * @param ctx - client plugin context.
 * @returns the mounted Session id, or undefined when none is shown.
 */
export function useSessionId(ctx: ClientContext): string | undefined {
  const mounted = ctx.sidebarRight?.mounted
  const subscribe = useCallback(
    (onChange: () => void) => (mounted === undefined ? () => {} : mounted.subscribe(onChange)),
    [mounted],
  )
  const snapshot = useCallback(() => (mounted === undefined ? undefined : mounted.getSnapshot()), [mounted])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/**
 * Show another Session in the main column.
 *
 * Session navigation belongs to the Host's `uiWorkspace`; when it is absent the
 * caller keeps its own wording instead of failing the action it already did.
 * @param ctx - client plugin context.
 * @param sessionId - Session to show.
 * @returns whether the UI switched.
 */
function openSession(ctx: ClientContext, sessionId: string): boolean {
  if (sessionId === '') return false
  let service: ClientUiWorkspace | undefined
  try {
    service = ctx.get?.('uiWorkspace') as ClientUiWorkspace | undefined
  } catch {
    service = undefined
  }
  if (service?.openSession === undefined) return false
  try {
    service.openSession(sessionId)
    return true
  } catch {
    return false
  }
}

/**
 * Group a workspace's documents for display.
 * @param docs - classified documents.
 * @returns fixed display groups.
 */
function groupDocs(docs: PanelDoc[]): {
  overview: PanelDoc[]
  prs: Array<{ pr: string; docs: PanelDoc[] }>
  bugs: PanelDoc[]
  notes: PanelDoc[]
} {
  const overview = docs.filter(doc => doc.kind === 'prd' || doc.kind === 'design')
  const bugs = docs.filter(doc => doc.kind === 'bug')
  const notes = docs.filter(doc => doc.kind === 'note')
  const byPr = new Map<string, PanelDoc[]>()
  for (const doc of docs) {
    if (doc.kind !== 'review' && doc.kind !== 'qa') continue
    const key = doc.pr ?? '?'
    const bucket = byPr.get(key)
    if (bucket === undefined) byPr.set(key, [doc])
    else bucket.push(doc)
  }
  const prs = [...byPr.entries()]
    .sort((left, right) => left[0].localeCompare(right[0], undefined, { numeric: true }))
    .map(([pr, list]) => ({
      pr,
      docs: list.sort((left, right) => (left.kind === right.kind ? left.path.localeCompare(right.path) : left.kind === 'review' ? -1 : 1)),
    }))
  return { overview, prs, bugs, notes }
}

/**
 * The directory a document is shown under.
 *
 * Review and QA files sit one folder per pull request, which would give every
 * PR its own heading; they are reported under the `pr` folder that holds them.
 * @param doc - one classified document.
 * @returns the containing directory, relative to the workspace, without a trailing separator.
 */
function docGroupDir(doc: PanelDoc): string {
  const cut = doc.path.lastIndexOf('/')
  if (cut < 0) return ''
  const dir = doc.path.slice(0, cut)
  const pr = /^(.*)\/pr\/[^/]+$/.exec(dir)
  return pr?.[1] === undefined ? dir : `${pr[1]}/pr`
}

/**
 * Group a workspace's documents by directory, shallowest first.
 *
 * The card shows one collapsed heading per directory with its document count;
 * a workspace with sixty notes should not paint sixty rows before the user asks
 * for them.
 * @param docs - classified documents.
 * @returns one group per directory, each with its documents.
 */
function groupDocsByDir(docs: PanelDoc[]): Array<{ dir: string; docs: PanelDoc[] }> {
  const byDir = new Map<string, PanelDoc[]>()
  for (const doc of docs) {
    const dir = docGroupDir(doc)
    const bucket = byDir.get(dir)
    if (bucket === undefined) byDir.set(dir, [doc])
    else bucket.push(doc)
  }
  return [...byDir.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([dir, list]) => ({ dir, docs: list.sort((left, right) => left.path.localeCompare(right.path)) }))
}

/** One collapsed directory of documents inside an open card. */
function DocDirGroup(props: {
  dir: string
  docs: PanelDoc[]
  onOpen: (doc: PanelDoc) => void
}) {
  const { dir, docs, onOpen } = props
  const [open, setOpen] = useState(false)
  const loose = useMemo(() => docs.filter(doc => doc.kind !== 'review' && doc.kind !== 'qa'), [docs])
  const prs = useMemo(() => groupDocs(docs).prs, [docs])
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(current => !current)}
        title={open ? '收起这一组文档' : '展开这一组文档'}
        style={{ ...ghostButton(), width: '100%', textAlign: 'left', display: 'flex', gap: 4 }}
      >
        <span style={{ flex: 'none' }}>{open ? '▾' : '▸'}</span>
        <span style={{ flex: '1 1 auto' }}>{dir === '' ? '根目录' : dir}</span>
        <span style={{ color: TOKEN.muted, flex: 'none' }}>{docs.length}</span>
      </button>
      {open && (
        <div>
          {loose.map(doc => (
            <DocRow key={doc.path} doc={doc} depth={1} onOpen={onOpen} />
          ))}
          {prs.map(group => (
            <div key={`pr-${group.pr}`}>
              <div style={{ color: TOKEN.muted, fontSize: 11, padding: '2px 6px' }}>PR {group.pr}</div>
              {group.docs.map(doc => (
                <DocRow key={doc.path} doc={doc} depth={2} label={doc.author ?? doc.label} onOpen={onOpen} />
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Turn an ISO timestamp into a local clock time.
 * @param iso - scan timestamp.
 * @returns `HH:MM:SS`, or an empty string when unparsable.
 */
function clockTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString()
}

/** One clickable document row. */
function DocRow(props: { doc: PanelDoc; depth?: number; label?: string; onOpen: (doc: PanelDoc) => void }) {
  const { doc, depth = 0, label, onOpen } = props
  const [hover, setHover] = useState(false)
  return (
    <button
      type="button"
      onClick={() => onOpen(doc)}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      title={doc.path}
      style={{
        display: 'flex',
        alignItems: 'baseline',
        gap: 8,
        width: '100%',
        textAlign: 'left',
        appearance: 'none',
        border: 'none',
        background: hover ? TOKEN.hover : 'transparent',
        color: TOKEN.text,
        borderRadius: 5,
        padding: `3px ${6 + depth * 14}px`,
        fontSize: 12,
        cursor: 'pointer',
      }}
    >
      <span style={{ flex: 'none', fontFamily: label === undefined ? undefined : MONO, fontSize: label === undefined ? undefined : 11 }}>
        {label ?? doc.label}
      </span>
      <span style={{ color: TOKEN.muted, fontFamily: MONO, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {doc.path}
      </span>
    </button>
  )
}

/**
 * Chinese label for a Gitee pull state.
 * @param state - API state value.
 * @returns a short badge label.
 */
function stateLabel(state: string): string {
  if (state === 'open' || state === 'progressing') return '进行中'
  if (state === 'merged') return '已合并'
  if (state === 'closed') return '已关闭'
  return state
}

/** One pull row: number, state, title, and how many documents mention it. */
/** Build the DSH Session file address for the native document preview. */
function sessionFileAddress(sessionId: string, path: string): string {
  const segments = path.replace(/\\/gu, '/').split('/').map(segment => encodeURIComponent(segment))
  return `dsh-resource://file/session/${encodeURIComponent(sessionId)}/${segments.join('/')}`
}

/** One rendered row of a unified or split comparison. */
type PatchRow =
  | { kind: 'meta', text: string }
  | { kind: 'hunk', text: string }
  | { kind: 'line', old?: { no?: number, text: string }, new?: { no?: number, text: string } }

/**
 * Turn a unified diff into rows, pairing removed and added lines for the split view.
 * @param patch - unified diff text.
 * @param split - whether to pair sides, or keep reading order.
 * @returns rows with old/new line numbers.
 */
function patchRows(patch: string, split: boolean): PatchRow[] {
  const rows: PatchRow[] = []
  let oldNo = 0
  let newNo = 0
  let removed: Array<{ no: number, text: string }> = []
  let added: Array<{ no: number, text: string }> = []
  const flush = (): void => {
    if (split) {
      while (removed.length > 0 || added.length > 0) {
        const left = removed.shift()
        const right = added.shift()
        rows.push({ kind: 'line', ...(left === undefined ? {} : { old: left }), ...(right === undefined ? {} : { new: right }) })
      }
      return
    }
    for (const line of removed) rows.push({ kind: 'line', old: line })
    for (const line of added) rows.push({ kind: 'line', new: line })
    removed = []
    added = []
  }
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      flush()
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line)
      if (match !== null) {
        oldNo = Number(match[1])
        newNo = Number(match[2])
      }
      rows.push({ kind: 'hunk', text: line })
      continue
    }
    if (
      line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('--- ')
      || line.startsWith('+++ ') || line.startsWith('new file') || line.startsWith('deleted file')
      || line.startsWith('similarity ') || line.startsWith('rename ') || line.startsWith('old mode')
      || line.startsWith('new mode') || line.startsWith('Binary files')
    ) {
      flush()
      rows.push({ kind: 'meta', text: line })
      continue
    }
    if (line.startsWith('-')) {
      removed.push({ no: oldNo, text: line })
      oldNo += 1
      continue
    }
    if (line.startsWith('+')) {
      added.push({ no: newNo, text: line })
      newNo += 1
      continue
    }
    flush()
    rows.push({ kind: 'line', old: { no: oldNo, text: line }, new: { no: newNo, text: line } })
    oldNo += 1
    newNo += 1
  }
  flush()
  return rows
}

/** One file row shown in a tree. */
interface TreeFile {
  path: string
  added: number
  deleted: number
  binary: boolean
}

/** One node of a rendered directory tree. */
interface TreeNode {
  name: string
  path: string
  children: TreeNode[]
  file?: TreeFile
}

/**
 * Build a nested directory tree from repository-relative paths.
 * @param files - files in path order.
 * @returns root nodes.
 */
function buildFileTree(files: TreeFile[]): TreeNode[] {
  const roots: TreeNode[] = []
  for (const file of files) {
    const segments = file.path.split('/')
    let level = roots
    let prefix = ''
    for (const [index, segment] of segments.entries()) {
      prefix = prefix === '' ? segment : `${prefix}/${segment}`
      const last = index === segments.length - 1
      let node = level.find(candidate => candidate.name === segment)
      if (node === undefined) {
        node = { name: segment, path: prefix, children: [] }
        level.push(node)
      }
      if (last) node.file = file
      level = node.children
    }
  }
  return roots
}

/**
 * Collapsible file tree for changed files.
 * @param props - files, selected path, and selection callback.
 * @returns the tree.
 */
function FileTree(props: { files: TreeFile[], selectedPath?: string, onSelect: (path: string) => void }): ReactNode {
  const { files, selectedPath, onSelect } = props
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const roots = useMemo(() => buildFileTree(files), [files])

  const renderNode = (node: TreeNode, depth: number): ReactNode => {
    const indent = depth * 12
    if (node.file !== undefined) {
      const file = node.file
      const active = selectedPath === file.path
      return (
        <button
          key={node.path}
          type="button"
          title={node.path}
          onClick={() => onSelect(file.path)}
          style={{
            appearance: 'none',
            border: 'none',
            background: active ? TOKEN.hover : 'transparent',
            borderRadius: 5,
            padding: '3px 6px',
            paddingLeft: indent + 18,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 11.5,
            cursor: 'pointer',
            textAlign: 'left',
            color: TOKEN.text,
            width: '100%',
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', fontFamily: MONO }}>
            {node.name}
          </span>
          <span style={{ flex: 'none', fontFamily: MONO, fontSize: 10.5, color: TOKEN.muted }}>
            {file.binary ? 'binary' : `+${file.added} −${file.deleted}`}
          </span>
        </button>
      )
    }
    const isCollapsed = collapsed.has(node.path)
    return (
      <div key={node.path}>
        <button
          type="button"
          title={node.path}
          onClick={() => setCollapsed((current) => {
            const next = new Set(current)
            if (next.has(node.path)) next.delete(node.path)
            else next.add(node.path)
            return next
          })}
          style={{
            appearance: 'none',
            border: 'none',
            background: 'transparent',
            borderRadius: 5,
            padding: '3px 6px',
            paddingLeft: indent + 2,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 11.5,
            cursor: 'pointer',
            textAlign: 'left',
            color: TOKEN.text,
            width: '100%',
          }}
        >
          <span style={{ flex: 'none', color: TOKEN.muted, width: 10 }}>{isCollapsed ? '▸' : '▾'}</span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', fontFamily: MONO, color: TOKEN.muted }}>
            {node.name}/
          </span>
        </button>
        {!isCollapsed && node.children.map(child => renderNode(child, depth + 1))}
      </div>
    )
  }

  return (
    <div style={{ display: 'grid', gap: 1, alignContent: 'start' }}>
      {roots.map(node => renderNode(node, 0))}
    </div>
  )
}

/** Colour of one diff line by its prefix. *//** Colour of one diff line by its prefix. */
function diffLineStyle(text: string): CSSProperties {
  const added = text.startsWith('+')
  const removed = text.startsWith('-')
  return {
    padding: '0 6px',
    color: added
      ? 'var(--dsw-alias-label-success, #1a7f37)'
      : removed
        ? 'var(--dsw-alias-label-danger, #b42318)'
        : TOKEN.text,
    background: added ? 'rgba(26,127,55,0.08)' : removed ? 'rgba(180,35,24,0.08)' : 'transparent',
  }
}

/**
 * Style for one side of a split diff line.
 *
 * The two sides sit in separate grid columns. Without clipping, a long line
 * painted with `pre` overflows its column and runs into the other side; the
 * wrap toggle still lets the reader see the whole line.
 * @param text - one diff line, including its +/- prefix.
 * @param wrap - whether the reader asked for wrapped lines.
 * @returns the cell style.
 */
function splitLineStyle(text: string, wrap: boolean): CSSProperties {
  return {
    whiteSpace: wrap ? 'pre-wrap' : 'pre',
    minWidth: 0,
    overflow: 'hidden',
    ...diffLineStyle(text),
  }
}

/** One line row of the rendered diff. */
type DiffLineRow = Extract<PatchRow, { kind: 'line' }>

/** A full-width meta/hunk row or a contiguous block of paired line rows. */
type SplitBlock =
  | { kind: 'lines', lines: DiffLineRow[] }
  | { kind: 'text', text: string, hunk: boolean }

/**
 * Group rendered rows into meta/hunk rows and contiguous line blocks.
 *
 * A block is the unit that gets the two independent side panes: everything
 * between two hunk headers belongs to the same block, so its rows stay aligned
 * in both panes.
 * @param rows - the rendered diff rows.
 * @returns the ordered blocks.
 */
function splitBlocks(rows: PatchRow[]): SplitBlock[] {
  const blocks: SplitBlock[] = []
  let lines: DiffLineRow[] = []
  const flush = (): void => {
    if (lines.length > 0) {
      blocks.push({ kind: 'lines', lines })
      lines = []
    }
  }
  for (const row of rows) {
    if (row.kind === 'line') {
      lines.push(row)
      continue
    }
    flush()
    blocks.push({ kind: 'text', text: row.text, hunk: row.kind === 'hunk' })
  }
  flush()
  return blocks
}

/**
 * Non-wrapping split lines: each side keeps its own line numbers and scrolls
 * its own text horizontally.
 *
 * Both sides therefore stay visible. Growing every row to the longest line
 * made the whole diff wider than the pane and pushed the new side off screen.
 * @param lines - paired old/new rows of one block.
 * @param clickedLine - currently selected logical line.
 * @param onLine - selects a line in both side rows.
 * @returns the two-pane block.
 */
function SplitLineBlock(props: {
  lines: DiffLineRow[]
  clickedLine?: number
  onLine: (line: number) => void
}): ReactNode {
  const { lines, clickedLine, onLine } = props
  const side = (which: 'old' | 'new'): ReactNode => (
    <div style={{ display: 'flex', minWidth: 0 }}>
      <div style={{ display: 'grid', flex: 'none', width: 44, alignContent: 'start' }}>
        {lines.map((row, index) => {
          const current = row.new?.no ?? row.old?.no
          const active = current !== undefined && clickedLine === current
          const number = which === 'old' ? row.old?.no : row.new?.no
          return (
            <div
              key={index}
              data-diff-line={which === 'old' ? current : undefined}
              onClick={() => { if (current !== undefined) onLine(current) }}
              style={{
                textAlign: 'right',
                paddingRight: 8,
                color: TOKEN.muted,
                userSelect: 'none',
                whiteSpace: 'pre',
                cursor: current === undefined ? 'default' : 'pointer',
                background: active ? 'rgba(47,85,232,0.12)' : 'transparent',
                boxShadow: active ? `inset 2px 0 0 ${ACCENT}` : 'none',
              }}
            >
              {number ?? ''}
            </div>
          )
        })}
      </div>
      <div style={{ flex: '1 1 auto', minWidth: 0, overflowX: 'auto' }}>
        <div style={{ width: 'max-content', minWidth: '100%' }}>
          {lines.map((row, index) => {
            const current = row.new?.no ?? row.old?.no
            const active = current !== undefined && clickedLine === current
            const text = which === 'old' ? row.old?.text ?? '' : row.new?.text ?? ''
            return (
              <div
                key={index}
                onClick={() => { if (current !== undefined) onLine(current) }}
                style={{
                  whiteSpace: 'pre',
                  cursor: current === undefined ? 'default' : 'pointer',
                  ...diffLineStyle(text),
                  ...(active ? { background: 'rgba(47,85,232,0.12)' } : {}),
                }}
              >
                {text}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', columnGap: 6, alignItems: 'start' }}>
      {side('old')}
      {side('new')}
    </div>
  )
}

/**
 * Full-width meta/hunk rows plus the two-pane line blocks of a non-wrapping
 * split diff.
 * @param rows - the rendered diff rows.
 * @param clickedLine - currently selected logical line.
 * @param onLine - selects a line in both side rows.
 * @returns the split diff body.
 */
function SplitDiffPanes(props: {
  rows: PatchRow[]
  clickedLine?: number
  onLine: (line: number) => void
}): ReactNode {
  const { rows, clickedLine, onLine } = props
  const gutter: CSSProperties = { flex: 'none', width: 44, textAlign: 'right', paddingRight: 8, color: TOKEN.muted, userSelect: 'none' }
  return (
    <>
      {splitBlocks(rows).map((block, index) => {
        if (block.kind === 'lines') {
          return <SplitLineBlock key={index} lines={block.lines} clickedLine={clickedLine} onLine={onLine} />
        }
        return (
          <div key={index} style={{ display: 'flex', whiteSpace: 'pre' }}>
            <span style={gutter} />
            <span style={gutter} />
            <span style={{ flex: '1 1 auto', color: TOKEN.muted, padding: block.hunk ? '2px 6px' : '0 6px' }}>{block.text}</span>
          </div>
        )
      })}
    </>
  )
}

/** Body of the right-sidebar review tab: local PR range, files, and comparison. */
export function ReviewBody(props: { ctx: ClientContext }): ReactNode {
  const { ctx } = props
  const target = useReviewTarget()
  const [summary, setSummary] = useState<PrDiffSummary>()
  const [selected, setSelected] = useState<string>()
  const [patch, setPatch] = useState<string>()
  const [error, setError] = useState<string>()
  const [patchError, setPatchError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [split, setSplit] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [tick, setTick] = useState(0)
  const [viewLine, setViewLine] = useState<number>()
  const [clickedLine, setClickedLine] = useState<number>()
  const diffRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const wide = useWideLayout(rootRef)
  const [layoutOverride, setLayoutOverride] = useState<boolean>()
  const pinned = layoutOverride ?? wide
  const pendingScroll = useRef<number | undefined>(undefined)
  const savedSelected = useRef<string | undefined>(undefined)
  const loadedTick = useRef(0)
  const [fileQuery, setFileQuery] = useState('')
  const [listWidth, setListWidth] = useState(240)
  const layoutRef = useRef<HTMLDivElement | null>(null)

  /** Drag the divider between the diff and the pinned file tree. */
  const startResize = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = listWidth
    const move = (moveEvent: MouseEvent): void => {
      const next = Math.min(460, Math.max(180, startWidth + (startX - moveEvent.clientX)))
      setListWidth(next)
    }
    const up = (): void => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }, [listWidth])

  /** Merge one partial view record for the current PR. */
  const saveView = useCallback((patch: Partial<ReviewViewState>): void => {
    if (target === undefined) return
    const key = reviewKeyOf(target)
    reviewViews.set(key, { ...reviewViews.get(key), ...patch })
  }, [target])

  useEffect(() => {
    if (target === undefined) {
      setSummary(undefined)
      return
    }
    let cancelled = false
    const key = reviewKeyOf(target)
    const saved = reviewViews.get(key)
    const cached = reviewCache.get(key)
    if (cached !== undefined && loadedTick.current === tick) {
      setSummary(cached.summary)
      const restoredCache = cached.summary.files.find(file => file.path === saved?.selected)
      const nextCache = restoredCache ?? cached.summary.files[0]
      setSelected(nextCache?.path)
      setBusy(false)
      setError(undefined)
      setPatch(undefined)
      setViewLine(undefined)
      setClickedLine(saved?.line)
      setSplit(saved?.split === true)
      setWrap(saved?.wrap === true)
      pendingScroll.current = saved?.scrollTop
      savedSelected.current = saved?.selected
      return
    }
    setBusy(true)
    setError(undefined)
    setSummary(undefined)
    setSelected(undefined)
    setPatch(undefined)
    setViewLine(undefined)
    setClickedLine(saved?.line)
    setSplit(saved?.split === true)
    setWrap(saved?.wrap === true)
    pendingScroll.current = saved?.scrollTop
    savedSelected.current = saved?.selected
    fetchPrDiff({
      workspace: target.workspace,
      slot: target.slot,
      base: target.base,
      head: target.head,
      state: target.state,
      number: target.number,
      ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
    }).then((value) => {
      if (cancelled) return
      reviewCache.set(key, { summary: value, patches: cached?.patches ?? new Map() })
      loadedTick.current = tick
      setSummary(value)
      const restored = value.files.find(file => file.path === savedSelected.current)
      const next = restored ?? value.files[0]
      if (next !== undefined) setSelected(next.path)
    }, (reason: unknown) => {
      if (cancelled) return
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => {
      if (!cancelled) setBusy(false)
    })
    return () => { cancelled = true }
  }, [target, tick])

  useEffect(() => {
    if (target === undefined || selected === undefined || summary === undefined) return
    let cancelled = false
    const key = reviewKeyOf(target)
    const cachedPatch = reviewCache.get(key)?.patches.get(selected)
    if (cachedPatch !== undefined && cachedPatch.tick === tick) {
      setPatch(cachedPatch.patch)
      setPatchError(undefined)
      return () => { cancelled = true }
    }
    setPatchError(undefined)
    fetchPrPatch({
      workspace: target.workspace,
      slot: target.slot,
      base: target.base,
      head: target.head,
      file: selected,
      ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
    }).then((value) => {
      if (cancelled) return
      const entry = reviewCache.get(key) ?? { summary, patches: new Map<string, { patch: string, tick: number }>() }
      entry.patches.set(selected, { patch: value.patch, tick })
      reviewCache.set(key, entry)
      setPatch(value.patch)
    }, (reason: unknown) => {
      if (!cancelled) setPatchError(reason instanceof Error ? reason.message : String(reason))
    })
    return () => { cancelled = true }
  }, [target, selected, summary, tick])

  useEffect(() => { saveView({ split }) }, [split, saveView])
  useEffect(() => { saveView({ wrap }) }, [wrap, saveView])

  const openFile = useCallback((path: string, line?: number): void => {
    if (target === undefined || target.sessionId === undefined || summary === undefined) return
    const absolute = `${summary.worktree}/${path}`
    try {
      ctx.sidebarRight?.openResource?.(
        sessionFileAddress(target.sessionId, absolute),
        line === undefined ? undefined : { params: { line } },
      )
    } catch {
      // Older clients without the resource surface keep the diff view only.
    }
  }, [ctx, target, summary])

  const trackScroll = useCallback((): void => {
    const container = diffRef.current
    if (container === null) return
    const top = container.getBoundingClientRect().top
    let current: number | undefined
    const elements = Array.from(container.querySelectorAll<HTMLElement>('[data-diff-line]'))
    for (const element of elements) {
      if (element.getBoundingClientRect().bottom > top + 2) {
        const value = Number(element.dataset.diffLine)
        if (Number.isFinite(value)) current = value
        break
      }
    }
    setViewLine(current)
    saveView({ scrollTop: top })
  }, [saveView])

  useEffect(() => {
    if (patch === undefined) return
    const container = diffRef.current
    if (container === null) return
    const top = pendingScroll.current
    pendingScroll.current = undefined
    if (top !== undefined) {
      requestAnimationFrame(() => {
        container.scrollTop = top
        trackScroll()
      })
    }
  }, [patch, trackScroll])


  if (target === undefined) {
    return (
      <div style={PANEL}>
        <div style={HEADER}><strong style={{ flex: '1 1 auto' }}>变更审查</strong></div>
        <div style={CONTENT}>
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7 }}>
            在工作台里点击一个 PR 行，即可在这里查看它相对目标分支的本地改动。
          </div>
        </div>
      </div>
    )
  }

  const files = summary?.files ?? []
  const current = files.find(file => file.path === selected)
  const chooseFile = (path: string): void => {
    pendingScroll.current = 0
    setClickedLine(undefined)
    saveView({ selected: path, scrollTop: 0, line: undefined })
    setSelected(path)
  }
  const renderFileButton = (file: PrDiffFile, label = file.path): ReactNode => (
    <button
      key={file.path}
      type="button"
      title={file.path}
      onClick={() => chooseFile(file.path)}
      style={{
        appearance: 'none',
        border: 'none',
        background: selected === file.path ? TOKEN.hover : 'transparent',
        borderRadius: 5,
        padding: '3px 6px',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        fontSize: 11.5,
        cursor: 'pointer',
        textAlign: 'left',
        color: TOKEN.text,
        width: '100%',
      }}
    >
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', fontFamily: MONO }}>
        {label}
      </span>
      <span style={{ flex: 'none', fontFamily: MONO, fontSize: 10.5, color: TOKEN.muted }}>
        {file.binary ? 'binary' : `+${file.added} −${file.deleted}`}
      </span>
    </button>
  )
  const rows = patch === undefined ? [] : patchRows(patch, split)
  const gutter: CSSProperties = { flex: 'none', width: 44, textAlign: 'right', paddingRight: 8, color: TOKEN.muted, userSelect: 'none' }
  return (
    <div ref={rootRef} style={PANEL}>
      <div style={HEADER}>
        <strong style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          #{target.number} {target.title}
        </strong>
        <button type="button" style={ghostButton()} disabled={busy} onClick={() => setTick(value => value + 1)}>
          {busy ? '读取中…' : '刷新'}
        </button>
      </div>
      {/* Fixed toolbar: file selector plus view controls, matching DSH's review header. */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        flexWrap: 'wrap',
        padding: '6px 12px',
        borderBottom: `1px solid ${TOKEN.border}`,
        flex: 'none',
      }}>
        <button
          type="button"
          style={ghostButton()}
          onClick={() => setLayoutOverride(!pinned)}
          title={pinned ? '把列表放到 diff 上方' : '把列表固定到右侧'}
        >
          {pinned ? '列表在上' : '列表在右'}
        </button>
        <button type="button" style={ghostButton(!split)} onClick={() => setSplit(false)} title="单列显示改动">统一</button>
        <button type="button" style={ghostButton(split)} onClick={() => setSplit(true)} title="左右并排显示改动">并排</button>
        <button type="button" style={ghostButton(wrap)} onClick={() => setWrap(value => !value)} title="长行自动换行">换行</button>
        {(clickedLine ?? viewLine) !== undefined && (
          <span style={{ color: TOKEN.muted, fontSize: 10.5, fontFamily: MONO }}>第 {clickedLine ?? viewLine} 行</span>
        )}
        <button
          type="button"
          style={ghostButton()}
          disabled={current === undefined || (clickedLine ?? viewLine) === undefined}
          onClick={() => { if (selected !== undefined) openFile(selected, clickedLine ?? viewLine) }}
          title="在已打开的文件预览里再次定位并高亮这一行（DSH 的高亮会淡出）"
        >
          高亮第 {clickedLine ?? viewLine ?? 'N'} 行
        </button>
        <button
          type="button"
          style={ghostButton()}
          disabled={current === undefined}
          onClick={() => { if (selected !== undefined) openFile(selected, clickedLine ?? viewLine) }}
          title="用 DSH 文件预览打开整个文件，并跳到当前查看的行"
        >
          打开整个文件
        </button>
      </div>
      <div style={{ padding: '4px 12px 0', fontFamily: MONO, fontSize: 10.5, color: TOKEN.muted, flex: 'none' }}>
        {summary === undefined ? `${target.base || 'origin/HEAD'}...${target.head || 'HEAD'}` : `${summary.baseRef}...${summary.headRef}`}
        {summary?.truncated === true ? ' · 已截断' : ''}
      </div>
      {summary?.note !== undefined && (
        <div style={{ padding: '2px 12px 0', color: TOKEN.muted, fontSize: 10.5, lineHeight: 1.6, flex: 'none' }}>{summary.note}</div>
      )}
      {error !== undefined && (
        <div style={{ color: TOKEN.danger, fontSize: 11.5, lineHeight: 1.7, padding: '4px 12px 0' }}>{error}</div>
      )}
      <div style={{ display: 'flex', flexDirection: pinned ? 'row' : 'column', flex: '1 1 auto', minHeight: 0, padding: '6px 12px 10px', gap: 8 }}>
        <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, minHeight: 0, gap: 6, order: pinned ? 1 : 2 }}>
        {patchError !== undefined && (
          <div style={{ color: TOKEN.danger, fontSize: 11.5, lineHeight: 1.7 }}>{patchError}</div>
        )}
        <div
          ref={diffRef}
          onScroll={trackScroll}
          style={{
            flex: '1 1 auto',
            minHeight: 0,
            overflow: 'auto',
            border: `1px solid ${TOKEN.border}`,
            borderRadius: 6,
            padding: '4px 0',
            fontFamily: MONO,
            fontSize: 11,
            lineHeight: 1.5,
            background: TOKEN.surface,
            whiteSpace: wrap ? 'pre-wrap' : 'pre',
            ...(split && !wrap ? { overflowX: 'hidden' } : {}),
          }}
        >
          {split && !wrap ? (
            <SplitDiffPanes
              rows={rows}
              clickedLine={clickedLine}
              onLine={(line) => {
                setClickedLine(line)
                saveView({ line })
              }}
            />
          ) : rows.map((row, index) => {
            if (row.kind === 'meta') {
              return (
                <div key={index} style={{ display: 'flex', whiteSpace: 'pre' }}>
                  <span style={gutter} />
                  <span style={gutter} />
                  <span style={{ flex: '1 1 auto', color: TOKEN.muted, padding: '0 6px' }}>{row.text}</span>
                </div>
              )
            }
            if (row.kind === 'hunk') {
              return (
                <div key={index} style={{ display: 'flex', whiteSpace: 'pre' }}>
                  <span style={gutter} />
                  <span style={gutter} />
                  <span style={{ flex: '1 1 auto', color: TOKEN.muted, padding: '2px 6px' }}>{row.text}</span>
                </div>
              )
            }
            if (!split) {
              const text = row.new?.text ?? row.old?.text ?? ''
              const line = row.new?.no ?? row.old?.no
              return (
                <div
                  key={index}
                  data-diff-line={line}
                  onClick={() => {
                    if (line === undefined) return
                    setClickedLine(line)
                    saveView({ line })
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    whiteSpace: wrap ? 'pre-wrap' : 'pre',
                    cursor: line === undefined ? 'default' : 'pointer',
                    background: line !== undefined && clickedLine === line ? 'rgba(47,85,232,0.12)' : 'transparent',
                    boxShadow: line !== undefined && clickedLine === line ? `inset 2px 0 0 ${ACCENT}` : 'none',
                  }}
                >
                  <span style={gutter}>{row.old?.no ?? ''}</span>
                  <span style={gutter}>{row.new?.no ?? ''}</span>
                  <span style={{ flex: '1 1 auto', padding: '0 6px', ...diffLineStyle(text) }}>{text}</span>
                </div>
              )
            }
            const oldLine = row.old?.no
            const newLine = row.new?.no
            return (
              <div
                key={index}
                data-diff-line={newLine ?? oldLine}
                onClick={() => {
                  const line = newLine ?? oldLine
                  if (line === undefined) return
                  setClickedLine(line)
                  saveView({ line })
                }}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '44px minmax(0,1fr) 44px minmax(0,1fr)',
                  columnGap: 6,
                  alignItems: 'start',
                  cursor: 'pointer',
                  background: (newLine ?? oldLine) !== undefined && clickedLine === (newLine ?? oldLine) ? 'rgba(47,85,232,0.12)' : 'transparent',
                  boxShadow: (newLine ?? oldLine) !== undefined && clickedLine === (newLine ?? oldLine) ? `inset 2px 0 0 ${ACCENT}` : 'none',
                }}
              >
                <span style={{ textAlign: 'right', paddingRight: 8, color: TOKEN.muted, userSelect: 'none' }}>{oldLine ?? ''}</span>
                <span style={splitLineStyle(row.old?.text ?? '', wrap)} title={row.old?.text ?? ''}>{row.old?.text ?? ''}</span>
                <span style={{ textAlign: 'right', paddingRight: 8, color: TOKEN.muted, userSelect: 'none' }}>{newLine ?? ''}</span>
                <span style={splitLineStyle(row.new?.text ?? '', wrap)} title={row.new?.text ?? ''}>{row.new?.text ?? ''}</span>
              </div>
            )
          })}
          {patch !== undefined && rows.length === 0 && (
            <div style={{ color: TOKEN.muted, padding: '0 8px' }}>没有可显示的 diff。</div>
          )}
        </div>
        </div>
        {pinned && (
          <div
            onMouseDown={startResize}
            title="拖动调整文件列表宽度"
            style={{ flex: 'none', width: 4, cursor: 'col-resize', alignSelf: 'stretch', borderRadius: 2, background: TOKEN.border, order: 2 }}
          />
        )}
        <div style={{
          width: pinned ? listWidth : undefined,
          flex: pinned ? 'none' : '0 0 auto',
          maxHeight: pinned ? undefined : 200,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          paddingLeft: 6,
          overflow: 'auto',
          order: pinned ? 3 : 1,
          ...(pinned ? {} : { borderBottom: `1px solid ${TOKEN.border}`, paddingBottom: 6 }),
        }}>
              <input
                type="text"
                value={fileQuery}
                placeholder="搜索文件…"
                onChange={event => setFileQuery(event.target.value)}
                style={{ ...INPUT, fontSize: 11.5, padding: '3px 7px', flex: 'none' }}
              />
              <FileTree
                files={files.filter(file => fileQuery.trim() === '' || file.path.toLowerCase().includes(fileQuery.trim().toLowerCase()))}
                selectedPath={selected}
                onSelect={chooseFile}
              />
              {files.length === 0 && (
                <div style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6 }}>
                  {summary?.note ?? '没有可显示的差异。'}
                </div>
              )}
            </div>
      </div>
    </div>
  )
}

/** Recent-commit rows; the selected row stays marked while its diff is open. */
function CommitList(props: {
  commits: CommitRow[]
  selectedSha?: string
  onSelect: (commit: CommitRow) => void
}): ReactNode {
  const { commits, selectedSha, onSelect } = props
  const activeRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedSha])
  return (
    <div style={{ display: 'grid', gap: 1, alignContent: 'start' }}>
      {commits.map(commit => {
        const when = commit.at === '' ? '' : new Date(commit.at).toLocaleString()
        const active = selectedSha === commit.sha
        return (
          <button
            key={commit.sha}
            type="button"
            ref={active ? activeRef : undefined}
            aria-current={active ? 'true' : undefined}
            onClick={() => onSelect(commit)}
            style={{
              appearance: 'none',
              border: 'none',
              background: active ? 'rgba(47,85,232,0.12)' : 'transparent',
              boxShadow: active ? `inset 2px 0 0 ${ACCENT}` : 'none',
              borderRadius: 5,
              padding: '3px 0',
              display: 'flex',
              alignItems: 'baseline',
              gap: 8,
              fontSize: 11.5,
              cursor: 'pointer',
              textAlign: 'left',
              color: TOKEN.text,
              width: '100%',
            }}
          >
            <span style={{ flex: 'none', fontFamily: MONO, color: TOKEN.muted }}>{commit.short}</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' }}>
              {commit.subject}
            </span>
            <span style={{ flex: 'none', fontSize: 10.5, color: TOKEN.muted }}>{commit.author} · {when}</span>
          </button>
        )
      })}
    </div>
  )
}

/** Body of the right-sidebar history tab: commits, working-tree groups, patches. */
export function HistoryBody(props: { ctx: ClientContext }): ReactNode {
  const { ctx } = props
  const target = useHistoryTarget()
  const [page, setPage] = useState<HistoryPage>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [selection, setSelection] = useState<{ kind: 'change', file: ChangeFile } | { kind: 'commit', commit: CommitRow }>()
  const [commitFiles, setCommitFiles] = useState<CommitFile[]>([])
  const [commitFile, setCommitFile] = useState<CommitFile>()
  const [patch, setPatch] = useState<string>()
  const [patchError, setPatchError] = useState<string>()
  const [wrap, setWrap] = useState(false)
  const [split, setSplit] = useState(false)
  const [clickedLine, setClickedLine] = useState<number>()
  const [viewLine, setViewLine] = useState<number>()
  const [tick, setTick] = useState(0)
  const [limit, setLimit] = useState(20)
  const diffRef = useRef<HTMLDivElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const wide = useWideLayout(rootRef)
  const [layoutOverride, setLayoutOverride] = useState<boolean>()
  const pinned = layoutOverride ?? wide
  const [listWidth, setListWidth] = useState(280)

  /** Drag the divider between the diff and the pinned list. */
  const startResize = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = listWidth
    const move = (moveEvent: MouseEvent): void => {
      setListWidth(Math.min(520, Math.max(200, startWidth + (startX - moveEvent.clientX))))
    }
    const up = (): void => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }, [listWidth])

  const cacheKey = target === undefined ? '' : `${target.workspace}/${target.slot}`

  // Opening another repository while a commit is selected would otherwise ask
  // the new worktree for the old commit id — a "bad object" no retry can fix.
  const shownTarget = useRef(cacheKey)
  if (shownTarget.current !== cacheKey) {
    shownTarget.current = cacheKey
    setSelection(undefined)
    setCommitFiles([])
    setCommitFile(undefined)
    setPatch(undefined)
    setPatchError(undefined)
  }

  useEffect(() => {
    if (target === undefined) {
      setPage(undefined)
      return
    }
    const cached = historyCache.get(cacheKey)
    // Only reuse a cached page when it already covers the requested page size;
    // otherwise 加载更多 would silently render the same list again.
    if (cached !== undefined && tick === 0 && cached.limit >= limit) {
      setPage(cached.page)
      setError(undefined)
      return
    }
    let cancelled = false
    setBusy(true)
    setError(undefined)
    fetchHistory({
      workspace: target.workspace,
      slot: target.slot,
      limit,
      ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
    }).then((value) => {
      if (cancelled) return
      historyCache.set(cacheKey, { page: value, limit })
      setPage(value)
    }, (reason: unknown) => {
      if (cancelled) return
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => {
      if (!cancelled) setBusy(false)
    })
    return () => { cancelled = true }
  }, [target, tick, limit, cacheKey])

  const selectionKey = selection === undefined ? '' : selection.kind === 'change'
    ? `${cacheKey}::${selection.file.group}:${selection.file.path}`
    : `${cacheKey}::commit:${selection.commit.sha}:${commitFile?.path ?? ''}`

  useEffect(() => {
    if (target === undefined || selection === undefined || selection.kind !== 'commit') {
      setCommitFiles([])
      setCommitFile(undefined)
      return
    }
    let cancelled = false
    fetchCommitFiles({
      workspace: target.workspace,
      slot: target.slot,
      rev: selection.commit.sha,
      ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
    }).then((value) => {
      if (cancelled) return
      setCommitFiles(value.files)
      setCommitFile(value.files[0])
    }, () => {
      if (!cancelled) setCommitFiles([])
    })
    return () => { cancelled = true }
  }, [target, selection])

  useEffect(() => {
    if (target === undefined || selection === undefined) {
      setPatch(undefined)
      return
    }
    if (selection.kind === 'commit' && commitFile === undefined) {
      setPatch(undefined)
      return
    }
    setClickedLine(undefined)
    setViewLine(undefined)
    const cached = historyPatchCache.get(selectionKey)
    if (cached !== undefined) {
      setPatch(cached)
      setPatchError(undefined)
      return
    }
    let cancelled = false
    setPatch(undefined)
    setPatchError(undefined)
    const request = selection.kind === 'change'
      ? fetchWorktreePatch({
        workspace: target.workspace,
        slot: target.slot,
        group: selection.file.group,
        file: selection.file.path,
        ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
      })
      : fetchCommitFilePatch({
        workspace: target.workspace,
        slot: target.slot,
        rev: selection.commit.sha,
        file: commitFile?.path ?? '',
        ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
      })
    request.then((value) => {
      if (cancelled) return
      if (value.binary === true) {
        setPatchError('二进制文件，无法显示文本 diff')
        return
      }
      historyPatchCache.set(selectionKey, value.patch)
      setPatch(value.patch)
    }, (reason: unknown) => {
      if (cancelled) return
      setPatchError(reason instanceof Error ? reason.message : String(reason))
    })
    return () => { cancelled = true }
  }, [target, selection, selectionKey, commitFile])

  const openWholeFile = useCallback((): void => {
    if (target === undefined || target.sessionId === undefined || page === undefined) return
    const path = selection === undefined
      ? undefined
      : selection.kind === 'change'
        ? selection.file.path
        : commitFile?.path
    if (path === undefined) return
    const absolute = `${page.worktree}/${path}`
    try {
      ctx.sidebarRight?.openResource?.(
        sessionFileAddress(target.sessionId, absolute),
        viewLine === undefined ? undefined : { params: { line: viewLine } },
      )
    } catch {
      // Older clients without the resource surface keep the diff view only.
    }
  }, [ctx, target, page, selection, commitFile, viewLine])

  useEffect(() => {
    const container = diffRef.current
    if (container === null) return
    const top = container.getBoundingClientRect().top
    let current: number | undefined
    const elements = Array.from(container.querySelectorAll<HTMLElement>('[data-diff-line]'))
    for (const element of elements) {
      if (element.getBoundingClientRect().bottom > top + 2) {
        const value = Number(element.dataset.diffLine)
        if (Number.isFinite(value)) current = value
        break
      }
    }
    setViewLine(current)
  }, [patch, clickedLine])

  if (target === undefined) {
    return (
      <div style={PANEL}>
        <div style={HEADER}><strong style={{ flex: '1 1 auto' }}>提交与改动</strong></div>
        <div style={CONTENT}>
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7 }}>
            在仓库行点击「提交与改动」，查看最近提交和未提交的改动。
          </div>
        </div>
      </div>
    )
  }

  const groups: ChangeFile['group'][] = ['staged', 'unstaged', 'untracked']
  const groupLabel: Record<ChangeFile['group'], string> = {
    staged: '已暂存',
    unstaged: '未暂存',
    untracked: '未跟踪',
  }
  const changes = page?.changes ?? []
  const rows = patch === undefined ? [] : patchRows(patch, split)
  const gutter: CSSProperties = { flex: 'none', width: 44, textAlign: 'right', paddingRight: 8, color: TOKEN.muted, userSelect: 'none' }
  return (
    <div ref={rootRef} style={PANEL}>
      <div style={HEADER}>
        <strong style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {target.title}
        </strong>
        <button type="button" style={ghostButton()} disabled={busy} onClick={() => setTick(value => value + 1)}>
          {busy ? '读取中…' : '刷新'}
        </button>
      </div>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap',
        padding: '6px 12px', borderBottom: `1px solid ${TOKEN.border}`, flex: 'none',
      }}>
        <span style={{ fontFamily: MONO, fontSize: 10.5, color: TOKEN.muted }}>
          {page === undefined ? '' : `${page.branch}${page.head === '' ? '' : ` @ ${page.head}`}`}
        </span>
        <span style={{ flex: '1 1 auto' }} />
        <button
          type="button"
          style={ghostButton()}
          onClick={() => setLayoutOverride(!pinned)}
          title={pinned ? '把列表放到 diff 上方' : '把列表固定到右侧'}
        >
          {pinned ? '列表在上' : '列表在右'}
        </button>
        <button type="button" style={ghostButton(!split)} onClick={() => setSplit(false)} title="单列显示改动">统一</button>
        <button type="button" style={ghostButton(split)} onClick={() => setSplit(true)} title="左右并排显示改动">并排</button>
        <button type="button" style={ghostButton(wrap)} onClick={() => setWrap(value => !value)} title="长行自动换行">换行</button>
        {(clickedLine ?? viewLine) !== undefined && (
          <span style={{ color: TOKEN.muted, fontSize: 10.5, fontFamily: MONO }}>第 {clickedLine ?? viewLine} 行</span>
        )}
        <button
          type="button"
          style={ghostButton()}
          disabled={viewLine === undefined}
          onClick={openWholeFile}
          title="在已打开的文件预览里再次定位并高亮这一行"
        >
          高亮第 {clickedLine ?? viewLine ?? 'N'} 行
        </button>
        <button
          type="button"
          style={ghostButton()}
          disabled={selection === undefined || (selection.kind === 'commit' && commitFile === undefined)}
          onClick={openWholeFile}
          title={selection?.kind === 'commit' ? '打开该文件在当前工作区的版本（不是提交快照）' : '用 DSH 文件预览打开整个文件'}
        >
          打开整个文件
        </button>
        {selection?.kind === 'commit' && (
          <button
            type="button"
            onClick={() => {
              setSelection(undefined)
              setCommitFiles([])
              setCommitFile(undefined)
              setPatch(undefined)
            }}
            style={{
              appearance: 'none',
              border: `1px solid ${ACCENT}`,
              background: 'rgba(47,85,232,0.12)',
              color: ACCENT,
              borderRadius: 6,
              padding: '3px 8px',
              cursor: 'pointer',
              fontSize: 11.5,
              fontWeight: 600,
            }}
          >
            ← 提交列表
          </button>
        )}
      </div>
      {error !== undefined && (
        <div style={{ color: TOKEN.danger, fontSize: 11.5, lineHeight: 1.7, padding: '4px 12px 0' }}>{error}</div>
      )}
      <div style={{ display: 'flex', flexDirection: pinned ? 'row' : 'column', flex: '1 1 auto', minHeight: 0, padding: '6px 12px 10px', gap: 8 }}>
        {pinned && (
          <div
            onMouseDown={startResize}
            title="拖动调整列表宽度"
            style={{ flex: 'none', width: 4, cursor: 'col-resize', alignSelf: 'stretch', borderRadius: 2, background: TOKEN.border, order: 2 }}
          />
        )}
        <div style={{
          display: 'grid',
          gap: 1,
          alignContent: 'start',
          maxHeight: pinned ? undefined : 260,
          overflow: 'auto',
          flex: '0 0 auto',
          order: pinned ? 3 : 1,
          ...(pinned ? { width: listWidth, flex: 'none', borderLeft: `1px solid ${TOKEN.border}`, paddingLeft: 8 } : {}),
        }}>
          {selection?.kind === 'commit' ? (
            <>
              {(page?.commits ?? []).length > 0 && (
                <div style={{ fontSize: 10.5, color: TOKEN.muted, padding: '2px 0' }}>最近提交</div>
              )}
              <div style={pinned ? { maxHeight: 220, overflow: 'auto' } : undefined}>
                <CommitList
                  commits={page?.commits ?? []}
                  selectedSha={selection.commit.sha}
                  onSelect={commit => setSelection({ kind: 'commit', commit })}
                />
              </div>
              {page?.hasMore === true && (
                <button type="button" style={ghostButton()} onClick={() => setLimit(value => value + 20)}>加载更多提交</button>
              )}
              <div style={{ borderTop: `1px solid ${TOKEN.border}`, margin: '4px 0' }} />
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ flex: '1 1 auto' }} />
                <span style={{ fontFamily: MONO, fontSize: 10.5, color: TOKEN.muted }}>{selection.commit.sha.slice(0, 8)}</span>
              </div>
              <div style={{ fontSize: 11.5, padding: '2px 0' }}>{selection.commit.subject}</div>
              <div style={{ fontSize: 10.5, color: TOKEN.muted, paddingBottom: 4 }}>
                {selection.commit.author}
                {selection.commit.at === '' ? '' : ` · ${new Date(selection.commit.at).toLocaleString()}`}
              </div>
              <div style={{ fontSize: 10.5, color: TOKEN.muted, padding: '4px 0 2px' }}>
                改动的文件 · {commitFiles.length}
              </div>
              <FileTree
                files={commitFiles}
                selectedPath={commitFile?.path}
                onSelect={(path) => {
                  const file = commitFiles.find(candidate => candidate.path === path)
                  if (file !== undefined) setCommitFile(file)
                }}
              />
              {commitFiles.length === 0 && (
                <div style={{ color: TOKEN.muted, fontSize: 11 }}>该提交没有列出的文件（或仍在读取）。</div>
              )}
            </>
          ) : (
            <>
              {changes.length > 0 && (
                <div style={{ fontSize: 10.5, color: TOKEN.muted, padding: '2px 0' }}>工作区改动 · {changes.length}</div>
              )}
              {groups.map(group => {
                const files = changes.filter(file => file.group === group)
                if (files.length === 0) return null
                return (
                  <div key={group}>
                    <div style={{ fontSize: 10.5, color: TOKEN.muted, padding: '2px 0' }}>{groupLabel[group]} · {files.length}</div>
                    <FileTree
                      files={files}
                      selectedPath={selection?.kind === 'change' && selection.file.group === group ? selection.file.path : undefined}
                      onSelect={(path) => {
                        const file = files.find(candidate => candidate.path === path)
                        if (file !== undefined) setSelection({ kind: 'change', file })
                      }}
                    />

                  </div>
                )
              })}
              {(page?.commits ?? []).length > 0 && (
                <div style={{ fontSize: 10.5, color: TOKEN.muted, padding: '4px 0 2px' }}>最近提交</div>
              )}
              <CommitList
                commits={page?.commits ?? []}
                onSelect={commit => setSelection({ kind: 'commit', commit })}
              />
              {page?.hasMore === true && (
                <button type="button" style={ghostButton()} onClick={() => setLimit(value => value + 20)}>加载更多提交</button>
              )}
              {page !== undefined && changes.length === 0 && (page.commits.length === 0) && (
                <div style={{ color: TOKEN.muted, fontSize: 11.5 }}>没有提交或未提交的改动。</div>
              )}
            </>
          )}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, minHeight: 0, gap: 6, order: pinned ? 1 : 2 }}>
        {patchError !== undefined && (
          <div style={{ color: TOKEN.danger, fontSize: 11.5, lineHeight: 1.7 }}>{patchError}</div>
        )}
        <div
          ref={diffRef}
          style={{
            flex: '1 1 auto', minHeight: 0, overflow: 'auto',
            border: `1px solid ${TOKEN.border}`, borderRadius: 6, padding: '4px 0',
            fontFamily: MONO, fontSize: 11, lineHeight: 1.5, background: TOKEN.surface,
            whiteSpace: wrap ? 'pre-wrap' : 'pre',
            ...(split && !wrap ? { overflowX: 'hidden' } : {}),
          }}
        >
          {split && !wrap ? (
            <SplitDiffPanes
              rows={rows}
              clickedLine={clickedLine}
              onLine={(line) => setClickedLine(line)}
            />
          ) : rows.map((row, index) => {
            if (row.kind === 'meta') {
              return (
                <div key={index} style={{ display: 'flex', whiteSpace: 'pre' }}>
                  <span style={gutter} />
                  <span style={gutter} />
                  <span style={{ flex: '1 1 auto', color: TOKEN.muted, padding: '0 6px' }}>{row.text}</span>
                </div>
              )
            }
            if (row.kind === 'hunk') {
              return (
                <div key={index} style={{ display: 'flex', whiteSpace: 'pre' }}>
                  <span style={gutter} />
                  <span style={gutter} />
                  <span style={{ flex: '1 1 auto', color: TOKEN.muted, padding: '2px 6px' }}>{row.text}</span>
                </div>
              )
            }
            if (split) {
              const oldLine = row.old?.no
              const newLine = row.new?.no
              const current = newLine ?? oldLine
              return (
                <div
                  key={index}
                  data-diff-line={current}
                  onClick={() => { if (current !== undefined) setClickedLine(current) }}
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '44px minmax(0,1fr) 44px minmax(0,1fr)',
                    columnGap: 6,
                    alignItems: 'start',
                    cursor: current === undefined ? 'default' : 'pointer',
                    background: current !== undefined && clickedLine === current ? 'rgba(47,85,232,0.12)' : 'transparent',
                    boxShadow: current !== undefined && clickedLine === current ? `inset 2px 0 0 ${ACCENT}` : 'none',
                  }}
                >
                  <span style={{ textAlign: 'right', paddingRight: 8, color: TOKEN.muted, userSelect: 'none' }}>{oldLine ?? ''}</span>
                  <span style={splitLineStyle(row.old?.text ?? '', wrap)} title={row.old?.text ?? ''}>{row.old?.text ?? ''}</span>
                  <span style={{ textAlign: 'right', paddingRight: 8, color: TOKEN.muted, userSelect: 'none' }}>{newLine ?? ''}</span>
                  <span style={splitLineStyle(row.new?.text ?? '', wrap)} title={row.new?.text ?? ''}>{row.new?.text ?? ''}</span>
                </div>
              )
            }
            const text = row.new?.text ?? row.old?.text ?? ''
            const line = row.new?.no ?? row.old?.no
            return (
              <div
                key={index}
                data-diff-line={line}
                onClick={() => { if (line !== undefined) setClickedLine(line) }}
                style={{
                  display: 'flex', alignItems: 'flex-start',
                  whiteSpace: wrap ? 'pre-wrap' : 'pre',
                  cursor: line === undefined ? 'default' : 'pointer',
                  background: line !== undefined && clickedLine === line ? 'rgba(47,85,232,0.12)' : 'transparent',
                  boxShadow: line !== undefined && clickedLine === line ? `inset 2px 0 0 ${ACCENT}` : 'none',
                }}
              >
                <span style={gutter}>{row.old?.no ?? ''}</span>
                <span style={gutter}>{row.new?.no ?? ''}</span>
                <span style={{ flex: '1 1 auto', padding: '0 6px', ...diffLineStyle(text) }}>{text}</span>
              </div>
            )
          })}
          {selection === undefined && (
            <div style={{ color: TOKEN.muted, padding: '0 8px' }}>选择一个提交或改动查看 diff。</div>
          )}
        </div>
        </div>
      </div>
    </div>
  )
}

function PullRow(props: {
  pull: PanelPull
  docs: number
  depth?: number
  onOpen?: () => void
  onMenu?: (event: { clientX: number, clientY: number }, url: string) => void
}) {
  const { pull, docs, depth = 0, onOpen, onMenu } = props
  const [hover, setHover] = useState(false)
  const row: CSSProperties = {
    display: 'flex',
    alignItems: 'baseline',
    gap: 6,
    padding: `2px ${6 + depth * 14}px`,
    borderRadius: 5,
    background: hover ? TOKEN.hover : 'transparent',
    fontSize: 11.5,
    minWidth: 0,
    color: TOKEN.text,
    textDecoration: 'none',
  }
  const content = (
    <>
      <span style={{ color: TOKEN.text, fontFamily: MONO, flex: 'none' }}>#{pull.number}</span>
      <span style={{ color: TOKEN.muted, flex: 'none' }}>{stateLabel(pull.state)}</span>
      <span
        title={pull.title}
        style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' }}
      >
        {pull.title}
      </span>
      {docs > 0 && <span style={{ color: TOKEN.muted, flex: 'none' }}>{docs} 篇记录</span>}
    </>
  )
  if (pull.url === '') {
    return <div style={row}>{content}</div>
  }
  return (
    <a
      href={pull.url}
      target="_blank"
      rel="noreferrer"
      title={`查看 PR #${pull.number} 的本地改动`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={(event) => {
        if (onOpen === undefined) return
        // Follow the app's link preference: DSH's in-app browser tab by default.
        event.preventDefault()
        onOpen()
      }}
      onContextMenu={(event) => {
        if (onMenu === undefined) return
        event.preventDefault()
        onMenu({ clientX: event.clientX, clientY: event.clientY }, pull.url)
      }}
      style={row}
    >
      {content}
    </a>
  )
}

/** Tree connector glyph for the first nesting level. */
function TreeGlyph(props: { last: boolean }): ReactNode {
  return (
    <span aria-hidden="true" style={{ color: TOKEN.muted, fontFamily: MONO, flex: 'none', width: 10, fontSize: 11 }}>
      {props.last ? '└' : '├'}
    </span>
  )
}

/**
 * Short label for a Session id, for inline "who is using this" hints.
 * @param id - Session id.
 * @returns a compact label.
 */
function shortSession(id: string): string {
  if (id === '') return '(未命名会话)'
  return id.length <= 12 ? id : `…${id.slice(-6)}`
}

/** One requirement's remembered worktrees. */
interface BindingGroup {
  workspace: string
  entries: BindingEntry[]
  active?: BindingEntry
}

/**
 * Collapse remembered worktree entries into one group per requirement.
 * @param entries - remembered entries, newest first.
 * @param activePath - currently active path, if any.
 * @returns one group per requirement.
 */
function groupBindingEntries(entries: BindingEntry[], activePath: string): BindingGroup[] {
  const map = new Map<string, BindingEntry[]>()
  for (const entry of entries) {
    const key = entry.workspace === '' ? entry.path : entry.workspace
    map.set(key, [...(map.get(key) ?? []), entry])
  }
  return [...map.entries()].map(([workspace, list]) => {
    const active = list.find(entry => entry.path === activePath || activePath.startsWith(`${entry.path}/`))
    return { workspace, entries: list, ...(active === undefined ? {} : { active }) }
  })
}

/** Compact list of the Worktrees a Session has bound, one row per requirement. */
function BindingSwitcher(props: {
  entries: BindingEntry[]
  activePath: string
  onSwitch: (path: string) => void
  onForget: (path: string) => void
}): ReactNode {
  const { entries, activePath, onSwitch, onForget } = props
  // Binding a single repository inside a requirement used to add one row per
  // repository, which made one requirement look like several bindings.
  const groups = useMemo(() => groupBindingEntries(entries, activePath), [entries, activePath])
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      {groups.map((group) => {
        const active = group.active
        const target = group.entries[0]
        return (
          <div
            key={group.workspace}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              minWidth: 0,
              border: `1px solid ${active === undefined ? TOKEN.border : ACCENT}`,
              borderRadius: 7,
              padding: '4px 8px',
              background: active === undefined ? 'transparent' : TOKEN.surface,
            }}
          >
            <span style={{ fontFamily: MONO, fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', minWidth: 0 }}>
              {group.workspace}
            </span>
            <span style={{ color: TOKEN.muted, fontSize: 10, flex: 'none' }}>
              {active === undefined
                ? `${group.entries.length} 个`
                : `当前${active.slot === '' ? '' : ` · ${active.slot}`}`}
            </span>
            {active !== undefined ? null : (
              <span style={{ display: 'flex', gap: 2, flex: 'none' }}>
                <button type="button" style={ghostButton()} onClick={() => onSwitch(target.path)}>切换</button>
                <button
                  type="button"
                  style={ghostButton()}
                  onClick={() => {
                    for (const entry of group.entries) onForget(entry.path)
                  }}
                >
                  移除记录
                </button>
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** One repository row: label, branch chip, actions, then its PRs. */
/** Human label of a release state. */
const RELEASE_TEXT: Record<string, string> = {
  direct: '直接发布',
  same: '无需合并',
  missing: '远端不存在',
  merged: '已合入',
  pending: '待合并',
}

function RepoRow(props: {
  repo: PanelRepo
  pulls?: PanelFeaturePulls['repos'][number]
  duplicate: boolean
  last: boolean
  onRemove: (slot: string) => void
  onConfigure?: () => void
  onRefreshRelease?: () => void
  /** Give a detached contract worktree its development branch. */
  onDevBranch?: () => void
  onOpenHistory?: () => void
  /** Switch the Session into this worktree. */
  onEnter?: () => void
  onOpenPull?: (pull: PanelPull) => void
  onPullMenu?: (event: { clientX: number, clientY: number }, url: string) => void
  docsOf: (pr: number) => number
}): ReactNode {
  const { repo, pulls, duplicate, last, onRemove, onConfigure, onRefreshRelease, onDevBranch, onOpenHistory, onEnter, onOpenPull, onPullMenu, docsOf } = props
  const [showDone, setShowDone] = useState(false)
  const [hover, setHover] = useState(false)
  const label = repo.repository ?? repo.name
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        borderRadius: 6,
        background: hover ? TOKEN.surface : 'transparent',
        padding: '4px',
        marginBottom: 2,
        transition: 'background 120ms',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, minWidth: 0, flexWrap: 'wrap', rowGap: 2 }}>
        <TreeGlyph last={last} />
        <span style={{ fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 120px', minWidth: 0 }}>
          {label}
        </span>
        {duplicate && (
          <span style={{ color: TOKEN.muted, fontSize: 10.5, flex: 'none' }} title="同仓多个 worktree 时的目录名">
            · {repo.name}
          </span>
        )}
        {repo.dirty && (
          <span
            title="有未提交改动"
            style={{ width: 6, height: 6, borderRadius: '50%', background: TOKEN.warning, display: 'inline-block', flex: 'none' }}
          />
        )}
        {repo.kind === 'contract' ? (
          <span
            title="契约仓库：改完自己提 PR、合并后打 tag，不参与本 Workspace 的集成发布"
            style={{ color: ACCENT, fontSize: 10, border: `1px solid ${ACCENT}`, borderRadius: 999, padding: '0 6px', flex: 'none' }}
          >
            契约
          </span>
        ) : repo.integrationBranch === undefined ? (
          <span title="未设置集成发布分支，直接用本分支发布" style={{ color: TOKEN.muted, fontSize: 10.5, flex: 'none' }}>
            直接发布
          </span>
        ) : (
          <span
            title={`集成发布分支：${repo.integrationBranch}`}
            style={{
              color: repo.release?.state === 'pending' ? TOKEN.danger : TOKEN.muted,
              fontSize: 10.5,
              flex: 'none',
              fontFamily: MONO,
            }}
          >
            集成发布：{repo.integrationBranch}
            {repo.release === undefined || repo.release.state === 'same'
              ? ''
              : ` · ${RELEASE_TEXT[repo.release.state] ?? repo.release.state}`}
            {repo.release?.ahead === undefined ? '' : `（领先 ${repo.release.ahead} / 落后 ${repo.release.behind ?? 0}）`}
          </span>
        )}
        <span style={{ display: 'flex', gap: 2, flex: 'none', opacity: hover ? 1 : 0.7, transition: 'opacity 120ms' }}>
          {onDevBranch !== undefined && repo.kind === 'contract' && repo.branch === '' && (
            <button
              type="button"
              style={ghostButton()}
              title="契约仓库现在是 detached；建一个短分支来改契约（改完提 PR、合并后打 tag）"
              onClick={() => onDevBranch()}
            >
              建开发分支
            </button>
          )}
          {onConfigure !== undefined && repo.kind !== 'contract' && (
            <button
              type="button"
              style={ghostButton()}
              title="设置或修改集成发布分支（共享 dev 环境用）；未设置时直接发布 feat 分支"
              onClick={() => onConfigure()}
            >
              {repo.integrationBranch === undefined ? '设置集成发布分支' : '修改集成发布分支'}
            </button>
          )}
          {repo.kind !== 'contract' && repo.integrationBranch !== undefined && onRefreshRelease !== undefined && (
            <button type="button" style={ghostButton()} title="fetch 远端集成发布分支并重算状态" onClick={() => onRefreshRelease()}>
              刷新
            </button>
          )}
          <button type="button" style={ghostButton()} title="移除这个 worktree（默认保留分支）" onClick={() => onRemove(repo.name)}>
            移除
          </button>
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 16, marginTop: 1, minWidth: 0, flexWrap: 'wrap', rowGap: 2 }}>
        {onOpenHistory === undefined ? (
          <span
            title={repo.branch === '' ? 'detached HEAD' : `分支 ${repo.branch}`}
            style={{
              fontFamily: MONO,
              fontSize: 10.5,
              color: TOKEN.muted,
              background: TOKEN.surface,
              borderRadius: 999,
              padding: '0 7px',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {repo.branch === '' ? '(detached)' : repo.branch}
          </span>
        ) : (
          <button
            type="button"
            title={`查看 ${repo.branch === '' ? 'HEAD' : repo.branch} 最近的提交与未提交改动`}
            onClick={() => onOpenHistory()}
            style={{
              appearance: 'none',
              border: 'none',
              fontFamily: MONO,
              fontSize: 10.5,
              color: TOKEN.muted,
              background: TOKEN.surface,
              borderRadius: 999,
              padding: '1px 8px',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              cursor: 'pointer',
            }}
          >
            {repo.branch === '' ? '(detached)' : repo.branch}
          </button>
        )}
        {(pulls?.pulls.length ?? 0) > 0 && (
          <span style={{ color: TOKEN.muted, fontSize: 10.5, flex: 'none' }}>{pulls?.pulls.length} PR</span>
        )}
      </div>
      {(pulls?.pulls.length ?? 0) > 0 || pulls?.error !== undefined ? (
        <div style={{ borderLeft: `1px solid ${TOKEN.border}`, marginLeft: 5, paddingLeft: 8, marginTop: 2 }}>
          {(pulls?.pulls ?? []).filter(pull => pull.state === 'open').map(pull => (
            <PullRow
              key={pull.number}
              pull={pull}
              docs={docsOf(pull.number)}
              depth={1}
              {...(onOpenPull === undefined ? {} : { onOpen: () => onOpenPull(pull) })}
              {...(onPullMenu === undefined ? {} : { onMenu: onPullMenu })}
            />
          ))}
          {(() => {
            const done = (pulls?.pulls ?? []).filter(pull => pull.state !== 'open')
            if (done.length === 0) return null
            return (
              <>
                <button
                  type="button"
                  style={{ ...ghostButton(), fontSize: 10.5, padding: '1px 6px' }}
                  onClick={() => setShowDone(current => !current)}
                >
                  {showDone ? '收起' : `已合并/已关闭 ${done.length} 个`}
                </button>
                {showDone && done.map(pull => (
                  <PullRow
              key={pull.number}
              pull={pull}
              docs={docsOf(pull.number)}
              depth={1}
              {...(onOpenPull === undefined ? {} : { onOpen: () => onOpenPull(pull) })}
              {...(onPullMenu === undefined ? {} : { onMenu: onPullMenu })}
            />
                ))}
              </>
            )
          })()}
          {pulls?.error !== undefined && (
            <div style={{ color: TOKEN.muted, fontSize: 11, padding: '1px 6px', lineHeight: 1.5 }}>{pulls.error}</div>
          )}
        </div>
      ) : null}
    </div>
  )
}

/** Flat menu entry with a hover highlight, used by the floating context menu. */
function MenuItem(props: { children: ReactNode; onSelect: () => void }): ReactNode {
  const { children, onSelect } = props
  const [hover, setHover] = useState(false)
  return (
    <button
      type="button"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={() => setHover(true)}
      onClick={onSelect}
      style={{
        appearance: 'none',
        border: 'none',
        background: hover ? TOKEN.hover : 'transparent',
        color: TOKEN.text,
        borderRadius: 6,
        padding: '5px 9px',
        fontSize: 11.5,
        lineHeight: 1.35,
        textAlign: 'left',
        width: '100%',
        cursor: 'pointer',
        transition: 'background 100ms',
      }}
    >
      {children}
    </button>
  )
}

/** One workspace node: repositories (with their PRs) then documents. */
function FeatureCard(props: {
  workspace: WorkspaceView
  nameOf?: (id: string) => string
  pulls?: PanelFeaturePulls
  badge?: string
  onOpen: (workspace: PanelWorkspace, doc: PanelDoc) => void
  onBind?: (path: string) => void
  onAdd?: () => void
  onAddReference?: () => void
  onDelete?: (mode: 'worktrees' | 'all' | 'single', slot?: string) => void
  onUnbind?: () => void
  /** Sessions available for the assign picker (management tab only). */
  sessions?: LiveSession[]
  /** Running Session that hosts this panel. */
  selfSessionId?: string
  /** Release every Session bound to this Workspace. */
  onRelease?: () => Promise<void>
  /** In-card action to make this Workspace active for the panel Session. */
  activate?: { label: string, onActivate: () => void }
  /** Leave the active directory while keeping the binding. */
  onLeave?: () => void
  /** Configure a repository's integration/release branch. */
  onConfigureBranch?: (repo: PanelRepo) => void
  /** Give a detached contract worktree its development branch. */
  onDevBranch?: (repo: PanelRepo) => void
  onRefreshReference?: (slot: string) => void
  onRefreshRelease?: (repo: PanelRepo) => void
  onOpenHistory?: (workspace: PanelWorkspace, repo: PanelRepo) => void
  onEnterRepo?: (workspace: PanelWorkspace, repo: PanelRepo) => void
  /** Create a new Session whose directory is this Workspace. */
  onNewSession?: () => void
  /** Migration offer when the bound Session still lives in the project root. */
  migrate?: { ownerTitle: string, onMigrate: () => void }
  onOpenPull?: (workspace: PanelWorkspace, repo: PanelRepo, pull: PanelPull) => void
  onPullMenu?: (event: { clientX: number, clientY: number }, url: string) => void
  onRemoveReference?: (slot: string) => void
  /** Inline warning shown above the card body (ownership mismatch). */
  warning?: string
  /** Switch to the Session that owns this Workspace. */
  openOwner?: { label: string, onOpen: () => void }
  onAssignSession?: (sessionId: string, takeover: boolean) => Promise<{ pending?: boolean } | void>
  /** Load the full Session list for the picker (the poll only keeps owners). */
  onRequestSessions?: () => void
  /** Whether the card body is open; the surface owns this so it can persist it. */
  open: boolean
  onToggleOpen: () => void
  /** Ask the Host for this card's detail again after a failed load. */
  onRetryDetail?: () => void
}) {
  const { workspace, pulls, badge, onOpen, onBind, onAdd, onAddReference, onDelete, onUnbind, sessions, onAssignSession, onRelease, activate, warning, openOwner, onLeave, onConfigureBranch, onDevBranch, onRefreshReference, onRemoveReference, onRefreshRelease, onOpenHistory, onEnterRepo, onNewSession, migrate, onOpenPull, onPullMenu, nameOf, selfSessionId, onRequestSessions, open, onToggleOpen, onRetryDetail } = props
  const sessionName = (id: string): string => nameOf?.(id) ?? '未命名会话'
  const ownerLabel = workspace.owner === undefined ? '未绑定' : `已绑定 · ${sessionName(workspace.owner)}`
  /** Sessions of the DSH project registered for this directory, when it has one. */
  const projectSessions = workspace.projectSessions ?? []
  const [confirmRelease, setConfirmRelease] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [removingSlot, setRemovingSlot] = useState<string>()
  const [assignOpen, setAssignOpen] = useState(false)
  const [assignValue, setAssignValue] = useState('')
  const [assignError, setAssignError] = useState<string>()
  const [assignTakeover, setAssignTakeover] = useState(false)
  const [assignDone, setAssignDone] = useState<string>()
  const [copiedPath, setCopiedPath] = useState(false)
  const indexDocs = useMemo(() => workspace.docs.filter(doc => doc.kind === 'index'), [workspace.docs])
  const docGroups = useMemo(
    () => groupDocsByDir(workspace.docs.filter(doc => doc.kind !== 'index')),
    [workspace.docs],
  )
  const docCountOf = useCallback((number: number): number => {
    const key = String(number)
    return workspace.docs.filter(doc => doc.pr === key).length
  }, [workspace.docs])
  const pullsByRepo = useMemo(() => {
    const map = new Map<string, PanelFeaturePulls['repos'][number]>()
    for (const repoPulls of pulls?.repos ?? []) map.set(repoPulls.repo, repoPulls)
    return map
  }, [pulls])
  const hasDocs = workspace.docs.length > 0
  /** The badge's item labels, joined once for the tooltip and the list below. */
  const missingLabels = (workspace.completeness?.missing ?? []).map(item => item.label).join('、')
  const duplicateRepos = new Set(
    workspace.repos
      .map(repo => repo.repository ?? repo.name)
      .filter((name, index, all) => all.indexOf(name) !== index),
  )
  const treeStyle: CSSProperties = {
    borderLeft: `1px solid ${TOKEN.border}`,
    marginLeft: 5,
    paddingLeft: 8,
    marginTop: 2,
  }
  return (
    <section style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 9, marginBottom: 10, overflow: 'hidden' }}>
      <div style={{
        display: 'grid',
        gap: 1,
        background: TOKEN.surface,
        padding: '7px 10px 6px',
        borderLeft: badge === undefined ? 'none' : `2px solid ${ACCENT}`,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <button
            type="button"
            onClick={() => onToggleOpen()}
            title={workspace.dir}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              flex: '1 1 auto',
              minWidth: 0,
              textAlign: 'left',
              appearance: 'none',
              border: 'none',
              background: 'transparent',
              color: TOKEN.text,
              padding: 0,
              cursor: 'pointer',
              font: 'inherit',
            }}
          >
            <span aria-hidden="true" style={{ color: TOKEN.muted, fontFamily: MONO, flex: 'none', fontSize: 11 }}>
              {open ? '▾' : '▸'}
            </span>
            <strong style={{
              fontFamily: MONO,
              fontSize: 12.5,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              minWidth: 0,
            }}>
              {workspace.name}
            </strong>
            {badge !== undefined && (
              <span style={{ color: ACCENT, fontSize: 10, border: `1px solid ${ACCENT}`, borderRadius: 999, padding: '0 6px', flex: 'none' }}>
                {badge}
              </span>
            )}
            {/* Read-only hint, never a control: interviews are started by an
                Agent turn, so a click here may only toggle the card. */}
            {workspace.completeness !== undefined && workspace.completeness.count > 0 && (
              <span
                title={missingLabels}
                style={{ color: TOKEN.muted, fontSize: 10, border: `1px solid ${TOKEN.border}`, borderRadius: 999, padding: '0 6px', flex: 'none' }}
              >
                基本信息 {workspace.completeness.count} 项待补
              </span>
            )}
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 18, minWidth: 0 }}>
          <span
            title={workspace.dir}
            style={{ fontFamily: MONO, fontSize: 10, color: TOKEN.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', minWidth: 0 }}
          >
            {workspace.dir}
          </span>
          <button
            type="button"
            style={ghostButton()}
            title="复制 Workspace 目录"
            onClick={() => {
              const write = navigator.clipboard?.writeText(workspace.dir)
              if (write === undefined) return
              write.then(() => {
                setCopiedPath(true)
                window.setTimeout(() => setCopiedPath(false), 1500)
              }, () => undefined)
            }}
          >
            {copiedPath ? '已复制' : '复制路径'}
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 18, flexWrap: 'wrap', rowGap: 2 }}>
          <span
            title={workspace.sessions === undefined || workspace.sessions.length === 0 ? undefined : `绑定：${workspace.sessions.map(sessionName).join('、')}`}
            style={{ color: TOKEN.muted, fontSize: 10.5, flex: '1 1 auto' }}
          >
            {/* The header is painted from the list, so it never depends on the
                detail: a collapsed card shows its branch and repository count
                immediately, and the document count joins once detail arrives. */}
            {workspace.repoCount} 仓库
            {workspace.branches.length === 0 ? '' : ` · ${workspace.branches.join('、')}`}
            {workspace.detailLoaded ? ` · ${workspace.docs.length} 文档` : ''}
            {' · '}{ownerLabel}
          </span>
          {workspace.completeness !== undefined && workspace.completeness.count > 0 && (
            <span
              title={missingLabels}
              style={{ color: TOKEN.muted, fontSize: 10.5, flexBasis: '100%', lineHeight: 1.7 }}
            >
              缺项：{missingLabels}
              {' · '}在会话里说「补全这个需求的基本信息」。
            </span>
          )}
          <span style={{ display: 'flex', gap: 2, flex: 'none' }}>
            {onUnbind !== undefined && badge !== undefined && (
              <button
                type="button"
                title="把本会话的工作目录切回项目根目录（不动任何文件）"
                onClick={() => onUnbind()}
                style={ghostButton()}
              >
                解绑
              </button>
            )}
            {badge === undefined && onBind !== undefined && (
              <button
                type="button"
                title="把本会话绑定到这个 Workspace"
                onClick={() => onBind(workspace.dir)}
                style={ghostButton()}
              >
                绑定
              </button>
            )}
            {openOwner !== undefined && (
              <button
                type="button"
                title={openOwner.label}
                onClick={() => openOwner.onOpen()}
                style={ghostButton()}
              >
                {openOwner.label}
              </button>
            )}
            {migrate !== undefined && (
              <button
                type="button"
                title={`绑定的会话「${migrate.ownerTitle || '未命名会话'}」创建目录仍是项目根；迁移会新建一个以这个 Workspace 为工作目录的会话，并带过去最近 3 轮摘要`}
                onClick={() => migrate.onMigrate()}
                style={ghostButton()}
              >
                迁移
              </button>
            )}
            {activate !== undefined && (
              <button
                type="button"
                title={activate.label}
                onClick={() => activate.onActivate()}
                style={ghostButton()}
              >
                {activate.label}
              </button>
            )}
            {onNewSession !== undefined && workspace.owner === undefined && (
              <button
                type="button"
                title="在这个 Workspace 里新建会话：工作目录就是它，左侧会归到这个项目下"
                onClick={() => onNewSession()}
                style={ghostButton()}
              >
                新建会话
              </button>
            )}
            {onAssignSession !== undefined && workspace.owner === undefined && projectSessions.length > 0 && (
              <button
                type="button"
                title="把这个 Workspace 绑定到它 DSH 项目里的某个会话"
                onClick={() => {
                  if (!assignOpen) onRequestSessions?.()
                  setAssignOpen(current => !current)
                  setAssignError(undefined)
                  setAssignValue('')
                  setAssignTakeover(false)
                }}
                style={ghostButton()}
              >
                {assignOpen ? '收起' : '绑定到会话'}
              </button>
            )}
            {onAssignSession !== undefined && workspace.owner !== undefined && projectSessions.length > 0 && (
              <button
                type="button"
                title="把这个 Workspace 交给它 DSH 项目里的另一个会话（原会话会自动解绑）"
                onClick={() => {
                  if (!assignOpen) onRequestSessions?.()
                  setAssignOpen(current => !current)
                  setAssignError(undefined)
                  setAssignValue(workspace.owner ?? '')
                  setAssignTakeover(false)
                }}
                style={ghostButton()}
              >
                {assignOpen ? '收起' : '切换会话'}
              </button>
            )}
            {onLeave !== undefined && (
              <button
                type="button"
                title="取消激活：把工作目录移回项目根目录，但保留这个 Workspace 的归属，之后可再激活"
                onClick={() => onLeave()}
                style={ghostButton()}
              >
                取消激活
              </button>
            )}
            {onRelease !== undefined && workspace.owner !== undefined && (
              <button
                type="button"
                title="解除这个 Workspace 与会话的绑定"
                onClick={() => {
                  if (!confirmRelease) {
                    setConfirmRelease(true)
                    return
                  }
                  setConfirmRelease(false)
                  void onRelease()
                }}
                style={ghostButton()}
              >
                {confirmRelease ? '确认解绑' : '解绑'}
              </button>
            )}
            {onDelete !== undefined && (
              <button
                type="button"
                title="删除这个 Workspace"
                onClick={() => setConfirming(current => !current)}
                style={ghostButton()}
              >
                删除
              </button>
            )}
          </span>
        </div>
        {warning !== undefined && (
          <div style={{ color: TOKEN.danger, fontSize: 10.5, lineHeight: 1.6, paddingLeft: 18 }}>{warning}</div>
        )}
      </div>
      {assignDone !== undefined && (
        <div style={{ padding: '4px 10px', color: TOKEN.muted, fontSize: 11 }}>{assignDone}</div>
      )}
      {assignOpen && onAssignSession !== undefined && (
        <div style={{ borderTop: `1px solid ${TOKEN.border}`, background: TOKEN.surface, padding: '8px 10px', display: 'grid', gap: 6 }}>
          <div style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6 }}>
            {workspace.owner === undefined
              ? `选一个会话，把 ${workspace.name} 的工作目录切过去。`
              : `${workspace.name} 当前绑定在「${sessionName(workspace.owner)}」。选另一个会话后，原会话会自动解绑，工作目录回到项目根目录。`}
            {projectSessions.length > 0
              ? ` 这个目录已经是 DSH 项目，只能绑它里面的 ${projectSessions.length} 个会话。`
              : ' 这个目录还不是 DSH 项目，直接「新建会话」最干净。'}
          </div>
          <SearchSelect
            value={assignValue}
            // A Workspace path is a project path. DSH refuses to attach a Session
            // whose stored header names another directory, so the project's own
            // Sessions are the only ones that can be bound here.
            options={projectSessions.map(id => ({
              value: id,
              label: sessionName(id),
              hint: sessions?.find(row => row.id === id)?.live === false ? '未运行，选中后待生效' : id,
            }))}
            placeholder="搜索会话名…"
            searchPlaceholder="搜索会话名…"
            inline
            onChange={(value) => {
              setAssignValue(value)
              setAssignError(undefined)
              setAssignTakeover(false)
            }}
          />
          {assignError !== undefined && <div style={{ color: TOKEN.danger, fontSize: 11 }}>{assignError}</div>}
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              style={primaryButton(assignValue === '')}
              disabled={assignValue === ''}
              onClick={() => {
                void (async () => {
                  try {
                    const result = await onAssignSession(assignValue, workspace.owner !== undefined || assignTakeover)
                    setAssignOpen(false)
                    setAssignValue('')
                    if (result !== undefined && result.pending === true) {
                      setAssignDone('已记录：该会话下次打开后，在工作台里点「切换到这个 Workspace」即可进入')
                    }
                  } catch (reason) {
                    const message = reason instanceof Error ? reason.message : String(reason)
                    setAssignError(message)
                    setAssignTakeover(message.includes('接管'))
                  }
                })()
              }}
            >
              {workspace.owner !== undefined ? '切换并解绑原会话' : '绑定'}
            </button>
          </div>
        </div>
      )}
      {removingSlot !== undefined && (
        <div style={{ padding: '8px 10px', fontSize: 11.5 }}>
          移除 {removingSlot} 的工作树目录？分支和 docs 保留，有未提交改动会拒绝。
          <button type="button" style={buttonStyle()} onClick={() => { onDelete?.('single', removingSlot); setRemovingSlot(undefined) }}>确认移除</button>
          <button type="button" style={buttonStyle()} onClick={() => setRemovingSlot(undefined)}>取消</button>
        </div>
      )}
      {confirming && (
        <div style={{ borderTop: `1px solid ${TOKEN.border}`, background: TOKEN.surface, padding: '6px 10px', fontSize: 11.5 }}>
          <div>删除 <code style={{ fontFamily: MONO }}>{workspace.name}</code>？未提交改动会被拒绝，分支默认保留。</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <button
              type="button"
              style={buttonStyle()}
              onClick={() => {
                setConfirming(false)
                onDelete?.('worktrees')
              }}
            >
              移除工作树（保留 docs）
            </button>
            <button
              type="button"
              style={buttonStyle()}
              onClick={() => {
                setConfirming(false)
                onDelete?.('all')
              }}
            >
              全部删除
            </button>
            <button type="button" style={buttonStyle()} onClick={() => setConfirming(false)}>取消</button>
          </div>
        </div>
      )}
      {open && (
        <div style={{ padding: '4px 10px 8px' }}>
          {!workspace.detailLoaded && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: workspace.detailError === undefined ? TOKEN.muted : TOKEN.danger, fontSize: 11.5, lineHeight: 1.7, padding: '2px 0 4px' }}>
              <span>{workspace.detailError === undefined ? '正在加载仓库与文档…' : `加载失败：${workspace.detailError}`}</span>
              {workspace.detailError !== undefined && onRetryDetail !== undefined && (
                <button type="button" style={ghostButton()} onClick={() => onRetryDetail()}>重试</button>
              )}
            </div>
          )}
          {workspace.detailLoaded && workspace.repos.length > 0 && (
            <>
              {sectionLabel(`仓库 · ${workspace.repos.length}`)}
              {workspace.repos.map((repo, index) => (
                <RepoRow
                  key={repo.path}
                  repo={repo}
                  pulls={pullsByRepo.get(repo.name)}
                  duplicate={duplicateRepos.has(repo.repository ?? repo.name)}
                  last={index === workspace.repos.length - 1 && !hasDocs}
                  onRemove={setRemovingSlot}
                  onConfigure={onConfigureBranch === undefined ? undefined : () => onConfigureBranch(repo)}
                  onDevBranch={onDevBranch === undefined ? undefined : () => onDevBranch(repo)}
                  onRefreshRelease={onRefreshRelease === undefined ? undefined : () => onRefreshRelease(repo)}
                  onOpenHistory={onOpenHistory === undefined ? undefined : () => onOpenHistory(workspace, repo)}
                  onEnter={onEnterRepo === undefined ? undefined : () => onEnterRepo(workspace, repo)}
                  onOpenPull={onOpenPull === undefined ? undefined : pull => onOpenPull(workspace, repo, pull)}
                  onPullMenu={onPullMenu}
                  docsOf={docCountOf}
                />
              ))}
            </>
          )}
          {workspace.detailLoaded && (workspace.references?.length ?? 0) > 0 && (
            <>
              {sectionLabel(`参考仓库 · ${workspace.references?.length ?? 0}（只读）`)}
              <div style={{ display: 'grid', gap: 2 }}>
                {(workspace.references ?? []).map(reference => (
                  <div key={reference.slot} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, padding: '2px 6px 2px 14px' }}>
                    <span style={{ fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' }}>
                      {reference.slot}
                    </span>
                    <span style={{ fontFamily: MONO, color: TOKEN.muted, fontSize: 10.5 }}>
                      {reference.branch}{reference.head === undefined ? '' : ` @ ${reference.head}`}
                    </span>
                    <button type="button" style={ghostButton()} onClick={() => onRefreshReference?.(reference.slot)}>刷新</button>
                    <button type="button" style={ghostButton()} onClick={() => onRemoveReference?.(reference.slot)}>移除</button>
                  </div>
                ))}
              </div>
            </>
          )}
          {workspace.detailLoaded && (onAdd !== undefined || onAddReference !== undefined) && (
            <div style={{ display: 'flex', gap: 2, padding: '6px 2px 2px', alignItems: 'center' }}>
              {onAdd !== undefined && (
                <button
                  type="button"
                  style={ghostButton()}
                  title="添加开发仓库（Git worktree）"
                  onClick={() => onAdd()}
                >
                  ＋ 添加开发仓库
                </button>
              )}
              {onAddReference !== undefined && (
                <button
                  type="button"
                  style={ghostButton()}
                  title="添加只读参考仓库（同一个表单，参考仓库在下方）"
                  onClick={() => onAddReference()}
                >
                  ＋ 添加参考仓库
                </button>
              )}
            </div>
          )}
          {workspace.detailLoaded && hasDocs && (
            <>
              {sectionLabel(`文档 · ${workspace.docs.length}`)}
              <div style={treeStyle}>
                {indexDocs.map(doc => (
                  <DocRow key={doc.path} doc={doc} onOpen={row => onOpen(workspace, row)} />
                ))}
                {docGroups.map(group => (
                  <DocDirGroup
                    key={group.dir}
                    dir={group.dir}
                    docs={group.docs}
                    onOpen={row => onOpen(workspace, row)}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}

/** Document reader shown inside the panel. */
function DocumentView(props: {
  workspace: string
  doc: PanelDocument
  onBack: () => void
}) {
  const { workspace, doc, onBack } = props
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string>()
  const copy = () => {
    const write = navigator.clipboard?.writeText(`${workspace}/${doc.path}`)
    if (write === undefined) {
      setError('当前环境不支持复制')
      return
    }
    write.then(() => {
      setCopied(true)
      setError(undefined)
      window.setTimeout(() => setCopied(false), 1500)
    }, (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: `1px solid ${TOKEN.border}`, flex: 'none' }}>
        <button type="button" onClick={onBack} style={buttonStyle()}>← 返回</button>
        <span style={{ fontFamily: MONO, fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' }} title={`${workspace}/${doc.path}`}>
          {doc.path}
        </span>
        <button type="button" onClick={copy} style={buttonStyle(copied)}>{copied ? '已复制' : '复制路径'}</button>
      </div>
      <div style={{ color: TOKEN.muted, fontSize: 11, padding: '6px 12px 0', flex: 'none' }}>
        {workspace} · {Math.max(1, Math.round(doc.bytes / 1024))} KB{doc.truncated ? ' · 已截断（仅显示前 512 KB）' : ''}
        {error === undefined ? '' : ` · ${error}`}
      </div>
      <div style={{ ...CONTENT, paddingTop: 6 }}>
        <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: MONO, fontSize: 12, lineHeight: 1.6 }}>
          {doc.text}
        </pre>
      </div>
    </div>
  )
}

/** One option of the branch combobox. */
interface BranchOption {
  value: string
  label: string
  hint?: string
}

/** Preview of the branch the Host will create when none is chosen. */
function previewBranch(workspace: string): string {
  const match = /^([A-Za-z]+)[-_](.+)$/u.exec(workspace.trim())
  const kinds: Record<string, string> = {
    feat: 'feat', workspace: 'feat', fix: 'fix', bug: 'fix', hotfix: 'fix',
    chore: 'chore', refactor: 'refactor', docs: 'docs',
  }
  if (match !== null && kinds[match[1].toLowerCase()] !== undefined) return `${kinds[match[1].toLowerCase()]}/${match[2]}`
  return workspace.trim() === '' ? 'feat/<需求>' : `feat/${workspace.trim()}`
}

/**
 * Searchable branch picker with an inline option list.
 *
 * The list expands inside the card instead of floating: an overlay needs an
 * opaque colour, and the theme only exposes translucent layers, so an overlay
 * would either be unreadable or fight the theme in light mode.
 */
function BranchPicker(props: {
  value: string
  options: BranchOption[]
  placeholder: string
  autoFocus?: boolean
  onChange: (value: string) => void
}): ReactNode {
  const { value, options, placeholder, autoFocus = false, onChange } = props
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!autoFocus) return
    setQuery(value)
    setOpen(true)
    inputRef.current?.focus()
    // Opening once per request; the value at mount is what the user wants to see.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus])
  const filtered = options.filter(option => query === ''
    || `${option.label} ${option.hint ?? ''}`.toLowerCase().includes(query.toLowerCase()))
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <input
        ref={inputRef}
        type="text"
        value={open ? query : value}
        placeholder={placeholder}
        onFocus={() => {
          setQuery(value)
          setOpen(true)
        }}
        onChange={(event) => {
          setQuery(event.target.value)
          setOpen(true)
        }}
        onBlur={() => {
          window.setTimeout(() => {
            setOpen(false)
            if (query.trim() !== value) onChange(query.trim())
            setQuery('')
          }, 120)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            onChange(query.trim())
            setOpen(false)
            setQuery('')
          }
          if (event.key === 'Escape') {
            setOpen(false)
            setQuery('')
          }
        }}
        style={{ ...INPUT, fontSize: 11.5, fontFamily: MONO, padding: '3px 7px' }}
      />
      {open && (
        <div style={{
          display: 'grid',
          gap: 1,
          maxHeight: 170,
          overflow: 'auto',
          border: `1px solid ${TOKEN.border}`,
          borderRadius: 6,
          padding: 3,
        }}>
          {filtered.length === 0 && (
            <div style={{ color: TOKEN.muted, fontSize: 10.5, padding: '2px 6px' }}>
              没有匹配的分支，回车使用输入值
            </div>
          )}
          {filtered.slice(0, 80).map(option => (
            <button
              key={option.value}
              type="button"
              onMouseDown={(event) => {
                event.preventDefault()
                onChange(option.value)
                setOpen(false)
                setQuery('')
              }}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                gap: 8,
                appearance: 'none',
                border: 'none',
                borderRadius: 4,
                background: option.value === value ? TOKEN.hover : 'transparent',
                color: TOKEN.text,
                padding: '3px 6px',
                fontSize: 11.5,
                textAlign: 'left',
                cursor: 'pointer',
              }}
            >
              <span style={{ fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {option.label}
              </span>
              {option.hint !== undefined && (
                <span style={{ color: TOKEN.muted, fontSize: 10, flex: 'none' }}>{option.hint}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Searchable dropdown that only commits a value from the list.
 *
 * The create form uses it for the base branch: typing filters, but blur never
 * writes a half-typed name back (that used to leave the form in a broken state).
 */
function SearchSelect(props: {
  value: string
  options: BranchOption[]
  placeholder: string
  searchPlaceholder?: string
  /** Render the list in flow instead of an overlay (inside cards). */
  inline?: boolean
  disabled?: boolean
  onChange: (value: string) => void
}): ReactNode {
  const { value, options, placeholder, searchPlaceholder = '搜索分支…', inline = false, disabled = false, onChange } = props
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const chosen = options.find(option => option.value === value)
  const filtered = options.filter(option => query === ''
    || `${option.label} ${option.hint ?? ''}`.toLowerCase().includes(query.toLowerCase()))
  return (
    <div style={{ position: 'relative', display: 'grid', gap: 4 }}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          setQuery('')
          setOpen(current => !current)
        }}
        style={{
          ...INPUT,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          textAlign: 'left',
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.6 : 1,
        }}
      >
        <span style={{ fontFamily: MONO, fontSize: 11.5, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {chosen?.label ?? (value === '' ? placeholder : value)}
        </span>
        {chosen?.hint !== undefined && (
          <span style={{ color: TOKEN.muted, fontSize: 10, flex: 'none' }}>{chosen.hint}</span>
        )}
        <span style={{ color: TOKEN.muted, fontSize: 10, flex: 'none' }}>▾</span>
      </button>
      {open && (
        <div style={{
          ...(inline
            ? { position: 'static' as const, maxHeight: 220, overflowY: 'auto' as const, overscrollBehavior: 'contain' as const }
            : { position: 'absolute' as const, zIndex: 20, top: '100%', left: 0, right: 0 }),
          marginTop: 4,
          display: 'grid',
          gap: 2,
          background: TOKEN.surface,
          border: `1px solid ${TOKEN.border}`,
          borderRadius: 6,
          padding: 4,
          boxShadow: inline ? 'none' : '0 8px 24px rgba(0,0,0,0.18)',
        }}>
          <input
            autoFocus
            type="text"
            value={query}
            placeholder={searchPlaceholder}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setOpen(false)
              if (event.key === 'Enter' && filtered.length > 0) {
                event.preventDefault()
                onChange(filtered[0].value)
                setOpen(false)
              }
            }}
            style={{ ...INPUT, fontSize: 11.5, padding: '3px 7px' }}
          />
          <div style={{ maxHeight: 190, overflow: 'auto', display: 'grid', gap: 1 }}>
            {filtered.length === 0 && (
              <div style={{ color: TOKEN.muted, fontSize: 10.5, padding: '2px 6px' }}>没有匹配的分支</div>
            )}
            {filtered.slice(0, 300).map(option => (
              <button
                key={option.value}
                type="button"
                onClick={() => {
                  onChange(option.value)
                  setOpen(false)
                }}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'baseline',
                  gap: 8,
                  appearance: 'none',
                  border: 'none',
                  borderRadius: 4,
                  background: option.value === value ? TOKEN.hover : 'transparent',
                  color: TOKEN.text,
                  padding: '3px 6px',
                  fontSize: 11.5,
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                <span style={{ fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {option.label}
                </span>
                {option.hint !== undefined && (
                  <span style={{ color: TOKEN.muted, fontSize: 10, flex: 'none' }}>{option.hint}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** Small label above a compact form control. */
function FormLabel(props: { text: string, hint?: string, children: ReactNode }): ReactNode {
  const { text, hint, children } = props
  return (
    <label style={{ display: 'grid', gap: 4, minWidth: 0 }}>
      <span style={{ color: TOKEN.muted, fontSize: 10.5 }}>
        {text}
        {hint === undefined ? null : <span style={{ marginLeft: 4, fontSize: 10, opacity: 0.8 }}>{hint}</span>}
      </span>
      {children}
    </label>
  )
}

/** Inline form that creates a workspace or adds repositories to one. */
function CreatePanel(props: { sessionId?: string; initialFeature?: string; onCancel: () => void; onCreated: () => void }) {
  const { sessionId, initialFeature, onCancel, onCreated } = props
  const adding = initialFeature !== undefined
  const [repos, setRepos] = useState<LocalRepository[]>()
  // Fetching by default keeps the base on the remote trunk; the user can opt out.
  const [fetchFirst, setFetchFirst] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [extra, setExtra] = useState('')
  const [workspace, setFeature] = useState(initialFeature ?? '')
  const [branches, setBranches] = useState<Record<string, string>>({})
  const [slots, setSlots] = useState<Record<string, string>>({})
  const [bases, setBases] = useState<Record<string, string>>({})
  const [releases, setReleases] = useState<Record<string, boolean>>({})
  const [customBranch, setCustomBranch] = useState<Record<string, boolean>>({})
  const [extraCounts, setExtraCounts] = useState<Record<string, number>>({})
  const [integrations, setIntegrations] = useState<Record<string, string>>({})
  const [contracts, setContracts] = useState<Record<string, boolean>>({})
  const [enter, setEnter] = useState(!adding)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [result, setResult] = useState<CreatedWorkspace>()

  const loadRepos = useCallback((withFetch: boolean): void => {
    setRefreshing(true)
    fetchLocalRepositories(sessionId, { fetch: withFetch }).then((list) => {
      setRepos(list)
      setError(undefined)
    }, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => {
      setRefreshing(false)
    })
  }, [sessionId])

  useEffect(() => {
    // The list itself stays local and instant; fetching happens on 刷新 and on
    // create, where it actually matters.
    loadRepos(false)
  }, [loadRepos])

  const autoBranch = previewBranch(workspace)
  const extraSources = extra.split('\n').map(line => line.trim()).filter(line => line !== '')
  const chosen = (repos ?? []).filter(repo => picked[repo.path] === true)
  const integrationOptions = (repo: LocalRepository): BranchOption[] => {
    const names = [...new Set((repo.branches ?? []).map(name => name.replace(/^origin\//u, '')))]
      .filter(name => name !== '' && name !== 'HEAD')
      .sort()
    return [{ value: '', label: '不使用（直接发布）' }, ...names.map(name => ({ value: name, label: name }))]
  }
  const baseOf = (repo: LocalRepository): string => {
    const value = bases[repo.path]
    if (value !== undefined && value !== '') return value
    return repo.currentBranch ?? repo.defaultBranch ?? 'HEAD'
  }
  const branchOptions = (repo: LocalRepository): BranchOption[] => {
    const options: BranchOption[] = [{ value: '', label: `自动新建 ${autoBranch}` }]
    if (repo.currentBranch !== undefined) options.push({ value: repo.currentBranch, label: repo.currentBranch, hint: '当前' })
    if (repo.defaultBranch !== undefined && repo.defaultBranch !== repo.currentBranch) {
      options.push({ value: repo.defaultBranch, label: repo.defaultBranch, hint: '主干' })
    }
    for (const branch of repo.branches ?? []) {
      if (branch === repo.currentBranch || branch === repo.defaultBranch) continue
      options.push({ value: branch, label: branch, hint: branch.startsWith('origin/') ? '远端' : '本地' })
    }
    return options
  }
  const devBranchOptions = (repo: LocalRepository): BranchOption[] => {
    const options: BranchOption[] = [{ value: '', label: `自动新建 ${autoBranch}` }]
    for (const branch of repo.branches ?? []) {
      if (branch.startsWith('origin/')) continue
      options.push({
        value: branch,
        label: branch,
        hint: branch === repo.currentBranch ? '主检出' : '本地',
      })
    }
    return options
  }
  const baseOptions = (repo: LocalRepository): BranchOption[] => {
    const options: BranchOption[] = []
    if (repo.defaultBranch !== undefined) options.push({ value: repo.defaultBranch, label: repo.defaultBranch, hint: '主干' })
    if (repo.currentBranch !== undefined && repo.currentBranch !== repo.defaultBranch) {
      options.push({ value: repo.currentBranch, label: repo.currentBranch, hint: '当前' })
    }
    for (const branch of repo.branches ?? []) {
      if (branch === repo.currentBranch || branch === repo.defaultBranch) continue
      options.push({ value: branch, label: branch, hint: branch.startsWith('origin/') ? '远端' : '本地' })
    }
    return options
  }
  const repoEntries = chosen.flatMap((repo) => {
    const count = 1 + (extraCounts[repo.path] ?? 0)
    return Array.from({ length: count }, (_, index) => {
      const key = index === 0 ? repo.path : `${repo.path}#${index}`
      return {
        key,
        label: index === 0 ? repo.name : `${repo.name} · 第 ${index + 1} 条`,
        name: repo.name,
        source: repo.path,
        branch: (branches[key] ?? '').trim(),
        // 第一条用默认目录名；后续自动加序号（同仓库多分支 = 多个工作树）
        slot: index === 0 ? (slots[repo.path] ?? '').trim() : `${repo.name}-${index + 1}`,
        base: bases[key] ?? baseOf(repo),
      }
    })
  })
  const entries = [
    ...repoEntries,
    ...extraSources.map((source, index) => {
      const key = `src:${index}:${source}`
      return {
        key,
        label: source,
        name: undefined,
        source,
        branch: (branches[key] ?? '').trim(),
        slot: (slots[key] ?? '').trim(),
        base: undefined,
      }
    }),
  ]
  const total = entries.length
  const duplicateNames = new Set(
    (repos ?? []).map(repo => repo.name).filter((name, index, all) => all.indexOf(name) !== index),
  )

  const submit = async (): Promise<void> => {
    if (workspace.trim() === '') {
      setError('先填需求名，例如 feat-dcu-mlu')
      return
    }
    if (total === 0 && adding) {
      setError('添加开发仓库时至少选一个仓库')
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const outcome = await createWorkspace(sessionId, {
        workspace: workspace.trim(),
        repos: entries.map(entry => ({
          ...(entry.name === undefined ? {} : { name: entry.name }),
          ...(entry.slot === '' ? {} : { slot: entry.slot }),
          source: entry.source,
          ...(entry.base === undefined ? {} : { base: entry.base }),
          ...(entry.branch === '' || contracts[entry.key] === true ? {} : { branch: entry.branch }),
          ...(releases[entry.key] === true ? { release: true } : {}),
          ...(integrations[entry.key] === undefined || integrations[entry.key] === '' ? {} : { integrationBranch: integrations[entry.key] }),
          ...(contracts[entry.key] === true ? { kind: 'contract' as const } : {}),
        })),
        enter,
        fetch: fetchFirst,
      })
      if (outcome.ok) {
        onCreated()
        return
      }
      setResult(outcome)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  if (result !== undefined) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
        <div style={HEADER}>
          <strong style={{ flex: '1 1 auto' }}>结果</strong>
          <button type="button" style={buttonStyle()} onClick={onCreated}>关闭</button>
        </div>
        <div style={CONTENT}>
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7, marginBottom: 8 }}>
            目录已创建：<span style={{ fontFamily: MONO }}>{result.workspaceDir}</span>
            <br />
            下面这些仓库的分支已经被别的目录占用，可以直接把那个目录**移进**这个需求里
            （分支不变、未提交改动一起带走），等于把分支从旧位置解绑、挂到新位置：
          </div>
          {result.repos.map(row => {
            const statusText = row.status === 'failed' ? '失败'
              : row.status === 'attached' ? '已挂到已有分支'
                : row.status === 'exists' ? '已存在' : '已创建'
            return (
              <div
                key={`${row.name}:${row.branch}`}
                style={{
                  border: `1px solid ${TOKEN.border}`,
                  borderRadius: 8,
                  padding: '7px 9px',
                  marginBottom: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap', fontSize: 12 }}>
                  <span style={{ fontFamily: MONO }}>{row.name}</span>
                  <span style={{ color: row.status === 'failed' ? TOKEN.danger : TOKEN.muted, fontSize: 11 }}>{statusText}</span>
                  <span style={{ fontFamily: MONO, fontSize: 10.5, color: TOKEN.muted }}>[{row.branch}]</span>
                </div>
                {row.status === 'failed' && (
                  <div style={{ color: TOKEN.danger, fontSize: 11.5, lineHeight: 1.7, marginTop: 4 }}>
                    {row.error !== undefined && row.error !== '' ? row.error : '未知错误'}
                  </div>
                )}
                {row.status === 'failed' && row.occupied !== undefined && (
                  <button
                    type="button"
                    style={{ ...buttonStyle(), marginTop: 6 }}
                    title={`把 ${row.occupied} 移进 ${result.workspace}/${row.slot ?? row.name}`}
                    onClick={() => {
                      void adoptIntoFeature(sessionId, {
                        workspace: result.workspace,
                        path: row.occupied ?? '',
                        slot: row.slot ?? row.name,
                      }).then(onCreated, (reason: unknown) => {
                        setError(reason instanceof Error ? reason.message : String(reason))
                      })
                    }}
                  >
                    移到 {result.workspace}/{row.slot ?? row.name}（保留改动）
                  </button>
                )}
              </div>
            )
          })}
          {result.repos.filter(row => row.status === 'failed' && row.occupied !== undefined).length > 1 && (
            <button
              type="button"
              style={{ ...primaryButton(), marginBottom: 8 }}
              onClick={() => {
                const rows = result.repos.filter(row => row.status === 'failed' && row.occupied !== undefined)
                void rows.reduce<Promise<unknown>>(
                  (chain, row) => chain.then(() => adoptIntoFeature(sessionId, {
                    workspace: result.workspace,
                    path: row.occupied ?? '',
                    slot: row.slot ?? row.name,
                  })),
                  Promise.resolve(),
                ).then(onCreated, (reason: unknown) => {
                  setError(reason instanceof Error ? reason.message : String(reason))
                })
              }}
            >
              全部移到 {result.workspace}（{result.repos.filter(row => row.status === 'failed' && row.occupied !== undefined).length} 个）
            </button>
          )}
          {result.warnings.map(warning => (
            <div key={warning} style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6 }}>{warning}</div>
          ))}
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button type="button" style={buttonStyle()} onClick={() => setResult(undefined)}>返回修改</button>
            <button type="button" style={buttonStyle()} onClick={onCreated}>关闭</button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div style={HEADER}>
        <strong style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {adding ? `添加开发仓库 · ${initialFeature}` : '新建 Workspace'}
        </strong>
        <button type="button" style={buttonStyle()} onClick={onCancel}>取消</button>
      </div>
      <div style={CONTENT}>
        <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7, marginBottom: 10 }}>
          {adding
            ? '勾选要加进来的开发仓库 → 在「已选」里选分支 → 添加。已有仓库、分支和文档都不动。'
            : '勾选开发仓库 → 在「已选」里选分支 → 创建。一个需求一个目录，每个仓库进去后各自建工作树。'}
        </div>

        <FormLabel text="需求名" hint={adding ? '这个 Workspace 的名字，已固定' : '创建后就是 <项目>/<需求> 目录'}>
          <input
            type="text"
            value={workspace}
            readOnly={adding}
            placeholder="feat-dcu-mlu"
            onChange={event => setFeature(event.target.value)}
            style={{ ...INPUT, fontSize: 12 }}
          />
        </FormLabel>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '14px 0 6px' }}>
          <span style={{ fontSize: 12, fontWeight: 600, flex: '1 1 auto' }}>1. 选择仓库</span>
          <label style={{ display: 'flex', gap: 4, alignItems: 'center', color: TOKEN.muted, fontSize: 11, flex: 'none' }}>
            <input type="checkbox" checked={fetchFirst} onChange={event => setFetchFirst(event.target.checked)} />
            先 fetch（默认）
          </label>
          <button type="button" style={ghostButton()} disabled={refreshing} onClick={() => loadRepos(fetchFirst)}>
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
        <div style={{ display: 'grid', gap: 6, maxHeight: 260, overflow: 'auto', paddingRight: 2 }}>
          {repos === undefined && <div style={{ color: TOKEN.muted, fontSize: 11 }}>读取中…</div>}
          {repos !== undefined && repos.length === 0 && (
            <div style={{ color: TOKEN.muted, fontSize: 11 }}>项目根目录下没有可用的主检出，直接粘贴地址吧。</div>
          )}
          {(repos ?? []).map(repo => {
            const checked = picked[repo.path] === true
            return (
              <label
                key={repo.path}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  minWidth: 0,
                  border: `1px solid ${TOKEN.border}`,
                  borderRadius: 8,
                  padding: '7px 10px',
                  background: checked ? TOKEN.surface : 'transparent',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={event => setPicked(current => ({ ...current, [repo.path]: event.target.checked }))}
                />
                <span style={{ fontFamily: MONO, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', minWidth: 0 }}>
                  {repo.name}
                </span>
                {repo.dirty && (
                  <span style={{ color: TOKEN.danger, fontSize: 10, flex: 'none' }} title="未提交改动留在主检出，不会被复制">● 未提交</span>
                )}
                {repo.behind !== undefined && repo.behind > 0 && (
                  <span style={{ color: TOKEN.muted, fontSize: 10, flex: 'none' }} title="落后默认主干（点「刷新」可更新）">落后 {repo.behind}</span>
                )}
              </label>
            )
          })}
        </div>

        <div style={{ fontSize: 12, fontWeight: 600, margin: '14px 0 6px' }}>
          2. 已选 {total === 0 ? (adding ? '（还没有选）' : '（可不选：只建 docs 与索引，开发时再加仓库）') : `· ${total}`}
        </div>
        {total === 0 && (
          <div style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.7 }}>
            勾选上面的仓库后，这里会出现分支、目录名和起始分支。
          </div>
        )}
        <div style={{ display: 'grid', gap: 8 }}>
          {chosen.flatMap(repo => {
            const count = 1 + (extraCounts[repo.path] ?? 0)
            return Array.from({ length: count }, (_, index) => {
            const key = index === 0 ? repo.path : `${repo.path}#${index}`
            const branch = branches[key] ?? ''
            return (
              <div key={key} style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 8, padding: '8px 10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6, minWidth: 0 }}>
                  <span style={{ fontFamily: MONO, fontSize: 12, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {repo.name}{index > 0 ? ` · 第 ${index + 1} 条` : ''}
                  </span>
                  {index > 0 && (
                    <span style={{ color: TOKEN.muted, fontSize: 10, flex: 'none' }}>目录 {repo.name}-{index + 1}</span>
                  )}
                  <button
                    type="button"
                    style={ghostButton()}
                    onClick={() => {
                      if (index > 0) {
                        setExtraCounts(current => ({ ...current, [repo.path]: Math.max(0, (current[repo.path] ?? 0) - 1) }))
                        return
                      }
                      setPicked(current => ({ ...current, [repo.path]: false }))
                    }}
                  >
                    {index > 0 ? '移除这条' : '取消选择'}
                  </button>
                </div>
                {contracts[key] === true && (
                  <div style={{ color: TOKEN.muted, fontSize: 10.5, lineHeight: 1.6, marginBottom: 4 }}>
                    契约仓库不建开发分支：先 detached 在「起始分支」上，真要改契约时再建 <code style={{ fontFamily: MONO }}>feat/…</code> 提 PR。
                  </div>
                )}
                {contracts[key] !== true && (
                <FormLabel
                  text="开发分支"
                  hint={branch === '' ? `自动 ${autoBranch}` : (repo.branches ?? []).includes(branch) ? '使用已有本地分支' : '新建分支'}
                >
                  {customBranch[key] === true ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        type="text"
                        value={branch}
                        placeholder={autoBranch}
                        onChange={event => setBranches(current => ({ ...current, [key]: event.target.value }))}
                        style={{ ...INPUT, fontSize: 11.5, padding: '3px 7px', fontFamily: MONO, flex: '1 1 auto' }}
                      />
                      <button
                        type="button"
                        style={ghostButton()}
                        onClick={() => setCustomBranch(current => ({ ...current, [key]: false }))}
                      >
                        选已有
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                        <SearchSelect
                          value={branch}
                          options={devBranchOptions(repo)}
                          placeholder={`自动新建 ${autoBranch}`}
                          onChange={value => setBranches(current => ({ ...current, [key]: value }))}
                        />
                      </div>
                      <button
                        type="button"
                        style={ghostButton()}
                        title="输入一个不存在的分支名，从起始分支新建"
                        onClick={() => setCustomBranch(current => ({ ...current, [key]: true }))}
                      >
                        自定义
                      </button>
                    </div>
                  )}
                </FormLabel>
                )}
                {contracts[key] !== true && branch !== '' && branch === repo.currentBranch && (
                  <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', color: TOKEN.muted, fontSize: 10.5, lineHeight: 1.6 }}>
                    <input
                      type="checkbox"
                      checked={releases[key] === true}
                      onChange={event => setReleases(current => ({ ...current, [key]: event.target.checked }))}
                    />
                    <span>
                      这条分支正被主检出占用。勾选后会把主检出切回主干，再把它挂到新工作树
                      （主检出需无未提交改动）。
                    </span>
                  </label>
                )}
                {branch !== '' && (repo.branches ?? []).includes(branch) && (
                  <div style={{ color: TOKEN.muted, fontSize: 10.5, lineHeight: 1.6 }}>
                    直接使用这条已有分支，不会新建、也不会移动它。
                  </div>
                )}
                {!((repo.branches ?? []).includes(branch) && branch !== '') && (
                  <FormLabel text="起始分支" hint="新分支从这拉；支持搜索">
                    <SearchSelect
                      value={bases[key] ?? baseOf(repo)}
                      options={baseOptions(repo)}
                      placeholder="选择起始分支"
                      onChange={value => setBases(current => ({ ...current, [key]: value }))}
                    />
                  </FormLabel>
                )}
                <label
                  style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: TOKEN.muted, marginTop: 6 }}
                  title="契约仓库：本 Workspace 里照常改，但走自己的 feat 分支 → PR → 合并 → 打 tag，不参与这里的集成发布"
                >
                  <input
                    type="checkbox"
                    checked={contracts[key] === true}
                    onChange={event => setContracts(current => ({ ...current, [key]: event.target.checked }))}
                  />
                  契约仓库
                </label>
                {contracts[key] !== true && (
                  <FormLabel text="集成发布分支" hint="可选；留空 = 直接用 feat 分支发布">
                    <SearchSelect
                      value={integrations[key] ?? ''}
                      options={integrationOptions(repo)}
                      placeholder="不使用（直接发布）"
                      onChange={value => setIntegrations(current => ({ ...current, [key]: value }))}
                    />
                  </FormLabel>
                )}
                {index === count - 1 && (
                  <button
                    type="button"
                    style={{ ...ghostButton(), marginTop: 8 }}
                    onClick={() => setExtraCounts(current => ({ ...current, [repo.path]: (current[repo.path] ?? 0) + 1 }))}
                    title="同一仓库需要第二条开发分支时（例如契约仓：合并 PR 并打 tag 后继续改）"
                  >
                    ＋ 再加一个分支（同仓库第二个工作树）
                  </button>
                )}
              </div>
            )
            })
          })}
        </div>

        <div style={{ fontSize: 12, fontWeight: 600, margin: '14px 0 4px' }}>或粘贴仓库地址</div>
        <div style={{ color: TOKEN.muted, fontSize: 10.5, marginBottom: 4 }}>
          一行一个；本地没有时先 clone 到项目目录
        </div>
        <textarea
          rows={2}
          value={extra}
          placeholder={'https://gitee.com/acme/taichu-info.git\ngit@gitee.com:acme/taichu-info-api.git'}
          onChange={event => setExtra(event.target.value)}
          style={{ ...INPUT, resize: 'vertical', lineHeight: 1.6, fontFamily: MONO, fontSize: 11 }}
        />
        {extraSources.length > 0 && (
          <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
            {extraSources.map((source, index) => {
              const key = `src:${index}:${source}`
              return (
                <div key={key} style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 8, padding: '8px 10px' }}>
                  <div style={{ fontFamily: MONO, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: 6 }} title={source}>
                    {source}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 8 }}>
                    <FormLabel text="分支" hint="留空自动新建">
                      <input
                        type="text"
                        value={branches[key] ?? ''}
                        placeholder={autoBranch}
                        onChange={event => setBranches(current => ({ ...current, [key]: event.target.value }))}
                        style={{ ...INPUT, fontSize: 11.5, padding: '3px 7px', fontFamily: MONO }}
                      />
                    </FormLabel>
                    <FormLabel text="目录名" hint="默认仓库名">
                      <input
                        type="text"
                        value={slots[key] ?? ''}
                        placeholder="默认仓库名"
                        onChange={event => setSlots(current => ({ ...current, [key]: event.target.value }))}
                        style={{ ...INPUT, fontSize: 11.5, padding: '3px 7px' }}
                      />
                    </FormLabel>
                  </div>
                </div>
              )
            })}
          </div>
        )}

      </div>
      <div style={FOOTER}>
        {error === undefined ? null : (
          <div style={{ color: TOKEN.danger, fontSize: 11.5, lineHeight: 1.6, width: '100%' }}>{error}</div>
        )}
        <button
          type="button"
          style={primaryButton(busy || (adding && total === 0))}
          disabled={busy || (adding && total === 0)}
          onClick={() => void submit()}
        >
          {busy
            ? '处理中…'
            : total === 0
              ? (adding
                ? '先勾选仓库'
                : '仅创建 Workspace（不含仓库）')
              : adding
                ? `添加到 ${initialFeature}（${total}）`
                : `创建（${total} 个 worktree）`}
        </button>
        {!adding && (
          <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 11.5, color: TOKEN.muted }}>
            <input type="checkbox" checked={enter} onChange={event => setEnter(event.target.checked)} />
            创建后绑定到本会话
          </label>
        )}
      </div>
    </div>
  )
}

/** Pick existing local repositories (or URLs) and pin one existing branch each. */
function ReferencePanel(props: { sessionId?: string; workspace: string; onCancel: () => void; onCreated: () => void }): ReactNode {
  const { sessionId, workspace, onCancel, onCreated } = props
  const [repos, setRepos] = useState<LocalRepository[]>()
  const [refreshing, setRefreshing] = useState(false)
  // Fetching by default keeps the base on the remote trunk; the user can opt out.
  const [fetchFirst, setFetchFirst] = useState(true)
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [branches, setBranches] = useState<Record<string, string>>({})
  const [urls, setUrls] = useState('')
  const [urlBranches, setUrlBranches] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const loadRepos = useCallback((withFetch: boolean): void => {
    setRefreshing(true)
    fetchLocalRepositories(sessionId, { fetch: withFetch }).then((list) => {
      setRepos(list)
      setError(undefined)
    }, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => {
      setRefreshing(false)
    })
  }, [sessionId])

  useEffect(() => {
    // The list itself stays local and instant; fetching happens on 刷新 and on
    // create, where it actually matters.
    loadRepos(false)
  }, [loadRepos])

  const branchOptions = (repo: LocalRepository): BranchOption[] =>
    [...new Set((repo.branches ?? []).map(name => name.replace(/^origin\//u, '')))]
      .filter(name => name !== '' && name !== 'HEAD')
      .sort()
      .map(name => ({ value: name, label: name }))

  const chosen = (repos ?? []).filter(repo => picked[repo.path] === true)
  const urlList = urls.split('\n').map(line => line.trim()).filter(line => line !== '')
  const ready = chosen.every(repo => (branches[repo.path] ?? '') !== '')
    && urlList.every(url => (urlBranches[url] ?? '') !== '')
    && (chosen.length > 0 || urlList.length > 0)

  const submit = async (): Promise<void> => {
    if (!ready) return
    setBusy(true)
    setError(undefined)
    try {
      for (const repo of chosen) {
        await referenceAction({
          action: 'add',
          workspace,
          source: repo.path,
          name: repo.name,
          branch: branches[repo.path],
          sessionId,
        })
      }
      for (const url of urlList) {
        await referenceAction({
          action: 'add',
          workspace,
          source: url,
          branch: urlBranches[url],
          sessionId,
        })
      }
      onCreated()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div style={HEADER}>
        <strong style={{ flex: '1 1 auto' }}>添加参考仓库 · {workspace}</strong>
        <button type="button" style={buttonStyle()} onClick={onCancel}>取消</button>
      </div>
      <div style={CONTENT}>
        <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7, marginBottom: 8 }}>
          参考仓库只用于读代码：选一个**已有分支**，不创建分支、不参与 PR 与发布。会挂到{' '}
          <code style={{ fontFamily: MONO }}>{workspace}/refs/&lt;目录名&gt;</code>。
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '8px 0 6px' }}>
          <span style={{ fontSize: 12, fontWeight: 600, flex: '1 1 auto' }}>1. 选择仓库</span>
          <label style={{ display: 'flex', gap: 4, alignItems: 'center', color: TOKEN.muted, fontSize: 11, flex: 'none' }}>
            <input type="checkbox" checked={fetchFirst} onChange={event => setFetchFirst(event.target.checked)} />
            先 fetch（默认）
          </label>
          <button type="button" style={ghostButton()} disabled={refreshing} onClick={() => loadRepos(fetchFirst)}>
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        </div>
        {error !== undefined && <div style={{ color: TOKEN.danger, fontSize: 11, marginBottom: 6 }}>{error}</div>}
        <div style={{ display: 'grid', gap: 6, maxHeight: 260, overflow: 'auto', paddingRight: 2 }}>
          {repos === undefined && <div style={{ color: TOKEN.muted, fontSize: 11 }}>读取中…</div>}
          {repos !== undefined && repos.length === 0 && (
            <div style={{ color: TOKEN.muted, fontSize: 11 }}>项目根目录下没有可用的主检出，直接粘贴地址吧。</div>
          )}
          {(repos ?? []).map((repo) => {
            const checked = picked[repo.path] === true
            return (
              <label
                key={repo.path}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  minWidth: 0,
                  border: `1px solid ${TOKEN.border}`,
                  borderRadius: 8,
                  padding: '7px 10px',
                  background: checked ? TOKEN.surface : 'transparent',
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={event => setPicked(current => ({ ...current, [repo.path]: event.target.checked }))}
                />
                <span style={{ fontFamily: MONO, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', minWidth: 0 }}>
                  {repo.name}
                </span>
                <span style={{ color: TOKEN.muted, fontSize: 10.5, flex: 'none' }}>{repo.currentBranch || repo.defaultBranch}</span>
              </label>
            )
          })}
        </div>

        <div style={{ fontSize: 12, fontWeight: 600, margin: '14px 0 4px' }}>2. 选择分支</div>
        {chosen.length === 0 && <div style={{ color: TOKEN.muted, fontSize: 11 }}>先勾选上面的仓库。</div>}
        <div style={{ display: 'grid', gap: 8 }}>
          {chosen.map(repo => (
            <div key={repo.path} style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 8, padding: '8px 10px' }}>
              <div style={{ fontFamily: MONO, fontSize: 11.5, marginBottom: 6 }}>{repo.name}</div>
              <FormLabel text="参考分支" hint="已有分支，不会新建">
                <SearchSelect
                  value={branches[repo.path] ?? ''}
                  options={branchOptions(repo)}
                  placeholder="选择已有分支"
                  onChange={value => setBranches(current => ({ ...current, [repo.path]: value }))}
                />
              </FormLabel>
            </div>
          ))}
        </div>

        <div style={{ fontSize: 12, fontWeight: 600, margin: '14px 0 4px' }}>或粘贴仓库地址</div>
        <div style={{ color: TOKEN.muted, fontSize: 10.5, marginBottom: 4 }}>
          一行一个；每行需要填写它要固定的已存在分支
        </div>
        <textarea
          rows={2}
          value={urls}
          placeholder={'https://gitee.com/acme/other-repo.git'}
          onChange={event => setUrls(event.target.value)}
          style={{ ...INPUT, resize: 'vertical', lineHeight: 1.6, fontFamily: MONO, fontSize: 11 }}
        />
        {urlList.length > 0 && (
          <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
            {urlList.map(url => (
              <div key={url} style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 8, padding: '8px 10px' }}>
                <div style={{ fontFamily: MONO, fontSize: 11, marginBottom: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={url}>
                  {url}
                </div>
                <input
                  style={{ ...INPUT, fontFamily: MONO, fontSize: 11.5 }}
                  placeholder="已存在的分支名"
                  value={urlBranches[url] ?? ''}
                  onChange={event => setUrlBranches(current => ({ ...current, [url]: event.target.value }))}
                />
              </div>
            ))}
          </div>
        )}
      </div>
      <div style={FOOTER}>
        <button type="button" style={primaryButton(busy || !ready)} disabled={busy || !ready} onClick={() => void submit()}>
          {busy ? '添加中…' : `添加参考仓库（${chosen.length + urlList.length}）`}
        </button>
      </div>
    </div>
  )
}

/** Which surface of the plugin is rendering. */
type SurfaceMode = 'session' | 'admin'

/**
 * Shared surface: the Session view and the management view differ only in what
 * they list, so data loading, the create form, and document reading live here.
 */
function WorkbenchSurface({ ctx, mode, sessionId: sessionIdProp }: { ctx: ClientContext, mode: SurfaceMode, sessionId?: string }) {
  const mountedSessionId = useSessionId(ctx)
  const sessionId = sessionIdProp ?? mountedSessionId
  const cacheKey = `${mode}:${sessionId ?? ''}`
  const cachedSnapshot = snapshotCache.get(cacheKey)
  const cachedPulls = pullsCache.get(cacheKey)
  const cachedBindings = bindingsCache.get(cacheKey)
  const [snapshot, setSnapshot] = useState<PanelSnapshot | undefined>(cachedSnapshot?.value)
  const [pulls, setPulls] = useState<PanelPulls | undefined>(cachedPulls?.value)
  const [loading, setLoading] = useState(cachedSnapshot === undefined)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const [legacyBindings, setLegacyBindings] = useState<LegacyBinding[]>([])
  // The stray-worktree walk is an explicit action with a 24-hour cache, so its
  // result is state of its own rather than a field of the list response.
  const [legacyScan, setLegacyScan] = useState<PanelLegacyScan>()
  const [legacyScanning, setLegacyScanning] = useState(false)
  const legacyScanningRef = useRef(false)
  const [superseded, setSuperseded] = useState<SupersededSession[]>([])
  const [migrating, setMigrating] = useState<{ workspace: string, owner: string, ownerTitle: string, ownerLive: boolean }>()
  const [migrated, setMigrated] = useState<{ previous: string, previousTitle: string }>()
  const [view, setView] = useState<{ workspace: string; doc: PanelDocument }>()
  const [creating, setCreating] = useState(false)
  const [creatingFeature, setCreatingFeature] = useState<string>()
  const [referenceAdding, setReferenceAdding] = useState<PanelWorkspace>()
  const [bindings, setBindings] = useState<BindingsSnapshot | undefined>(cachedBindings?.value)
  const [picking, setPicking] = useState(false)
  const [claiming, setClaiming] = useState<{ path: string, workspace: string, sessions: OccupiedSession[], mode: 'bind' | 'switch' | 'newsession' }>()
  const [liveSessions, setLiveSessions] = useState<LiveSession[]>([])
  const [pullMenu, setPullMenu] = useState<{ x: number, y: number, url: string }>()
  const [branchEdit, setBranchEdit] = useState<{ workspace: PanelWorkspace, repo: PanelRepo, mode: 'integration' | 'dev' }>()
  const [branchChoices, setBranchChoices] = useState<BranchChoices>()
  const [branchValue, setBranchValue] = useState('')
  const [branchError, setBranchError] = useState<string>()
  // The list carries card headers; a detail request fills in the open card.
  const [details, setDetails] = useState<Record<string, PanelWorkspace>>({})
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({})
  // Basic information is a separate read-only request per card, never a field on
  // the list: a card without an answer simply shows no badge.
  const [completeness, setCompleteness] = useState<Record<string, PanelCompleteness>>({})
  // Cards default to collapsed; the bound Workspace is the one exception, and the
  // user's own choice is remembered in local storage.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const expansionSeeded = useRef(false)
  const boundName = snapshot?.boundWorkspace ?? ''
  // Usage and ownership change in other Sessions; the lightweight /sessions
  // poll supplies fresher values than the Git scan, so overlay them here.
  //
  // The overlay is a table computed once per sessions batch, not a full scan per
  // card and per repository row on every render: a project with dozens of
  // Workspaces and Sessions would otherwise multiply the two on each paint.
  const ownership = useMemo(() => {
    const sessionsByDir = new Map<string, string[]>()
    const ownersByDir = new Map<string, string>()
    const root = snapshot?.root ?? ''
    const add = (dir: string, id: string): void => {
      const ids = sessionsByDir.get(dir)
      if (ids === undefined) sessionsByDir.set(dir, [id])
      else if (!ids.includes(id)) ids.push(id)
    }
    for (const row of liveSessions) {
      const id = row.id
      if (typeof id !== 'string' || id === '') continue
      // A Session parked in a worktree is also inside its Workspace, so every
      // ancestor of its cwd up to the project root maps to it.
      let current = typeof row.cwd === 'string' ? row.cwd.replace(/\/+$/u, '') : ''
      while (current !== '' && (root === '' || current === root || current.startsWith(`${root}/`))) {
        add(current, id)
        if (current === root) break
        const slash = current.lastIndexOf('/')
        if (slash <= 0) break
        current = current.slice(0, slash)
      }
      for (const dir of row.workspaces ?? []) {
        if (!ownersByDir.has(dir)) ownersByDir.set(dir, id)
      }
    }
    return {
      sessionsIn: (dir: string): string[] => sessionsByDir.get(dir) ?? [],
      ownerOf: (dir: string): string | undefined => ownersByDir.get(dir),
    }
  }, [liveSessions, snapshot?.root])
  const workspaces: WorkspaceView[] = (snapshot?.workspaces ?? []).map(summary => {
    const detail = details[summary.name]
    const owner = ownership.ownerOf(summary.dir) ?? detail?.owner ?? summary.owner
    const sessions = ownership.sessionsIn(summary.dir)
    const repos = (detail?.repos ?? []).map(repo => {
      const inside = ownership.sessionsIn(repo.path)
      return inside.length === 0 ? repo : { ...repo, sessions: inside }
    })
    const projectSessions = detail?.projectSessions ?? summary.projectSessions
    const missingInfo = completeness[summary.name]
    return {
      name: summary.name,
      dir: summary.dir,
      // Until the detail arrives these are empty; the header uses the summary so
      // a collapsed card never claims "0 仓库".
      repos,
      docs: detail?.docs ?? [],
      ...(detail?.references === undefined ? {} : { references: detail.references }),
      repoCount: summary.repoCount,
      branches: summary.branches,
      detailLoaded: detail !== undefined,
      ...(detailErrors[summary.name] === undefined ? {} : { detailError: detailErrors[summary.name] }),
      ...(missingInfo === undefined ? {} : { completeness: missingInfo }),
      ...(owner === undefined ? {} : { owner }),
      ...(sessions.length === 0 ? {} : { sessions }),
      ...(projectSessions === undefined ? {} : { projectSessions }),
    }
  })
  const legacy = legacyScan?.legacy ?? []
  const bound = workspaces.find(workspace => workspace.name === boundName)
  const others = workspaces.filter(workspace => workspace.name !== boundName)
  /** Human label of a Session: its title, never the raw id. */
  const sessionName = useCallback((id: string): string => {
    const titled = liveSessions.find(row => row.id === id)?.title ?? snapshot?.sessionTitles?.[id]
    if (titled !== undefined && titled.trim() !== '') return titled
    // A Session the ledger knows but cannot name is still identifiable, and a bare
    // 「未命名会话」 cannot be found in the sidebar.
    return id === '' ? '未命名会话' : shortSession(id)
  }, [liveSessions, snapshot?.sessionTitles])

  const snapshotRef = useRef<PanelSnapshot | undefined>(cachedSnapshot?.value)
  const loadingRef = useRef(false)
  const lastLoadAt = useRef(0)
  const load = useCallback(async (refresh: boolean, silent = false) => {
    // A background refresh must not flash 扫描中: the spinner is for first paint
    // and explicit reloads only.
    const showSpinner = refresh || (snapshotRef.current === undefined && !silent)
    if (showSpinner) setLoading(true)
    if (loadingRef.current && !refresh) return
    const cached = snapshotCache.get(cacheKey)
    // A tab switch within the freshness window reuses the last snapshot.
    if (!refresh && cached !== undefined && Date.now() - cached.at < SNAPSHOT_TTL_MS) {
      snapshotRef.current = cached.value
      setSnapshot(cached.value)
      setLoading(false)
      return
    }
    loadingRef.current = true
    try {
      const next = await fetchFeatures(sessionId, refresh)
      // A list that actually came back may describe a different project; the open
      // cards reload their detail once the new headers are on screen.
      const sameSnapshot = snapshotRef.current === next
      snapshotRef.current = next
      lastLoadAt.current = Date.now()
      snapshotCache.set(cacheKey, { at: Date.now(), value: next })
      setSnapshot(next)
      if (!sameSnapshot) {
        setDetails({})
        setDetailErrors({})
      }
      setError(undefined)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      loadingRef.current = false
      if (showSpinner) setLoading(false)
    }
  }, [cacheKey, sessionId, mode])

  const loadBindings = useCallback(async () => {
    try {
      const next = await fetchBindings(sessionId)
      bindingsCache.set(cacheKey, { at: Date.now(), value: next })
      setBindings(next)
    } catch {
      // The switcher is a convenience; the active view never depends on it.
    }
  }, [cacheKey, sessionId])

  const loadSessions = useCallback(async (all = false) => {
    try {
      const rows = (await fetchSessions(sessionId, all)).sessions
      if (!Array.isArray(rows)) {
        setLiveSessions([])
        return
      }
      // The cheap poll must not shrink a list the picker is showing: keep entries
      // it did not return (closed Sessions) and only refresh the rest.
      setLiveSessions(current => all ? rows : [...rows, ...current.filter(row => !rows.some(next => next.id === row.id))].slice(0, 80))
    } catch {
      // The picker still works with titles already present in the snapshot.
    }
  }, [])

  const loadPulls = useCallback(async (refresh: boolean) => {
    try {
      const next = await fetchPulls(sessionId, refresh, { scope: mode === 'session' ? 'session' : 'project' })
      pullsCache.set(cacheKey, { at: Date.now(), value: next })
      setPulls(next)
    } catch {
      // The PR column is optional: a missing Gitee token or endpoint must not
      // replace the local view, which remains fully usable.
    }
  }, [cacheKey, sessionId, mode])

  const loadLegacy = useCallback(async (): Promise<void> => {
    try {
      // Self-heal projects this plugin created without an attachable Session.
      void cleanupProjects(sessionId).catch(() => undefined)
      const report = await fetchLegacyBindings(sessionId)
      // A running Session gets no migration offer: its history is mid-turn.
      setLegacyBindings(report.bindings.filter(row => row.needsMigration && !row.running))
      setSuperseded(report.superseded)
    } catch {
      setLegacyBindings([])
      setSuperseded([])
    }
  }, [sessionId])

  /**
   * Run the explicit legacy-worktree scan.
   *
   * The Host answers from its 24-hour cache when it can, so pressing the button
   * again inside that window is free. It is never called while opening the tab.
   */
  const scanLegacy = useCallback(async (): Promise<void> => {
    if (legacyScanningRef.current) return
    legacyScanningRef.current = true
    setLegacyScanning(true)
    try {
      setLegacyScan(await fetchLegacyWorktrees(sessionId))
      setError(undefined)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      legacyScanningRef.current = false
      setLegacyScanning(false)
    }
  }, [sessionId])

  useEffect(() => {
    setView(undefined)
    // The Session tab cannot scope its list without the Session id; asking
    // before it arrives would scan the whole project and then throw the answer
    // away when the id lands.
    if (mode === 'session' && sessionId === undefined) return
    // The list is the only request on the first-paint path: cards appear while
    // the PR column, ownership lists, and the self-heal are still queued behind
    // it, so opening the panel never waits for them.
    void (async () => {
      await load(false)
      // The card details the user can already see come next; the ownership
      // lists and the legacy migration scan only label them, so they wait for
      // the details instead of competing with them for Git.
      for (const name of expandedRef.current) void loadDetailRef.current(name)
      void loadSessions()
      void loadBindings()
      void loadPulls(false)
      // Last: the legacy migration rows label a banner that is not on the first
      // paint, and they are the most expensive read of the batch.
      void loadLegacy()
    })()
  }, [load, loadPulls, loadBindings, loadSessions, loadLegacy, mode, sessionId])

  // The first list decides what starts open. Both tabs restore the user's own
  // expansion; the bound Workspace is only what a first visit defaults to.
  useEffect(() => {
    if (snapshot === undefined || expansionSeeded.current) return
    expansionSeeded.current = true
    const remembered = readExpandedNames(mode)
    if (remembered !== undefined) {
      setExpanded(new Set(remembered))
      return
    }
    // Only the Session tab opens a card on a first visit: it opens the
    // Workspace the Session is bound to. The management tab is a browsing
    // surface, so it starts fully collapsed.
    const fallback = mode === 'session' && snapshot.boundWorkspace !== '' ? [snapshot.boundWorkspace] : []
    setExpanded(new Set(fallback))
  }, [snapshot, mode])

  const toggleWorkspace = useCallback((name: string): void => {
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      writeExpandedNames(mode, next)
      return next
    })
  }, [mode])

  const detailLoading = useRef(new Set<string>())
  const loadDetail = useCallback(async (name: string): Promise<void> => {
    if (detailLoading.current.has(name)) return
    detailLoading.current.add(name)
    try {
      const detail = await fetchWorkspaceDetail(sessionId, name)
      // A route that answers with the list shape must not leave the card pending.
      if (detail.workspace === undefined) throw new Error('详情响应缺少 workspace')
      setDetails(current => ({ ...current, [name]: detail.workspace }))
      setDetailErrors(current => {
        if (current[name] === undefined) return current
        const next = { ...current }
        delete next[name]
        return next
      })
    } catch (reason) {
      // An open card that cannot load must say so: a placeholder that never
      // resolves reads as a hang.
      setDetailErrors(current => ({ ...current, [name]: reason instanceof Error ? reason.message : String(reason) }))
    } finally {
      detailLoading.current.delete(name)
    }
  }, [sessionId])

  // Only an open card costs a detail request; collapsed ones cost nothing.
  useEffect(() => {
    for (const name of expanded) {
      if (details[name] !== undefined || detailErrors[name] !== undefined) continue
      void loadDetail(name)
    }
  }, [expanded, details, detailErrors, loadDetail])

  const completenessLoading = useRef(new Set<string>())
  const loadCompleteness = useCallback(async (name: string): Promise<void> => {
    if (completenessLoading.current.has(name)) return
    completenessLoading.current.add(name)
    try {
      const next = await fetchCompleteness(sessionId, name)
      // A route that answers without a count must not paint a zero: hide the badge.
      if (typeof next.count !== 'number') return
      setCompleteness(current => ({ ...current, [name]: next }))
    } catch {
      // The badge is a hint; a failed read leaves it hidden, never an error row.
    } finally {
      completenessLoading.current.delete(name)
    }
  }, [sessionId])

  // Each list load asks again: an Agent may have answered a slot since the last
  // paint, and the Host derives the answer from the files, not from a cache.
  useEffect(() => {
    for (const workspace of snapshot?.workspaces ?? []) void loadCompleteness(workspace.name)
  }, [snapshot, loadCompleteness])

  // The visibility listener must not re-subscribe the event stream every time a
  // card is toggled, so it reads the latest expansion through a ref.
  const expandedRef = useRef(expanded)
  useEffect(() => {
    expandedRef.current = expanded
  }, [expanded])
  const loadDetailRef = useRef(loadDetail)
  loadDetailRef.current = loadDetail

  const retryDetail = useCallback((name: string): void => {
    // Clearing the recorded failure is what lets the effect above ask again;
    // keeping it would make the retry a no-op that looks like a hang.
    setDetailErrors(current => {
      if (current[name] === undefined) return current
      const next = { ...current }
      delete next[name]
      return next
    })
  }, [])

  // Ownership changes in another Session: keep the usage hints reasonably fresh
  // while the tab is visible, and refresh immediately when it becomes visible.
  useEffect(() => {
    // The Host pushes changes over SSE, so nothing polls on a timer. EventSource
    // reconnects by itself; the visibility listener is only a safety net for a
    // dropped stream.
    const source = typeof EventSource === 'undefined' ? undefined : new EventSource(eventsUrl(sessionId))
    let opened = false
    // A busy Agent emits a change per write. One refresh per quiet moment is
    // enough: the panel only needs to end up agreeing with the Host, and a
    // refresh per message repaints the whole surface while the user is reading.
    let pending: ReturnType<typeof setTimeout> | undefined
    if (source !== undefined) {
      source.onmessage = () => {
        if (pending !== undefined) return
        pending = setTimeout(() => {
          pending = undefined
          // Something really changed, so the shared read cache must not answer
          // with the batch the other tab loaded a moment ago.
          invalidateSharedReads()
          void loadSessions()
          void load(false, true)
        }, 250)
      }
      // A reconnect may have missed events; refresh once when the stream is back.
      source.onopen = () => {
        if (opened) {
          invalidateSharedReads()
          void loadSessions()
          void load(false, true)
        }
        opened = true
      }
    }
    // Visibility is not a polling trigger: when the tab comes back, the cheap
    // ownership list and the list itself are refreshed (each serves a 30-second
    // window, so this is free when nothing is stale), and every open card
    // catches up too. Nothing runs on a timer.
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return
      void (async () => {
        await load(false, true)
        for (const name of expandedRef.current) void loadDetailRef.current(name)
        void loadSessions()
      })()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      if (pending !== undefined) clearTimeout(pending)
      source?.close()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load, loadSessions, sessionId])

  const openBranchEdit = useCallback(async (workspace: PanelWorkspace, repo: PanelRepo, mode: 'integration' | 'dev' = 'integration'): Promise<void> => {
    setBranchEdit({ workspace, repo, mode })
    setBranchValue(repo.integrationBranch ?? '')
    setBranchError(undefined)
    setBranchChoices(undefined)
    try {
      setBranchChoices(await fetchBranches(repo.path))
    } catch (reason) {
      setBranchError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const saveBranchEdit = useCallback(async (action: 'set' | 'clear' | 'apply-all'): Promise<void> => {
    if (branchEdit === undefined) return
    setBranchError(undefined)
    try {
      await integrationAction({
        action,
        workspace: branchEdit.workspace.name,
        ...(action === 'apply-all' ? {} : { slot: branchEdit.repo.name }),
        ...(action === 'clear' ? {} : { branch: branchValue }),
        sessionId,
      })
      setBranchEdit(undefined)
      await load(true)
    } catch (reason) {
      setBranchError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [branchEdit, branchValue, sessionId, load])

  const openExternal = useCallback((url: string): void => {
    // Prefer a native shell bridge when the desktop exposes one; otherwise ask the
    // browser for a new window (Web profiles open this in the system browser).
    const native = (window as unknown as { dsh?: { openExternal?: (target: string) => void } }).dsh
    try {
      if (native?.openExternal !== undefined) {
        native.openExternal(url)
        return
      }
    } catch {
      // fall through to window.open
    }
    window.open(url, '_blank', 'noopener,noreferrer')
  }, [])

  useEffect(() => {
    if (pullMenu === undefined) return
    const close = (): void => setPullMenu(undefined)
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') close() }
    document.addEventListener('click', close)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('keydown', onKey)
    }
  }, [pullMenu])

  const openPr = useCallback((workspace: PanelWorkspace, repo: PanelRepo, pull: PanelPull): void => {
    openReviewTarget({
      ...(sessionId === undefined ? {} : { sessionId }),
      workspace: workspace.name,
      slot: repo.name,
      base: pull.base,
      head: pull.branch,
      state: pull.state,
      number: pull.number,
      title: pull.title,
      url: pull.url,
    })
    try {
      ctx.sidebarRight?.openTab(REVIEW_TAB_ID)
      if (ctx.sidebarRight?.isExpanded?.() === false) ctx.sidebarRight.toggleExpanded?.()
    } catch {
      setError('无法打开右侧变更审查页签')
    }
  }, [sessionId, ctx])

  const openHistory = useCallback((workspace: PanelWorkspace, repo: PanelRepo): void => {
    openHistoryTarget({
      ...(sessionId === undefined ? {} : { sessionId }),
      workspace: workspace.name,
      slot: repo.name,
      title: `${repo.name} · 提交与改动`,
    })
    try {
      ctx.sidebarRight?.openTab(HISTORY_TAB_ID)
      if (ctx.sidebarRight?.isExpanded?.() === false) ctx.sidebarRight.toggleExpanded?.()
    } catch {
      setError('无法打开右侧提交页签')
    }
  }, [sessionId, ctx])

  const openPull = useCallback((url: string): void => {
    if (url === '') return
    try {
      const tabs = ctx.sidebarRight
      if (tabs !== undefined && typeof tabs.openTab === 'function') {
        tabs.openTab('browser', { params: { url } })
        return
      }
    } catch {
      // Fall through to the system browser when the in-app browser is absent.
    }
    window.open(url, '_blank', 'noopener,noreferrer')
  }, [ctx])

  const refreshRelease = useCallback(async (workspace: PanelWorkspace, repo: PanelRepo): Promise<void> => {
    setError(undefined)
    try {
      await integrationAction({ action: 'refresh', workspace: workspace.name, slot: repo.name, sessionId })
      await load(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load])

  const refreshReference = useCallback(async (workspace: PanelWorkspace, slot: string): Promise<void> => {
    setError(undefined)
    try {
      await referenceAction({ action: 'refresh', workspace: workspace.name, slot, sessionId })
      await load(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load])

  const removeReference = useCallback(async (workspace: PanelWorkspace, slot: string): Promise<void> => {
    setError(undefined)
    try {
      await referenceAction({ action: 'remove', workspace: workspace.name, slot, sessionId })
      await load(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load])

  const leaveHere = useCallback(async (): Promise<void> => {
    setError(undefined)
    try {
      await leaveWorkspace(sessionId)
      flash('已取消激活：工作目录回到项目根，Workspace 归属保留')
      await load(true)
      await loadSessions()
      await loadBindings()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load, loadSessions, loadBindings])

  const releaseHere = useCallback(async (workspace: PanelWorkspace): Promise<void> => {
    setError(undefined)
    try {
      await releaseWorkspace(workspace.dir, sessionId)
      await load(true)
      await loadSessions()
      await loadBindings()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load, loadSessions, loadBindings])

  /** Show a transient confirmation banner. */
  const flash = useCallback((text: string): void => {
    setNotice(text)
    window.setTimeout(() => setNotice(current => (current === text ? undefined : current)), 4000)
  }, [])

  /** Create or switch the short-lived branch of a detached contract worktree. */
  const saveDevBranch = useCallback(async (): Promise<void> => {
    if (branchEdit === undefined) return
    const slot = branchEdit.repo.name
    const branch = branchValue.trim()
    if (branch === '') return
    setBranchError(undefined)
    try {
      await switchDevBranch(branchEdit.workspace.name, slot, branch, sessionId)
      setBranchEdit(undefined)
      await load(true)
      flash(`${slot} 已切到分支 ${branch}`)
    } catch (reason) {
      setBranchError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [branchEdit, branchValue, sessionId, load, flash])

  const doBind = useCallback(async (path: string, takeover: boolean): Promise<void> => {
    setError(undefined)
    try {
      const result = await bindWorkspace(sessionId, path, takeover ? { takeover: true } : {})
      flash(`工作目录已切到 ${result.cwd}（下一轮上下文生效）`)
      setCreating(false)
      setPicking(false)
      setClaiming(undefined)
      await load(true)
      await loadBindings()
      await loadSessions()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load, loadBindings, loadSessions])

  const bind = useCallback(async (path: string, workspace: string): Promise<void> => {
    setError(undefined)
    try {
      const occupancy = await fetchOccupancy(sessionId, path)
      if (occupancy.sessions.length > 0) {
        setClaiming({ path, workspace, sessions: occupancy.sessions, mode: 'bind' })
        return
      }
      // The Workspace the user just activated is the one they are about to work
      // in, so open its card; its header is already on screen from the list.
      setExpanded(current => {
        if (current.has(workspace)) return current
        const next = new Set(current).add(workspace)
        writeExpandedNames(mode, next)
        return next
      })
      await doBind(path, false)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, doBind, mode])

  const newSession = useCallback(async (workspace: PanelWorkspace, takeover = false): Promise<void> => {
    setError(undefined)
    try {
      if (!takeover) {
        // Binding is exclusive: confirm before replacing another Session's ownership.
        const occupancy = await fetchOccupancy(sessionId, workspace.dir)
        if (occupancy.sessions.length > 0) {
          setClaiming({ path: workspace.dir, workspace: workspace.name, sessions: occupancy.sessions, mode: 'newsession' })
          return
        }
      }
      const result = await createSessionInWorkspace(workspace.name, sessionId, takeover ? { takeover: true } : {})
      setClaiming(undefined)
      await loadSessions(true)
      await load(true)
      await loadBindings()
      const released = result.released.length === 0 ? '' : `（原会话 ${result.released.length} 个已解绑并回到项目根）`
      const via = result.via === 'controller' ? '，走 DSH 原生创建' : ''
      // DSH keeps a conversation-less Session out of the sidebar tree until its
      // first prompt, so staying here would look like the Session never existed.
      const switched = openSession(ctx, result.sessionId)
      flash(switched
        ? `已切到新会话（工作目录 ${result.cwd}${via}）${released}：发第一条消息后它会出现在左侧会话树里`
        : `已创建会话（工作目录 ${result.cwd}${via}）${released}：发第一条消息后它才会出现在左侧会话树里`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, flash, loadSessions, load, loadBindings])

  const enterRepo = useCallback((workspace: PanelWorkspace, repo: PanelRepo): void => {
    void bind(repo.path, workspace.name)
  }, [bind])

  const addWorktree = useCallback((workspace: PanelWorkspace): void => {
    setCreatingFeature(workspace.name)
    setCreating(true)
  }, [])

  const removeWorktrees = useCallback(async (workspace: PanelWorkspace, mode: 'worktrees' | 'all' | 'single', slot?: string): Promise<void> => {
    setError(undefined)
    try {
      if (mode === 'single') {
        await deleteSingleWorktree(sessionId, workspace.name, slot ?? '')
      } else {
        await deleteWorktrees(sessionId, { workspace: workspace.name, mode })
      }
      await load(true)
      await loadPulls(false)
      await loadBindings()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load, loadPulls])

  const unbind = useCallback(async (): Promise<void> => {
    setError(undefined)
    try {
      await unbindWorkspace(sessionId)
      await load(true)
      await loadBindings()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load])

  const doSwitch = useCallback(async (path: string, takeover: boolean): Promise<void> => {
    setError(undefined)
    try {
      await switchWorktree(sessionId, path, takeover ? { takeover: true } : {})
      setClaiming(undefined)
      await load(true)
      await loadPulls(false)
      await loadBindings()
      await loadSessions()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load, loadPulls, loadBindings, loadSessions])

  const switchTo = useCallback(async (path: string): Promise<void> => {
    setError(undefined)
    try {
      const occupancy = await fetchOccupancy(sessionId, path)
      if (occupancy.sessions.length > 0) {
        const owner = workspaces.find(workspace => path === workspace.dir || path.startsWith(`${workspace.dir}/`))
        setClaiming({
          path,
          workspace: owner?.name ?? path.split('/').filter(Boolean).at(-1) ?? path,
          sessions: occupancy.sessions,
          mode: 'switch',
        })
        return
      }
      await doSwitch(path, false)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, workspaces, doSwitch])

  const forget = useCallback(async (path: string): Promise<void> => {
    setError(undefined)
    try {
      await forgetWorktreeRecord(sessionId, path)
      await loadBindings()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, loadBindings])

  const openDoc = useCallback(async (workspace: PanelWorkspace, doc: PanelDoc) => {
    setError(undefined)
    try {
      const document = await fetchDocument(sessionId, workspace.name, doc.path)
      setView({ workspace: workspace.name, doc: document })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId])

  /** Open a Workspace document in DSH's own document preview, with a raw-text fallback. */
  const openDocNative = useCallback((workspace: PanelWorkspace, doc: PanelDoc): void => {
    if (sessionId !== undefined) {
      try {
        if (ctx.sidebarRight?.openResource !== undefined) {
          ctx.sidebarRight.openResource(sessionFileAddress(sessionId, `${workspace.dir}/${doc.path}`))
          return
        }
      } catch {
        // Fall through to the panel's own reader.
      }
    }
    void openDoc(workspace, doc)
  }, [ctx, sessionId, openDoc])

  if (referenceAdding !== undefined) {
    return (
      <ReferencePanel
        sessionId={sessionId}
        workspace={referenceAdding.name}
        onCancel={() => setReferenceAdding(undefined)}
        onCreated={() => {
          setReferenceAdding(undefined)
          void load(true)
          void loadSessions()
          void loadBindings()
        }}
      />
    )
  }

  if (creating) {
    return (
      <div style={PANEL}>
        <CreatePanel
          sessionId={sessionId}
          initialFeature={creatingFeature}
          onCancel={() => setCreating(false)}
          onCreated={() => {
            setCreating(false)
            void load(true)
            void loadPulls(false)
          }}
        />
      </div>
    )
  }

  if (migrating !== undefined) {
    return (
      <div style={PANEL}>
        <div style={HEADER}>
          <strong style={{ flex: '1 1 auto' }}>迁移到新会话 · {migrating.workspace}</strong>
          <button type="button" style={buttonStyle()} onClick={() => setMigrating(undefined)}>取消</button>
        </div>
        <div style={CONTENT}>
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.8, marginBottom: 10 }}>
            {migrating.ownerLive
              ? <>当前绑定在「{migrating.ownerTitle || '未命名会话'}」的会话创建工作目录还是项目根。
                迁移会新建一个以这个 Workspace 为工作目录的会话，并把**最近 3 轮对话摘要**作为第一条消息带过去；
                原会话不会被删除，你确认新会话没问题后再归档它。</>
              : <>绑定的「{migrating.ownerTitle || '未命名会话'}」当前没在运行，读不到它的历史。
                确认后会在这个 Workspace 里新建一个会话并接管绑定，历史不复制。</>}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              style={primaryButton()}
              onClick={() => {
                const current = migrating
                setMigrating(undefined)
                void (async () => {
                  setError(undefined)
                  try {
                    const result = await migrateSession(current.workspace, sessionId, 3)
                    setMigrated({ previous: result.previous, previousTitle: current.ownerTitle })
                    await load(true)
                    await loadSessions()
                    await loadBindings()
                    await loadLegacy()
                    // The replacement is a Session of its own, so staying here would
                    // leave the user hunting for it in the sidebar.
                    const switched = openSession(ctx, result.sessionId)
                    const via = result.via === 'controller' ? '，走 DSH 原生创建' : ''
                    flash(switched
                      ? `已迁移并切到新会话：工作目录 ${result.cwd}${via}，带过去 ${result.turns} 轮摘要`
                      : `已迁移：新会话工作目录 ${result.cwd}（带过去 ${result.turns} 轮摘要${via}），在左侧「${current.workspace}」分组打开它`)
                  } catch (reason) {
                    setError(reason instanceof Error ? reason.message : String(reason))
                  }
                })()
              }}
            >
              {migrating.ownerLive ? '开始迁移' : '新建并接管'}
            </button>
            <button type="button" style={buttonStyle()} onClick={() => setMigrating(undefined)}>取消</button>
          </div>
        </div>
      </div>
    )
  }

  if (claiming !== undefined) {
    return (
      <div style={PANEL}>
        <div style={HEADER}>
          <strong style={{ flex: '1 1 auto' }}>接管 {claiming.workspace}</strong>
          <button type="button" style={buttonStyle()} onClick={() => setClaiming(undefined)}>取消</button>
        </div>
        <div style={CONTENT}>
          <div style={{ color: TOKEN.danger, fontSize: 12, lineHeight: 1.8, marginBottom: 10 }}>
            这个 Workspace 当前绑定在「{claiming.sessions.map(row => sessionName(row.sessionId)).join('、')}」。
          </div>
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.8, marginBottom: 10 }}>
            一个 Workspace 同一时刻只属于一个会话。继续会先解绑原会话（工作目录回到项目根目录），
            {claiming.mode === 'newsession' ? '再把新会话建在这个 Workspace 里' : '再把本会话绑定过来'}；原会话记住的 Workspace 列表不会丢。
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              style={primaryButton()}
              onClick={() => {
                if (claiming.mode === 'switch') void doSwitch(claiming.path, true)
                else if (claiming.mode === 'newsession') {
                  const target = workspaces.find(row => row.name === claiming.workspace)
                  if (target !== undefined) void newSession(target, true)
                } else void doBind(claiming.path, true)
              }}
            >
              {claiming.mode === 'switch'
                ? '解绑原会话并切换过去'
                : claiming.mode === 'newsession' ? '解绑原会话并新建会话' : '解绑它们并绑定到本会话'}
            </button>
            <button type="button" style={buttonStyle()} onClick={() => setClaiming(undefined)}>取消</button>
          </div>
        </div>
      </div>
    )
  }

  if (picking) {
    // Hide what this Session already owns, whether it is bound via cwd
    // (boundName) or only in the ledger; otherwise the list differs between
    // Sessions that sit in their Workspace and Sessions that do not.
    const candidates = workspaces.filter(workspace =>
      workspace.name !== boundName
      && (sessionId === undefined || workspace.owner !== sessionId))
    return (
      <div style={PANEL}>
        <div style={HEADER}>
          <strong style={{ flex: '1 1 auto' }}>绑定已有 Workspace</strong>
          <button type="button" style={buttonStyle()} onClick={() => setPicking(false)}>取消</button>
        </div>
        <div style={CONTENT}>
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7, marginBottom: 8 }}>
            选一个已有 Workspace 绑定到当前会话。已绑定其它会话的会显示「切换到本会话」，确认后会先解绑原会话。
          </div>
          {candidates.length === 0 && (
            <div style={{ color: TOKEN.muted, fontSize: 11.5 }}>
              没有可绑定的其它 Workspace；用「＋ 新建」建一个。
            </div>
          )}
          <div style={{ display: 'grid', gap: 6 }}>
            {candidates.map(workspace => (
              <div
                key={workspace.dir}
                style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 8, padding: '7px 9px', display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}
              >
                <span style={{ fontFamily: MONO, fontSize: 12, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {workspace.name}
                </span>
                <span style={{ color: TOKEN.muted, fontSize: 10.5, flex: 'none' }}>{workspace.repos.length} 仓库</span>
                <span
                  style={{
                    color: workspace.owner === sessionId ? TOKEN.muted : workspace.owner === undefined ? TOKEN.muted : TOKEN.danger,
                    fontSize: 10.5,
                    flex: 'none',
                    maxWidth: 220,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={workspace.owner === undefined ? undefined : sessionName(workspace.owner)}
                >
                  {workspace.owner === undefined
                    ? '未绑定'
                    : workspace.owner === sessionId
                      ? `本会话已绑定 · ${sessionName(workspace.owner)}`
                      : `已绑定 · ${sessionName(workspace.owner)}`}
                </span>
                {workspace.owner === sessionId
                  ? (
                    <button type="button" disabled style={buttonStyle()}>已绑定</button>
                  )
                  : (
                    <button
                      type="button"
                      style={buttonStyle()}
                      onClick={() => {
                        if (workspace.owner !== undefined) {
                          // Confirm the takeover in the shared page, then bind here.
                          setClaiming({
                            path: workspace.dir,
                            workspace: workspace.name,
                            sessions: [{ sessionId: workspace.owner, cwd: '' }],
                            mode: 'bind',
                          })
                          return
                        }
                        void bind(workspace.dir, workspace.name)
                      }}
                    >
                      {workspace.owner === undefined ? '绑定' : '切换到本会话'}
                    </button>
                  )}
              </div>
            ))}
          </div>
        </div>
      </div>
    )
  }

  if (branchEdit !== undefined) {
    const options: BranchOption[] = [
      ...(branchChoices?.remote ?? []).map(name => ({ value: name, label: name, hint: '远端' })),
      ...(branchChoices?.local ?? []).map(name => ({ value: name, label: name, hint: '本地' })),
    ]
    const devMode = branchEdit.mode === 'dev'
    return (
      <div style={PANEL}>
        <div style={HEADER}>
          <strong style={{ flex: '1 1 auto' }}>{devMode ? '开发分支' : '集成发布分支'} · {branchEdit.repo.name}</strong>
          <button type="button" style={buttonStyle()} onClick={() => setBranchEdit(undefined)}>取消</button>
        </div>
        <div style={CONTENT}>
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7, marginBottom: 8 }}>
            {devMode
              ? <>契约仓库创建时是 detached 的。要改契约时在这里建一个短生命周期的分支（默认 <code style={{ fontFamily: MONO }}>feat/&lt;Workspace 名&gt;</code>），改完提 PR、合并后打 tag。</>
              : <>团队共用的集成发布分支（例如 dev）。留空 = 直接用本 Workspace 的 feat 分支发布，不提示合并。
                插件只读取 <code style={{ fontFamily: MONO }}>origin/&lt;分支&gt;</code> 判断状态，不创建、不合并、不推送。</>}
          </div>
          {branchError !== undefined && <div style={{ color: TOKEN.danger, fontSize: 11, marginBottom: 6 }}>{branchError}</div>}
          <SearchSelect
            value={branchValue}
            options={options}
            placeholder={branchChoices === undefined ? '读取分支…' : '搜索已有分支…'}
            searchPlaceholder="搜索分支…"
            onChange={setBranchValue}
          />
          <input
            style={{ ...INPUT, fontFamily: MONO, fontSize: 11.5, marginTop: 6 }}
            placeholder="也可以直接输入分支名（例如 dev）"
            value={branchValue}
            onChange={event => setBranchValue(event.target.value)}
          />
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            {devMode ? (
              <button
                type="button"
                style={buttonStyle()}
                disabled={branchValue.trim() === ''}
                onClick={() => void saveDevBranch()}
              >
                创建 / 切换到这个分支
              </button>
            ) : (
              <>
                <button type="button" style={buttonStyle()} disabled={branchValue.trim() === ''} onClick={() => void saveBranchEdit('set')}>保存</button>
                <button type="button" style={buttonStyle()} onClick={() => void saveBranchEdit('clear')}>清除（直接发布）</button>
                <button type="button" style={buttonStyle()} disabled={branchValue.trim() === ''} onClick={() => void saveBranchEdit('apply-all')}>应用到全部开发仓库</button>
              </>
            )}
          </div>
        </div>
      </div>
    )
  }

  if (view !== undefined) {
    return <DocumentView workspace={view.workspace} doc={view.doc} onBack={() => setView(undefined)} />
  }

  const pullsOf = (workspace: PanelWorkspace): PanelFeaturePulls | undefined =>
    pulls?.workspaces.find(candidate => candidate.workspace === workspace.name)
  const session = mode === 'session'
  return (
    <div style={PANEL}>
      <div style={HEADER}>
        {/* The tab chip already names the plugin; this row is for humans, so it
            shows the Session title (never the raw id — that stays in the tooltip). */}
        {mode === 'admin' ? (
          <span style={{ flex: '1 1 auto', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>管理工作台</span>
            <span style={{ color: TOKEN.muted, fontSize: 10.5 }}>所有 Workspace · 与会话无关</span>
          </span>
        ) : (
          <>
            <span style={{ fontSize: 12.5, fontWeight: 600, flex: 'none' }}>会话</span>
            <span
              title={sessionId === undefined
                ? '侧栏没有正在显示的会话'
                : snapshot?.sessionLabel === undefined || snapshot.sessionLabel === ''
                  ? `会话 id：${sessionId}（Host 未提供标题，检查 sessionQuery 是否挂载）`
                  : `会话 id：${sessionId}`}
              style={{
                color: snapshot?.sessionLabel === undefined ? TOKEN.muted : TOKEN.text,
                fontSize: 11.5,
                flex: '1 1 auto',
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {snapshot?.sessionLabel !== undefined && snapshot.sessionLabel !== ''
                ? snapshot.sessionLabel
                : sessionId === undefined ? '（无）' : '未命名会话'}
            </span>
          </>
        )}
        {session && (
          <button type="button" style={ghostButton()} onClick={() => setPicking(true)}>绑定已有</button>
        )}
        <button type="button" style={primaryButton()} onClick={() => { setCreatingFeature(undefined); setCreating(true) }}>＋ 新建</button>
        <button
          type="button"
          style={ghostButton()}
          disabled={loading}
          title={snapshot?.root ?? ''}
          onClick={() => {
            void load(true)
            void loadPulls(false)
          }}
        >
          {loading ? '扫描中…' : '刷新'}
        </button>
      </div>
      {error !== undefined && (
        <div style={{ margin: '8px 12px 0', padding: '6px 8px', border: `1px solid ${TOKEN.border}`, borderRadius: 6, color: TOKEN.muted, fontSize: 11.5 }}>
          {error}
        </div>
      )}
      {superseded.filter(row => row.sessionId === sessionId).map(row => (
        <div key={row.sessionId} style={{
          margin: '8px 12px 0',
          padding: '6px 8px',
          border: `1px solid ${ACCENT}`,
          background: 'rgba(47,85,232,0.08)',
          borderRadius: 6,
          color: TOKEN.text,
          fontSize: 11.5,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
        }}>
          <span style={{ flex: '1 1 180px', lineHeight: 1.6 }}>
            本会话已迁移到「{row.targetTitle || shortSession(row.supersededBy)}」{row.workspace === undefined || row.workspace === '' ? '' : `（${row.workspace}）`}；
            确认那边没问题后可以归档本会话（可在会话列表恢复）。
          </span>
          <button
            type="button"
            style={ghostButton()}
            title="切到迁移后的会话"
            onClick={() => {
              if (!openSession(ctx, row.supersededBy)) flash('当前 Host 不提供会话切换，请在左侧列表打开那个会话')
            }}
          >
            打开新会话
          </button>
          <button
            type="button"
            style={ghostButton()}
            onClick={() => {
              void (async () => {
                try {
                  await archiveSession(row.sessionId)
                  flash('本会话已归档：可在会话列表的归档里恢复')
                  await loadLegacy()
                  await loadSessions()
                } catch (reason) {
                  setError(reason instanceof Error ? reason.message : String(reason))
                }
              })()
            }}
          >
            归档本会话
          </button>
        </div>
      ))}
      {migrated !== undefined && (
        <div style={{
          margin: '8px 12px 0',
          padding: '6px 8px',
          border: `1px solid ${ACCENT}`,
          background: 'rgba(47,85,232,0.08)',
          borderRadius: 6,
          color: TOKEN.text,
          fontSize: 11.5,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexWrap: 'wrap',
        }}>
          <span style={{ flex: '1 1 180px', lineHeight: 1.6 }}>
            已迁移出「{migrated.previousTitle || '未命名会话'}」；确认新会话没问题后可以归档旧会话（可在会话列表恢复）。
          </span>
          <button
            type="button"
            style={ghostButton()}
            onClick={() => {
              const previous = migrated.previous
              setMigrated(undefined)
              void (async () => {
                try {
                  await archiveSession(previous)
                  flash('旧会话已归档：可在会话列表的归档里恢复')
                  await loadSessions()
                } catch (reason) {
                  setError(reason instanceof Error ? reason.message : String(reason))
                }
              })()
            }}
          >
            归档旧会话
          </button>
          <button type="button" style={ghostButton()} onClick={() => setMigrated(undefined)}>稍后</button>
        </div>
      )}
      {notice !== undefined && (
        <div style={{
          margin: '8px 12px 0',
          padding: '6px 8px',
          border: `1px solid ${ACCENT}`,
          background: 'rgba(47,85,232,0.08)',
          borderRadius: 6,
          color: TOKEN.text,
          fontSize: 11.5,
        }}>
          {notice}
        </div>
      )}
      <div style={CONTENT}>
        {snapshot === undefined && loading && (
          <div style={{ color: TOKEN.muted, fontSize: 12 }}>正在扫描项目…</div>
        )}

        {session && snapshot !== undefined && bound === undefined && workspaces.every(workspace => workspace.owner !== sessionId) && (
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.8 }}>
            当前会话没有绑定 Workspace。
            <br />
            用「＋ 新建」建一组，或点「绑定已有」选一组已经存在的。
          </div>
        )}
        {session && (bindings?.entries?.length ?? 0) > 0 && workspaces.every(workspace => workspace.owner !== sessionId) && (
          <div style={{ marginBottom: 10 }}>
            {sectionLabel(`最近使用 · ${groupBindingEntries(bindings?.entries ?? [], bindings?.active?.path ?? '').length}`)}
            <BindingSwitcher
              entries={bindings?.entries ?? []}
              activePath={bindings?.active?.path ?? ''}
              onSwitch={path => void switchTo(path)}
              onForget={path => void forget(path)}
            />
          </div>
        )}
        {session && bound === undefined && workspaces.some(workspace => workspace.owner === sessionId) && (
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.8, marginBottom: 8 }}>
            当前工作目录不在任何 Workspace 里。本会话拥有 {workspaces.filter(workspace => workspace.owner === sessionId).length} 个 Workspace，点「激活这个 Workspace」进入。
          </div>
        )}
        {session && workspaces
          .filter(workspace => workspace.owner === sessionId || workspace.name === boundName)
          .sort((left, right) => (left.name === boundName ? -1 : 0) - (right.name === boundName ? -1 : 0))
          .map(workspace => {
            const isActive = workspace.name === boundName
            const ownedHere = workspace.owner === sessionId
            const occupied = workspace.owner !== undefined && !ownedHere
            return (
              <FeatureCard
                key={workspace.dir}
                workspace={workspace}
                nameOf={sessionName}
                selfSessionId={sessionId}
                pulls={pullsOf(workspace)}
                open={expanded.has(workspace.name)}
                onToggleOpen={() => toggleWorkspace(workspace.name)}
                onRetryDetail={() => retryDetail(workspace.name)}
                badge={isActive ? (occupied ? '被占用' : '当前') : '本会话'}
                warning={occupied
                  ? `当前目录在这个 Workspace 里，但它归属「${sessionName(workspace.owner ?? '')}」；点「接管到本会话」或先把目录移出去。`
                  : undefined}
                openOwner={occupied && workspace.owner !== undefined
                  ? { label: '打开归属会话', onOpen: () => {
                    if (!openSession(ctx, workspace.owner ?? '')) flash('当前 Host 不提供会话切换，请在左侧列表打开那个会话')
                  } }
                  : undefined}
                activate={isActive
                  ? (occupied ? { label: '接管到本会话', onActivate: () => void bind(workspace.dir, workspace.name) } : undefined)
                  : (ownedHere ? { label: '激活这个 Workspace', onActivate: () => void bind(workspace.dir, workspace.name) } : undefined)}
                onOpen={(row, doc) => openDocNative(row, doc)}
                onAdd={() => addWorktree(workspace)}
                onAddReference={() => setReferenceAdding(workspace)}
                onConfigureBranch={repo => void openBranchEdit(workspace, repo)}
                onDevBranch={repo => void openBranchEdit(workspace, repo, 'dev')}
                onRefreshReference={slot => void refreshReference(workspace, slot)}
                onRemoveReference={slot => void removeReference(workspace, slot)}
                onRefreshRelease={repo => void refreshRelease(workspace, repo)}
                onOpenHistory={openHistory}
                onEnterRepo={enterRepo}
                onNewSession={() => void newSession(workspace)}
                migrate={(() => {
                  const row = legacyBindings.find(candidate => candidate.workspace === workspace.name)
                  if (row === undefined) return undefined
                  return { ownerTitle: row.ownerTitle, onMigrate: () => setMigrating({ workspace: row.workspace, owner: row.owner, ownerTitle: row.ownerTitle, ownerLive: row.ownerLive !== false }) }
                })()}
                onOpenPull={openPr}
                onPullMenu={(event, url) => setPullMenu({ x: event.clientX, y: event.clientY, url })}
                onDelete={(mode, slot) => void removeWorktrees(workspace, mode, slot)}
                onRelease={ownedHere ? () => releaseHere(workspace) : undefined}
                onLeave={isActive && ownedHere ? () => void leaveHere() : undefined}
              />
            )
          })}

        {!session && snapshot !== undefined && workspaces.length === 0 && legacy.length === 0 && (
          <div style={{ color: TOKEN.muted, fontSize: 12, lineHeight: 1.7 }}>
            项目里还没有 Workspace。用「＋ 新建」建一个，或在会话里让 Agent 调
            <code style={{ fontFamily: MONO }}> workspace_create</code>。
          </div>
        )}
        {!session && workspaces.length > 0 && (
          <>
            {sectionLabel(`所有 Workspace · ${workspaces.length}`)}
            <div style={{ display: 'grid', gap: 8 }}>
              {/* This Session's Workspaces lead: the one it sits in, then the ones
                  it owns, then the rest alphabetically. */}
              {[...workspaces]
                .sort((left, right) => {
                  const rank = (workspace: PanelWorkspace): number =>
                    workspace.name === boundName ? 0 : workspace.owner === sessionId ? 1 : 2
                  return rank(left) - rank(right) || left.name.localeCompare(right.name)
                })
                .map(workspace => (
                <FeatureCard
                  key={workspace.dir}
                  workspace={workspace}
                  nameOf={sessionName}
                  selfSessionId={sessionId}
                  pulls={pullsOf(workspace)}
                  open={expanded.has(workspace.name)}
                  onToggleOpen={() => toggleWorkspace(workspace.name)}
                  onRetryDetail={() => retryDetail(workspace.name)}
                  badge={workspace.name === boundName ? '本会话' : undefined}
                  onOpen={(row, doc) => openDocNative(row, doc)}
                  onAdd={() => addWorktree(workspace)}
                onAddReference={() => setReferenceAdding(workspace)}
                onConfigureBranch={repo => void openBranchEdit(workspace, repo)}
                onDevBranch={repo => void openBranchEdit(workspace, repo, 'dev')}
                onRefreshReference={slot => void refreshReference(workspace, slot)}
                onRemoveReference={slot => void removeReference(workspace, slot)}
                onRefreshRelease={repo => void refreshRelease(workspace, repo)}
                onOpenHistory={openHistory}
                onEnterRepo={enterRepo}
                onNewSession={() => void newSession(workspace)}
                migrate={(() => {
                  const row = legacyBindings.find(candidate => candidate.workspace === workspace.name)
                  if (row === undefined) return undefined
                  return { ownerTitle: row.ownerTitle, onMigrate: () => setMigrating({ workspace: row.workspace, owner: row.owner, ownerTitle: row.ownerTitle, ownerLive: row.ownerLive !== false }) }
                })()}
                onOpenPull={openPr}
                onPullMenu={(event, url) => setPullMenu({ x: event.clientX, y: event.clientY, url })}
                  onDelete={(mode, slot) => void removeWorktrees(workspace, mode, slot)}
                  sessions={mode === 'admin' ? liveSessions : undefined}
                  onRequestSessions={() => void loadSessions(true)}
                  onAssignSession={async (targetSessionId, takeover) => {
                    const result = await assignWorkspace(workspace.dir, targetSessionId, takeover, sessionId)
                    await load(true)
                    await loadSessions()
                    await loadBindings()
                    return result.pending === true ? { pending: true } : {}
                  }}
                  onRelease={() => releaseHere(workspace)}
                />
              ))}
            </div>
          </>
        )}

        {pulls !== undefined && !pulls.tokenConfigured && (
          <div style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6, marginTop: 8 }}>
            PR 列未启用：打开 设置 → Workspace 填入 token 后刷新。
          </div>
        )}
        {pulls !== undefined && pulls.notes.length > 0 && (
          <div style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6, marginTop: 8 }}>
            {pulls.notes.join('；')}
          </div>
        )}

        {!session && (
          <section style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 9, padding: '8px 10px', marginTop: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" style={ghostButton()} disabled={legacyScanning} onClick={() => void scanLegacy()}>
                {legacyScanning ? '扫描中…' : '扫描遗留工作树'}
              </button>
              <span style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6 }}>
                {legacyScan === undefined
                  ? '按需扫描项目根目录，结果缓存 24 小时'
                  : legacyScan.cached
                    ? `缓存结果 · ${clockTime(legacyScan.scannedAt)} 扫描`
                    : `扫描于 ${clockTime(legacyScan.scannedAt)}`}
              </span>
            </div>
            {legacyScan !== undefined && legacy.length === 0 && (
              <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7, marginTop: 4 }}>
                项目根目录没有遗留工作树。
              </div>
            )}
          </section>
        )}

        {!session && legacy.length > 0 && (
          <section style={{ border: `1px solid ${TOKEN.danger}`, borderRadius: 9, padding: '8px 10px', marginTop: 12 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <strong style={{ fontSize: 12.5 }}>遗留工作树 · {legacy.length}</strong>
              <span style={{ color: TOKEN.muted, fontSize: 11 }}>仍直接躺在项目根目录</span>
            </div>
            <div style={{ margin: '6px 0 4px', color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.6 }}>
              用 <code style={{ fontFamily: MONO }}>workspace_migrate</code> 一次批量迁移（默认 dry-run 先出计划，
              确认后 <code style={{ fontFamily: MONO }}>dryRun: false</code> 执行，正在这些目录里的 Session 会自动切到新路径）；
              单个目录也可以用 <code style={{ fontFamily: MONO }}>workspace_adopt</code>。
            </div>
            {legacy.slice(0, 40).map(item => (
              <div key={item.path} style={{ display: 'flex', gap: 6, fontSize: 11.5, padding: '1px 0', overflow: 'hidden' }}>
                <span style={{ fontFamily: MONO, flex: 'none' }}>{item.repo}</span>
                <span style={{ color: TOKEN.muted, fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.path}>
                  {item.path}
                </span>
              </div>
            ))}
            {legacy.length > 40 && <div style={{ color: TOKEN.muted, fontSize: 11 }}>… 其余 {legacy.length - 40} 条略</div>}
          </section>
        )}

        {pullMenu !== undefined && (
          <div
            role="menu"
            style={{
              position: 'fixed',
              left: Math.max(8, Math.min(pullMenu.x, window.innerWidth - 210)),
              top: Math.max(8, Math.min(pullMenu.y, window.innerHeight - 128)),
              zIndex: 80,
              display: 'grid',
              gap: 1,
              minWidth: 152,
              background: TOKEN.popover,
              border: `1px solid ${TOKEN.border}`,
              borderRadius: 9,
              padding: 4,
              boxShadow: '0 10px 30px rgba(0,0,0,0.18), 0 2px 6px rgba(0,0,0,0.08)',
            }}
            onClick={event => event.stopPropagation()}
          >
            <MenuItem onSelect={() => { openPull(pullMenu.url); setPullMenu(undefined) }}>
              在 DSH 浏览器打开 PR
            </MenuItem>
            <MenuItem onSelect={() => { openExternal(pullMenu.url); setPullMenu(undefined) }}>
              在系统浏览器打开
            </MenuItem>
            <MenuItem
              onSelect={() => {
                const write = navigator.clipboard?.writeText(pullMenu.url)
                if (write !== undefined) void write.catch(() => undefined)
                setPullMenu(undefined)
              }}
            >
              复制链接
            </MenuItem>
          </div>
        )}
        {snapshot !== undefined && snapshot.scannedAt !== '' && (
          <div style={{ color: TOKEN.muted, fontSize: 10.5, marginTop: 8 }}>
            扫描于 {clockTime(snapshot.scannedAt)}
            {snapshot.pluginVersion === undefined || snapshot.pluginVersion === '' ? '' : ` · 插件 ${snapshot.pluginVersion}`}
            {' · UI '}
            {typeof __DSH_WORKBENCH_CLIENT_VERSION__ === 'string' ? __DSH_WORKBENCH_CLIENT_VERSION__ : '?'}
            {snapshot.truncated ? ' · 结果已截断' : ''}
          </div>
        )}
      </div>
    </div>
  )
}

/** The Session tab: only the worktrees this Session is bound to. */
export function PanelBody(props: { ctx: ClientContext, sessionId?: string }) {
  return (
    <ErrorBoundary label="工作台">
      <WorkbenchSurface ctx={props.ctx} mode="session" sessionId={props.sessionId} />
    </ErrorBoundary>
  )
}

/** The management tab: every other requirement plus the legacy worktrees. */
export function AdminBody(props: { ctx: ClientContext }) {
  return (
    <ErrorBoundary label="工作台管理">
      <WorkbenchSurface ctx={props.ctx} mode="admin" />
    </ErrorBoundary>
  )
}
