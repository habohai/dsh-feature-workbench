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
  LocalRepository,
  PanelDoc,
  PanelDocument,
  PanelFeature,
  PanelFeaturePulls,
  PanelPull,
  PanelPulls,
  PanelSnapshot,
} from '../panel-types.js'
import { bindWorkspace, createWorkspace, deleteSingleWorktree, deleteWorktrees, fetchDocument, fetchFeatures, fetchLocalRepositories, fetchPulls, unbindWorkspace } from './api.js'
import type { CreatedWorkspace } from './api.js'
import { ErrorBoundary } from './boundary.js'
import { buttonStyle, fieldRow, INPUT, MONO, TOKEN } from './theme.js'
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
  onBind: (path: string) => void
  onAdd?: () => void
  onDelete?: (mode: 'worktrees' | 'all' | 'single', slot?: string) => void
  onUnbind?: () => void
}) {
  const { feature, pulls, badge, onOpen, onBind, onAdd, onDelete, onUnbind } = props
  const [open, setOpen] = useState(true)
  const [confirming, setConfirming] = useState(false)
  const [removingSlot, setRemovingSlot] = useState<string>()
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
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, background: TOKEN.surface, padding: '7px 10px' }}>
        <button
          type="button"
          onClick={() => setOpen(current => !current)}
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: 8,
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
        {onUnbind !== undefined && badge !== undefined && (
          <button
            type="button"
            title="把本会话的工作目录切回项目根目录（不动任何文件）"
            onClick={(event) => {
              event.stopPropagation()
              onUnbind()
            }}
            style={{ appearance: 'none', border: 'none', background: 'transparent', color: TOKEN.muted, fontSize: 10.5, padding: 0, cursor: 'pointer', flex: 'none' }}
          >
            解绑
          </button>
        )}
        {badge === undefined && onBind !== undefined && (
          <button
            type="button"
            title="把本会话绑定到这组 Worktrees"
            onClick={(event) => {
              event.stopPropagation()
              onBind(feature.dir)
            }}
            style={{ appearance: 'none', border: 'none', background: 'transparent', color: TOKEN.muted, fontSize: 10.5, padding: 0, cursor: 'pointer', flex: 'none' }}
          >
            绑定 Worktrees
          </button>
        )}
        {onAdd !== undefined && (
          <button
            type="button"
            title="给这组 worktrees 添加仓库或契约仓 slot"
            onClick={(event) => {
              event.stopPropagation()
              onAdd()
            }}
            style={{ appearance: 'none', border: 'none', background: 'transparent', color: TOKEN.muted, fontSize: 10.5, padding: 0, cursor: 'pointer', flex: 'none' }}
          >
            添加仓库
          </button>
        )}
        {onDelete !== undefined && (
          <button
            type="button"
            title="删除这组 worktrees"
            onClick={(event) => {
              event.stopPropagation()
              setConfirming(current => !current)
            }}
            style={{ appearance: 'none', border: 'none', background: 'transparent', color: TOKEN.muted, fontSize: 10.5, padding: 0, cursor: 'pointer', flex: 'none' }}
          >
            删除
          </button>
        )}
      </div>
      {removingSlot !== undefined && (
        <div style={{ padding: '8px 10px', fontSize: 11.5 }}>
          移除 {removingSlot} 的工作树目录？分支和 docs 保留，有未提交改动会拒绝。
          <button type="button" style={buttonStyle()} onClick={() => { onDelete?.('single', removingSlot); setRemovingSlot(undefined) }}>确认移除</button>
          <button type="button" style={buttonStyle()} onClick={() => setRemovingSlot(undefined)}>取消</button>
        </div>
      )}
      {confirming && (
        <div style={{ borderTop: `1px solid ${TOKEN.border}`, background: TOKEN.surface, padding: '6px 10px', fontSize: 11.5 }}>
          <div>删除 <code style={{ fontFamily: MONO }}>{feature.name}</code>？未提交改动会被拒绝，分支默认保留。</div>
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
          {feature.repos.length > 0 && (
            <>
              <div style={{ color: TOKEN.muted, fontSize: 11, padding: '2px 0' }}>仓库 / slot</div>
              {feature.repos.map((repo, index) => {
                const repoPulls = pullsByRepo.get(repo.name)
                const last = index === feature.repos.length - 1 && !hasDocs
                return (
                  <div key={repo.path} style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontSize: 12, padding: '2px 0' }}>
                      <TreeGlyph last={last} />
                      <span style={{ fontFamily: MONO }}>{repo.name}</span>
                      {repo.repository !== undefined && repo.repository !== repo.name && (
                        <span style={{ color: TOKEN.muted, fontSize: 10.5 }}>({repo.repository})</span>
                      )}
                      <span style={{ color: TOKEN.muted, fontFamily: MONO, fontSize: 11 }}>
                        {repo.branch === '' ? '(detached)' : repo.branch}
                      </span>
                      {repo.dirty && (
                        <span
                          title="有未提交改动"
                          style={{ width: 6, height: 6, borderRadius: '50%', background: TOKEN.warning, display: 'inline-block' }}
                        />
                      )}
                      <button
                        type="button"
                        title="把本会话的工作目录切到这个工作树"
                        onClick={(event) => {
                          event.stopPropagation()
                          onBind(repo.path)
                        }}
                        style={{ appearance: 'none', border: 'none', background: 'transparent', color: TOKEN.muted, fontSize: 10.5, padding: 0, cursor: 'pointer', flex: 'none' }}
                      >
                        绑定
                      </button>
                      <button
                        type="button"
                        title="移除这个 worktree slot（默认保留分支）"
                        onClick={(event) => {
                          event.stopPropagation()
                          setRemovingSlot(repo.name)
                        }}
                        style={{ appearance: 'none', border: 'none', background: 'transparent', color: TOKEN.muted, fontSize: 10.5, padding: 0, cursor: 'pointer', flex: 'none' }}
                      >
                        移除
                      </button>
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

/** Inline form that creates a workspace and optionally enters it. */
function CreatePanel(props: { sessionId?: string; initialFeature?: string; onCancel: () => void; onCreated: () => void }) {
  const { sessionId, initialFeature, onCancel, onCreated } = props
  const [repos, setRepos] = useState<LocalRepository[]>()
  const [fetchFirst, setFetchFirst] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [extra, setExtra] = useState('')
  const [feature, setFeature] = useState(initialFeature ?? '')
  const [branches, setBranches] = useState<Record<string, string>>({})
  const [slots, setSlots] = useState<Record<string, string>>({})
  const [bases, setBases] = useState<Record<string, string>>({})
  const [enter, setEnter] = useState(initialFeature === undefined)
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
    loadRepos(false)
  }, [loadRepos])

  const extraSources = extra.split('\n').map(line => line.trim()).filter(line => line !== '')
  const chosen = (repos ?? []).filter(repo => picked[repo.path] === true)
  // Every entry carries its own branch: repositories of one requirement often
  // live on different branches, so there is no meaningful "shared branch".
  const baseOf = (repo: LocalRepository): string => {
    const pickedBase = bases[repo.path]
    if (pickedBase !== undefined && pickedBase !== '') return pickedBase
    return repo.currentBranch ?? repo.defaultBranch ?? 'HEAD'
  }
  const entries = [
    ...chosen.map(repo => ({ key: `local:${repo.name}`, label: repo.name, name: repo.name, source: repo.path, base: baseOf(repo) })),
    ...extraSources.map((source, index) => ({ key: `src:${index}:${source}`, label: source, name: undefined, source, base: undefined })),
  ]
  const total = entries.length

  const submit = async (): Promise<void> => {
    if (feature.trim() === '') {
      setError('先填需求名，例如 feat-dcu-mlu')
      return
    }
    if (total === 0) {
      setError('至少选一个本地仓库，或粘贴一个 git URL / 本地路径')
      return
    }
    setBusy(true)
    setError(undefined)
    try {
      const outcome = await createWorkspace(sessionId, {
        feature: feature.trim(),
        repos: entries.map(entry => {
          const branch = (branches[entry.key] ?? '').trim()
          const slot = (slots[entry.key] ?? '').trim()
          return {
            ...(entry.name === undefined ? {} : { name: entry.name }),
            ...(slot === '' ? {} : { slot }),
            source: entry.source,
            ...(entry.base === undefined ? {} : { base: entry.base }),
            ...(branch === '' ? {} : { branch }),
          }
        }),
        enter,
        fetch: fetchFirst,
      })
      if (outcome.ok) {
        onCreated()
        return
      }
      // Per-repository failures are the norm (a branch already checked out
      // elsewhere, a locked worktree); showing them beats an apparently
      // successful create that produced nothing.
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
          <strong style={{ flex: '1 1 auto' }}>创建结果</strong>
          <button type="button" style={buttonStyle()} onClick={onCreated}>关闭</button>
        </div>
        <div style={CONTENT}>
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.6, marginBottom: 8 }}>
            目录与文档已建好，但有些仓库没建成工作树：
          </div>
          {result.repos.map(row => (
            <div key={row.name} style={{ marginBottom: 8 }}>
              <div style={{ fontSize: 12 }}>
                <span style={{ fontFamily: MONO }}>{row.name}</span>
                <span style={{ marginLeft: 6, color: row.status === 'failed' ? TOKEN.warning : TOKEN.muted, fontSize: 11 }}>
                  {row.status}
                </span>
                <span style={{ marginLeft: 6, fontFamily: MONO, fontSize: 10.5, color: TOKEN.muted }}>[{row.branch}]</span>
              </div>
              {row.error !== undefined && row.error !== '' && (
                <div style={{ color: TOKEN.warning, fontSize: 11.5, lineHeight: 1.6 }}>{row.error}</div>
              )}
            </div>
          ))}
          {result.warnings.map(warning => (
            <div key={warning} style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6 }}>{warning}</div>
          ))}
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <button type="button" style={buttonStyle()} onClick={() => setResult(undefined)}>改分支后重试</button>
            <button type="button" style={buttonStyle()} onClick={onCreated}>关闭</button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div style={{ ...HEADER }}>
        <strong style={{ flex: '1 1 auto' }}>{initialFeature === undefined ? '新建 worktrees' : `添加仓库 · ${initialFeature}`}</strong>
        <button type="button" style={buttonStyle()} onClick={onCancel}>取消</button>
      </div>
      <div style={CONTENT}>
        <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.6, marginBottom: 8 }}>
          选仓库（或粘贴 Gitee/本地地址）→ 填需求名 → 创建。分支留空时自动建
          <code style={{ fontFamily: MONO }}> feat/&lt;需求&gt;</code>，填了则复用已有分支。
        </div>
        {fieldRow('需求名', '如 feat-dcu-mlu', (
          <input
            type="text"
            value={feature}
            readOnly={initialFeature !== undefined}
            placeholder="feat-dcu-mlu"
            onChange={event => setFeature(event.target.value)}
            style={{ ...INPUT, maxWidth: 260 }}
          />
        ))}
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 11, margin: '2px 0 4px' }}>
          <span style={{ color: TOKEN.muted }}>Git 仓库</span>
          <label style={{ display: 'flex', gap: 4, alignItems: 'center', color: TOKEN.muted }}>
            <input
              type="checkbox"
              checked={fetchFirst}
              onChange={event => setFetchFirst(event.target.checked)}
            />
            先 fetch origin（落后数才准）
          </label>
          <button
            type="button"
            style={buttonStyle()}
            disabled={refreshing}
            onClick={() => loadRepos(fetchFirst)}
          >
            {refreshing ? '刷新中…' : '刷新列表'}
          </button>
        </div>
        <div style={{ maxHeight: 180, overflow: 'auto', border: `1px solid ${TOKEN.border}`, borderRadius: 6, padding: 6 }}>
          {repos === undefined && <div style={{ color: TOKEN.muted, fontSize: 11 }}>读取中…</div>}
          {repos !== undefined && repos.length === 0 && (
            <div style={{ color: TOKEN.muted, fontSize: 11 }}>项目根目录下没有可用的主检出，直接粘贴地址吧。</div>
          )}
          {(repos ?? []).map((repo, index) => {
            const previous = (repos ?? [])[index - 1]
            const showGroup = repo.group !== '' && (previous === undefined || previous.group !== repo.group)
            return (
              <div key={repo.path}>
                {showGroup && (
                  <div style={{ color: TOKEN.muted, fontSize: 10.5, margin: '4px 0 1px' }}>{repo.group}/</div>
                )}
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, padding: '1px 0', paddingLeft: repo.group === '' ? 0 : 8 }}>
                  <input
                    type="checkbox"
                    checked={picked[repo.path] === true}
                    onChange={event => setPicked(current => ({ ...current, [repo.path]: event.target.checked }))}
                  />
                  <span style={{ fontFamily: MONO }}>{repo.name}</span>
                  <select
                    value={baseOf(repo)}
                    disabled={picked[repo.path] !== true}
                    title="开发分支（feat/<需求>）从这条基线拉出"
                    onChange={event => setBases(current => ({ ...current, [repo.path]: event.target.value }))}
                    style={{ ...INPUT, maxWidth: 190, fontSize: 11, padding: '1px 4px' }}
                  >
                    {[
                      ...(repo.currentBranch === undefined ? [] : [{ value: repo.currentBranch, label: `当前 ${repo.currentBranch}` }]),
                      ...(repo.defaultBranch === undefined ? [] : [{ value: repo.defaultBranch, label: `主干 ${repo.defaultBranch}` }]),
                      ...(repo.branches ?? [])
                        .filter(branch => branch !== repo.currentBranch && branch !== repo.defaultBranch)
                        .map(branch => ({ value: branch, label: branch })),
                    ].map(option => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                  {repo.dirty && (
                    <span style={{ color: TOKEN.warning, fontSize: 10.5 }} title="未提交改动留在主检出，不会被复制">
                      ● 未提交
                    </span>
                  )}
                  {repo.behind !== undefined && repo.behind > 0 && (
                    <span style={{ color: TOKEN.muted, fontSize: 10.5 }} title="落后默认主干（勾选「先 fetch」可刷新）">
                      落后 {repo.behind}
                    </span>
                  )}
                  {repo.origin !== '' && (
                    <span style={{ color: TOKEN.muted, fontSize: 10.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {repo.origin}
                    </span>
                  )}
                </label>
              </div>
            )
          })}
        </div>
        <div style={{ color: TOKEN.muted, fontSize: 11, margin: '8px 0 4px' }}>或粘贴地址 / 路径（一行一个，缺本地时自动 clone）</div>
        <textarea
          rows={2}
          value={extra}
          placeholder={'https://gitee.com/acme/taichu-info.git\ngit@gitee.com:acme/taichu-info-api.git'}
          onChange={event => setExtra(event.target.value)}
          style={{ ...INPUT, resize: 'vertical', lineHeight: 1.6 }}
        />
        {entries.length > 0 && (
          <>
            <div style={{ color: TOKEN.muted, fontSize: 11, margin: '8px 0 4px' }}>
              已选 {entries.length} 个仓库：每个仓库可单独指定分支（留空 = 自动新建 feat/&lt;需求&gt;）
            </div>
            <div style={{ border: `1px solid ${TOKEN.border}`, borderRadius: 6, padding: 6 }}>
              {entries.map(entry => (
                <div key={entry.key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '2px 0' }}>
                  <span style={{ fontFamily: MONO, fontSize: 11.5, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={entry.source}>
                    {entry.label}
                  </span>
                  <input
                    type="text"
                    value={slots[entry.key] ?? ''}
                    placeholder="slot（默认仓库名）"
                    onChange={event => setSlots(current => ({ ...current, [entry.key]: event.target.value }))}
                    style={{ ...INPUT, maxWidth: 170 }}
                  />
                  <input
                    type="text"
                    value={branches[entry.key] ?? ''}
                    placeholder="自动 feat/<需求>"
                    onChange={event => setBranches(current => ({ ...current, [entry.key]: event.target.value }))}
                    style={{ ...INPUT, maxWidth: 220 }}
                  />
                </div>
              ))}
            </div>
          </>
        )}
        <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 12.5, margin: '4px 0 8px' }}>
          <input type="checkbox" checked={enter} onChange={event => setEnter(event.target.checked)} />
          创建后进入第一个 worktree（绑定到本会话）
        </label>
        {error === undefined ? null : (
          <div style={{ color: TOKEN.warning, fontSize: 11.5, lineHeight: 1.6, marginBottom: 6 }}>{error}</div>
        )}
        <button type="button" style={buttonStyle()} disabled={busy} onClick={() => void submit()}>
          {busy ? '创建中…' : total === 0 ? '创建' : `创建（${total} 个仓库）`}
        </button>
      </div>
    </div>
  )
}

/** The panel body registered into `sidebar.right.pane.tab`. */
export function PanelBody(props: { ctx: ClientContext }) {
  return (
    <ErrorBoundary label="Worktrees">
      <PanelBodyInner {...props} />
    </ErrorBoundary>
  )
}

/** Panel implementation; the exported component adds the error boundary. */
function PanelBodyInner({ ctx }: { ctx: ClientContext }) {
  const sessionId = useSessionId(ctx)
  const [snapshot, setSnapshot] = useState<PanelSnapshot>()
  const [pulls, setPulls] = useState<PanelPulls>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [view, setView] = useState<{ feature: string; doc: PanelDocument }>()
  const [creating, setCreating] = useState(false)
  const [creatingFeature, setCreatingFeature] = useState<string>()
  const [othersOpen, setOthersOpen] = useState(true)
  // Derived before the hooks below so the effect can depend on it; every hook
  // must stay above the early returns, otherwise opening the create form or a
  // document renders fewer hooks than the previous render.
  const boundName = snapshot?.boundFeature ?? ''
  useEffect(() => {
    // A bound Session starts with the project list folded away; an unbound one
    // sees every feature, since it has nothing of its own to look at.
    setOthersOpen(boundName === '')
  }, [boundName])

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

  const bind = useCallback(async (path: string): Promise<void> => {
    setError(undefined)
    try {
      await bindWorkspace(sessionId, path)
      setCreating(false)
      await load(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load])

  const addWorktree = useCallback((feature: PanelFeature): void => {
    setCreatingFeature(feature.name)
    setCreating(true)
  }, [])

  const removeWorktrees = useCallback(async (feature: PanelFeature, mode: 'worktrees' | 'all' | 'single', slot?: string): Promise<void> => {
    setError(undefined)
    try {
      if (mode === 'single') {
        await deleteSingleWorktree(sessionId, feature.name, slot ?? '')
      } else {
        await deleteWorktrees(sessionId, { feature: feature.name, mode })
      }
      await load(true)
      await loadPulls(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load, loadPulls])

  const unbind = useCallback(async (): Promise<void> => {
    setError(undefined)
    try {
      await unbindWorkspace(sessionId)
      await load(true)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId, load])

  const openDoc = useCallback(async (feature: PanelFeature, doc: PanelDoc) => {
    setError(undefined)
    try {
      const document = await fetchDocument(sessionId, feature.name, doc.path)
      setView({ feature: feature.name, doc: document })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [sessionId])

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
            void loadPulls(true)
          }}
        />
      </div>
    )
  }

  if (view !== undefined) {
    return <DocumentView feature={view.feature} doc={view.doc} onBack={() => setView(undefined)} />
  }

  const features = snapshot?.features ?? []
  const legacy = snapshot?.legacy ?? []
  const bound = features.find(feature => feature.name === boundName)
  const others = features.filter(feature => feature.name !== boundName)
  const pullsOf = (feature: PanelFeature): PanelFeaturePulls | undefined =>
    pulls?.features.find(candidate => candidate.feature === feature.name)
  return (
    <div style={PANEL}>
      <div style={HEADER}>
        <strong style={{ flex: 'none' }}>Worktrees</strong>
        <span
          style={{ color: TOKEN.muted, fontSize: 11, fontFamily: MONO, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={snapshot?.root}
        >
          {snapshot?.root ?? ''}
        </span>
        <button type="button" style={buttonStyle()} onClick={() => { setCreatingFeature(undefined); setCreating(true) }}>＋ 新建</button>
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
            还没有 worktrees。让 Agent 调用 <code style={{ fontFamily: MONO }}>feature_worktree_create</code> 建一个，
            它会在项目目录下创建 <code style={{ fontFamily: MONO }}>&lt;需求&gt;/&lt;仓库&gt;</code> 工作树并初始化 docs。
          </div>
        )}
        {bound !== undefined && (
          <div style={{ marginBottom: 10 }}>
            <div style={{ color: TOKEN.muted, fontSize: 11, marginBottom: 4 }}>本会话 worktrees</div>
            <FeatureCard
              feature={bound}
              pulls={pullsOf(bound)}
              badge="本会话"
              onOpen={(row, doc) => void openDoc(row, doc)}
              onBind={path => void bind(path)}
              onAdd={() => addWorktree(bound)}
              onDelete={(mode, slot) => void removeWorktrees(bound, mode, slot)}
              onUnbind={() => void unbind()}
            />
          </div>
        )}
        {snapshot !== undefined && boundName === '' && features.length > 0 && (
          <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.6, marginBottom: 8 }}>
            当前会话未绑定 worktrees：用上面的「＋ 新建」建一个，或在下面任一仓库点「绑定」把本会话切进去；
            也可以让 Agent 调 <code style={{ fontFamily: MONO }}>feature_worktree_create</code>。
          </div>
        )}
        {others.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setOthersOpen(current => !current)}
              style={{ ...buttonStyle(), border: 'none', padding: '2px 0', background: 'transparent', color: TOKEN.muted, fontSize: 11 }}
            >
              {othersOpen ? '▾' : '▸'} {boundName === '' ? '项目 worktrees' : '项目其他 worktrees'} · {others.length}
            </button>
            {othersOpen && (
              <div style={{ marginTop: 6 }}>
                {others.map(feature => (
                  <FeatureCard
                    key={feature.dir}
                    feature={feature}
                    pulls={pullsOf(feature)}
                    onOpen={(row, doc) => void openDoc(row, doc)}
                    onBind={path => void bind(path)}
                    onAdd={() => addWorktree(feature)}
                    onDelete={(mode, slot) => void removeWorktrees(feature, mode, slot)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
        {pulls !== undefined && !pulls.tokenConfigured && (
          <div style={{ color: TOKEN.muted, fontSize: 11, lineHeight: 1.6, marginBottom: 8 }}>
            Gitee PR 列未启用：打开 设置 → Worktrees 填入 token 后刷新。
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