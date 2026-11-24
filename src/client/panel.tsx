/**
 * Right-sidebar panel of the feature workbench.
 *
 * It is a read-only view: features, the branch of every repository worktree,
 * the documents grouped by purpose, and worktrees still parked in the project
 * root. Choosing a document loads its text into the same panel.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type {
  PanelDoc,
  PanelDocument,
  PanelFeature,
  PanelFeaturePulls,
  PanelPull,
  PanelPulls,
  PanelSnapshot,
} from '../panel-types.js'
import { fetchDocument, fetchFeatures, fetchPulls } from './api.js'
import { buttonStyle, MONO, TOKEN } from './theme.js'
import type { ClientContext } from './types.js'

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
 * Group a feature's documents for display.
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
function DocRow(props: { doc: PanelDoc; depth?: number; onOpen: (doc: PanelDoc) => void }) {
  const { doc, depth = 0, onOpen } = props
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
      <span style={{ flex: 'none' }}>{doc.label}</span>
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
function PullRow(props: { pull: PanelPull; docs: number; depth?: number }) {
  const { pull, docs, depth = 0 } = props
  const [hover, setHover] = useState(false)
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex',
        alignItems: 'baseline',
        gap: 6,
        padding: `2px ${6 + depth * 14}px`,
        borderRadius: 5,
        background: hover ? TOKEN.hover : 'transparent',
        fontSize: 11.5,
        minWidth: 0,
      }}
    >
      <a
        href={pull.url === '' ? undefined : pull.url}
        target="_blank"
        rel="noreferrer"
        style={{ color: TOKEN.text, fontFamily: MONO, textDecoration: 'none', flex: 'none' }}
        title={pull.url}
      >
        #{pull.number}
      </a>
      <span style={{ color: TOKEN.muted, flex: 'none' }}>{stateLabel(pull.state)}</span>
      <span
        title={pull.title}
        style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' }}
      >
        {pull.title}
      </span>
      {docs > 0 && <span style={{ color: TOKEN.muted, flex: 'none' }}>{docs} 篇记录</span>}
    </div>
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

/** One feature node: repositories (with their PRs) then documents. */
function FeatureCard(props: {
  feature: PanelFeature
  pulls?: PanelFeaturePulls
  badge?: string
  onOpen: (feature: PanelFeature, doc: PanelDoc) => void
}) {
  const { feature, pulls, badge, onOpen } = props
  const [open, setOpen] = useState(true)
  const groups = useMemo(() => groupDocs(feature.docs), [feature.docs])
  const docCountOf = useCallback((number: number): number => {
    const key = String(number)
    return feature.docs.filter(doc => doc.pr === key).length
  }, [feature.docs])
  const pullsByRepo = useMemo(() => {
    const map = new Map<string, PanelFeaturePulls['repos'][number]>()
    for (const repoPulls of pulls?.repos ?? []) map.set(repoPulls.repo, repoPulls)
    return map
  }, [pulls])
  const hasDocs = feature.docs.length > 0
  const treeStyle: CSSProperties = {
    borderLeft: `1px solid ${TOKEN.border}`,
    marginLeft: 5,
    paddingLeft: 8,
    marginTop: 2,
  }
  return (
    <section style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 9, marginBottom: 10, overflow: 'hidden' }}>
      <button
        type="button"
        onClick={() => setOpen(current => !current)}
        style={{
          display: 'flex',
          alignItems: 'baseline',
          gap: 8,
          width: '100%',
          textAlign: 'left',
          appearance: 'none',
          border: 'none',
          background: TOKEN.surface,
          color: TOKEN.text,
          padding: '7px 10px',
          cursor: 'pointer',
          font: 'inherit',
        }}
      >
        <span aria-hidden="true" style={{ color: TOKEN.muted, fontFamily: MONO, flex: 'none', fontSize: 11 }}>
          {open ? '▾' : '▸'}
        </span>
        <strong style={{ fontFamily: MONO, fontSize: 12.5 }}>{feature.name}</strong>
        {badge !== undefined && (
          <span style={{ color: TOKEN.text, fontSize: 10.5, border: `1px solid ${TOKEN.border}`, borderRadius: 999, padding: '0 6px' }}>
            {badge}
          </span>
        )}
        <span style={{ color: TOKEN.muted, fontSize: 11 }}>
          {feature.repos.length} 仓库 · {feature.docs.length} 文档
        </span>
      </button>
      {open && (
        <div style={{ padding: '4px 10px 8px' }}>
          {feature.repos.length > 0 && (
            <>
              <div style={{ color: TOKEN.muted, fontSize: 11, padding: '2px 0' }}>仓库</div>
              {feature.repos.map((repo, index) => {
                const repoPulls = pullsByRepo.get(repo.name)
                const last = index === feature.repos.length - 1 && !hasDocs
                return (
                  <div key={repo.path} style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12, padding: '2px 0' }}>
                      <TreeGlyph last={last} />
                      <span style={{ fontFamily: MONO }}>{repo.name}</span>
                      <span style={{ color: TOKEN.muted, fontFamily: MONO, fontSize: 11 }}>
                        {repo.branch === '' ? '(detached)' : repo.branch}
                      </span>
                      {repo.dirty && (
                        <span
                          title="有未提交改动"
                          style={{ width: 6, height: 6, borderRadius: '50%', background: TOKEN.warning, display: 'inline-block' }}
                        />
                      )}
                      {repoPulls !== undefined && repoPulls.pulls.length > 0 && (
                        <span style={{ color: TOKEN.muted, fontSize: 11 }}>{repoPulls.pulls.length} PR</span>
                      )}
                    </div>
                    {(repoPulls?.pulls.length ?? 0) > 0 || repoPulls?.error !== undefined ? (
                      <div style={treeStyle}>
                        {repoPulls?.pulls.map(pull => (
                          <PullRow key={pull.number} pull={pull} docs={docCountOf(pull.number)} depth={1} />
                        ))}
                        {repoPulls?.error !== undefined && (
                          <div style={{ color: TOKEN.muted, fontSize: 11, padding: '1px 6px', lineHeight: 1.5 }}>
                            {repoPulls.error}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </>
          )}
          {hasDocs && (
            <>
              <div style={{ color: TOKEN.muted, fontSize: 11, padding: '4px 0 2px' }}>文档</div>
              <div style={treeStyle}>
                {groups.overview.map(doc => (
                  <DocRow key={doc.path} doc={doc} depth={1} onOpen={row => onOpen(feature, row)} />
                ))}
                {groups.prs.map(group => (
                  <div key={`pr-${group.pr}`} style={{ marginTop: 2 }}>
                    <div style={{ color: TOKEN.muted, fontSize: 11, padding: '2px 6px' }}>PR {group.pr}</div>
                    {group.docs.map(doc => (
                      <DocRow key={doc.path} doc={doc} depth={2} onOpen={row => onOpen(feature, row)} />
                    ))}
                  </div>
                ))}
                {groups.bugs.map(doc => (
                  <DocRow key={doc.path} doc={doc} depth={1} onOpen={row => onOpen(feature, row)} />
                ))}
                {groups.notes.map(doc => (
                  <DocRow key={doc.path} doc={doc} depth={1} onOpen={row => onOpen(feature, row)} />
                ))}
              </div>
            </>
          )}
          <div
            style={{
              padding: '4px 0 0',
              color: TOKEN.muted,
              fontFamily: MONO,
              fontSize: 10.5,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={feature.dir}
          >
            {feature.dir}
          </div>
        </div>
      )}
    </section>
  )
}

/** Document reader shown inside the panel. */
function DocumentView(props: {
  feature: string
  doc: PanelDocument
  onBack: () => void
}) {
  const { feature, doc, onBack } = props
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string>()
  const copy = () => {
    const write = navigator.clipboard?.writeText(`${feature}/${doc.path}`)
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
        <span style={{ fontFamily: MONO, fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' }} title={`${feature}/${doc.path}`}>
          {doc.path}
        </span>
        <button type="button" onClick={copy} style={buttonStyle(copied)}>{copied ? '已复制' : '复制路径'}</button>
      </div>
      <div style={{ color: TOKEN.muted, fontSize: 11, padding: '6px 12px 0', flex: 'none' }}>
        {feature} · {Math.max(1, Math.round(doc.bytes / 1024))} KB{doc.truncated ? ' · 已截断（仅显示前 512 KB）' : ''}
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

/** The panel body registered into `sidebar.right.pane.tab`. */
export function PanelBody({ ctx }: { ctx: ClientContext }) {
  const sessionId = useSessionId(ctx)
  const [snapshot, setSnapshot] = useState<PanelSnapshot>()
  const [pulls, setPulls] = useState<PanelPulls>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [view, setView] = useState<{ feature: string; doc: PanelDocument }>()

  const load = useCallback(async (refresh: boolean) => {
    setLoading(true)
    try {
      const next = await fetchFeatures(sessionId, refresh)
      setSnapshot(next)
      setError(undefined)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  const loadPulls = useCallback(async (refresh: boolean) => {
    try {
      setPulls(await fetchPulls(sessionId, refresh))
    } catch {
      // The PR column is optional: a missing Gitee token or endpoint must not
      // replace the local view, which remains fully usable.
    }
  }, [sessionId])

  useEffect(() => {
    setView(undefined)
    void load(false)
    void loadPulls(false)
  }, [load, loadPulls])

  const openDoc = useCallback(async (feature: PanelFeature, doc: PanelDoc) => {
    setError(undefined)
    try {
      const document = await fetchDocument(sessionId, feature.name, doc.path)
      setView({ feature: feature.name, doc: document })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId])

  if (view !== undefined) {
    return <DocumentView feature={view.feature} doc={view.doc} onBack={() => setView(undefined)} />
  }

  const features = snapshot?.features ?? []
  const legacy = snapshot?.legacy ?? []
  const boundName = snapshot?.boundFeature ?? ''
  const bound = features.find(feature => feature.name === boundName)
  const others = features.filter(feature => feature.name !== boundName)
  const [othersOpen, setOthersOpen] = useState(true)
  useEffect(() => {
    // A bound Session starts with the project list folded away; an unbound one
    // sees every feature, since it has nothing of its own to look at.
    setOthersOpen(boundName === '')
  }, [boundName])
  const pullsOf = (feature: PanelFeature): PanelFeaturePulls | undefined =>
    pulls?.features.find(candidate => candidate.feature === feature.name)
  return (
    <div style={PANEL}>
      <div style={HEADER}>
        <strong style={{ flex: 'none' }}>需求工作台</strong>
        <span
          style={{ color: TOKEN.muted, fontSize: 11, fontFamily: MONO, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={snapshot?.root}
        >
          {snapshot?.root ?? ''}
        </span>
        <button
          type="button"
          style={buttonStyle()}
          disabled={loading}
          onClick={() => {
            void load(true)
            void loadPulls(true)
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
      <div style={CONTENT}>
        {snapshot === undefined && loading && (
          <div style={{ color: TOKEN.muted, fontSize: 12 }}>正在扫描项目的工作树…</div>
        )}
        {snapshot !== undefined && features.length === 0 && legacy.length === 0 && (
          <div style={{ color: TOKEN.muted, fontSize: 12, lineHeight: 1.7 }}>
            还没有需求工作区。让 Agent 调用 <code style={{ fontFamily: MONO }}>feature_worktree_create</code> 建一个，
            它会在项目目录下创建 <code style={{ fontFamily: MONO }}>&lt;需求&gt;/&lt;仓库&gt;</code> 工作树并初始化 docs。
          </div>
        )}
        {bound !== undefined && (
          <div style={{ marginBottom: 10 }}>
            <div style={{ color: TOKEN.muted, fontSize: 11, marginBottom: 4 }}>本会话工作区</div>
            <FeatureCard
              feature={bound}
              pulls={pullsOf(bound)}
              badge="本会话"
              onOpen={(row, doc) => void openDoc(row, doc)}
            />
          </div>
        )}
        {snapshot !== undefined && boundName === '' && features.length > 0 && (
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.6, marginBottom: 8 }}>
            当前会话未绑定工作区：用 <code style={{ fontFamily: MONO }}>feature_worktree_create</code> 指定仓库（本地路径或 git URL）与分支建一个，
            或进入已有的 <code style={{ fontFamily: MONO }}>&lt;需求&gt;/&lt;仓库&gt;</code> 目录。
          </div>
        )}
        {others.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setOthersOpen(current => !current)}
              style={{ ...buttonStyle(), border: 'none', padding: '2px 0', background: 'transparent', color: TOKEN.muted, fontSize: 11 }}
            >
              {othersOpen ? '▾' : '▸'} {boundName === '' ? '项目需求' : '项目其他需求'} · {others.length}
            </button>
            {othersOpen && (
              <div style={{ marginTop: 6 }}>
                {others.map(feature => (
                  <FeatureCard
                    key={feature.dir}
                    feature={feature}
                    pulls={pullsOf(feature)}
                    onOpen={(row, doc) => void openDoc(row, doc)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
        {pulls !== undefined && !pulls.tokenConfigured && (
          <div style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6, marginBottom: 8 }}>
            Gitee PR 列未启用：打开 设置 → 需求工作台 填入 token 后刷新。
          </div>
        )}
        {pulls !== undefined && pulls.notes.length > 0 && (
          <div style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6, marginBottom: 8 }}>
            {pulls.notes.join('；')}
          </div>
        )}
        {legacy.length > 0 && (
          <section style={{ border: `1px solid ${TOKEN.warning}`, borderRadius: 9, padding: '8px 10px', marginTop: 4 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <strong style={{ fontSize: 12.5 }}>遗留工作树 · {legacy.length}</strong>
              <span style={{ color: TOKEN.muted, fontSize: 11 }}>仍直接躺在项目根目录</span>
            </div>
            <div style={{ margin: '6px 0 4px', color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.6 }}>
              用 <code style={{ fontFamily: MONO }}>feature_worktree_migrate</code> 一次批量迁移（默认 dry-run 先出计划，
              确认后 <code style={{ fontFamily: MONO }}>dryRun: false</code> 执行，正在这些目录里的 Session 会自动切到新路径）；
              单个目录也可以用 <code style={{ fontFamily: MONO }}>feature_worktree_adopt</code>。
            </div>
            {legacy.slice(0, 30).map(item => (
              <div key={item.path} style={{ display: 'flex', gap: 6, fontSize: 11.5, padding: '1px 0', overflow: 'hidden' }}>
                <span style={{ fontFamily: MONO, flex: 'none' }}>{item.repo}</span>
                <span style={{ color: TOKEN.muted, fontFamily: MONO, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.path}>
                  {item.path}
                </span>
              </div>
            ))}
            {legacy.length > 30 && <div style={{ color: TOKEN.muted, fontSize: 11 }}>… 其余 {legacy.length - 30} 条略</div>}
          </section>
        )}
        {snapshot !== undefined && (
          <div style={{ color: TOKEN.muted, fontSize: 10.5, marginTop: 8 }}>
            扫描于 {clockTime(snapshot.scannedAt)}
            {snapshot.truncated ? ' · 结果已截断' : ''}
          </div>
        )}
      </div>
    </div>
  )
}