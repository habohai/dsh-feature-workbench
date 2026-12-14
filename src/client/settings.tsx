/**
 * Settings page of the workspace workbench.
 *
 * Two independent concerns share this card: the plugin's own configuration
 * (written to the profile patch through the configuration editor) and the Gitee
 * token (written to the credential store; only its status is ever shown).
 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { GiteeTokenStatus, SettingsSnapshot, WorkbenchConfigValues } from '../panel-types.js'
import { clearGiteeToken, fetchSettings, saveGiteeToken, saveSettings } from './api.js'
import { buttonStyle, fieldRow, INPUT, MONO, TOKEN } from './theme.js'
import { ErrorBoundary } from './boundary.js'

/** Feedback shown under the form. */
interface Message {
  tone: 'ok' | 'error'
  text: string
}

/**
 * Describe the token status without exposing the value.
 * @param token - credential status.
 * @returns a short line.
 */
function tokenSummary(token: GiteeTokenStatus): string {
  if (!token.configured) return '未配置 token'
  const source = token.source === undefined || token.source === '' ? '' : `（来源：${token.source}）`
  const writable = token.writable ? '' : ' · 只读来源，无法在页面上修改'
  const masked = token.masked === undefined ? '' : ` · ${token.masked}`
  return `已配置${source}${masked}${writable}`
}

/** One Gitee instance row: status plus its own token controls. */
function TokenHostRow(props: {
  status: GiteeTokenStatus
  draft: string
  busy: boolean
  onDraft: (value: string) => void
  onSave: () => void
  onClear: () => void
}): ReactNode {
  const { status, draft, busy, onDraft, onSave, onClear } = props
  return (
    <div style={{ borderTop: `1px solid ${TOKEN.border}`, paddingTop: 8, marginTop: 8 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <code style={{ fontFamily: MONO, fontSize: 12.5 }}>{status.host}</code>
        <span style={{ color: status.configured ? TOKEN.text : TOKEN.muted, fontSize: 11.5 }}>
          {tokenSummary(status)}
        </span>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 5 }}>
        <input
          type="password"
          autoComplete="off"
          placeholder={status.configured ? '输入新 token 覆盖' : '粘贴该实例的 access token'}
          value={draft}
          onChange={event => onDraft(event.target.value)}
          style={INPUT}
        />
        <button type="button" style={buttonStyle()} disabled={busy || draft.trim() === ''} onClick={onSave}>
          保存
        </button>
        <button type="button" style={buttonStyle()} disabled={busy || !status.configured} onClick={onClear}>
          清除
        </button>
      </div>
    </div>
  )
}

/** The settings card registered into the `settings.section` slot. */
export function SettingsCard(): ReactNode {
  return (
    <ErrorBoundary label="工作台设置">
      <SettingsCardInner />
    </ErrorBoundary>
  )
}

/** Settings implementation; the exported component adds the error boundary. */
function SettingsCardInner(): ReactNode {
  const [snapshot, setSnapshot] = useState<SettingsSnapshot>()
  const [values, setValues] = useState<WorkbenchConfigValues>()
  const [tokenDrafts, setTokenDrafts] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Message>()

  const load = useCallback(async () => {
    setBusy(true)
    try {
      const next = await fetchSettings()
      setSnapshot(next)
      setValues(next.config)
      setMessage(undefined)
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const patch = (next: Partial<WorkbenchConfigValues>): void => {
    setValues(current => (current === undefined ? current : { ...current, ...next }))
  }

  const save = async (): Promise<void> => {
    if (values === undefined) return
    setBusy(true)
    try {
      const next = await saveSettings(values)
      setSnapshot(next)
      setValues(next.config)
      setMessage({ tone: 'ok', text: '已保存：插件会立即用新配置重新加载，Agent 约定段落同步更新。' })
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }

  const saveToken = async (host: string): Promise<void> => {
    setBusy(true)
    try {
      const status = await saveGiteeToken(host, tokenDrafts[host] ?? '')
      setSnapshot(current => current === undefined ? current : {
        ...current,
        tokens: current.tokens.map(entry => (entry.host === host ? status : entry)),
      })
      setTokenDrafts(current => ({ ...current, [host]: '' }))
      setMessage({ tone: 'ok', text: `${host} 的 token 已保存：打开面板点「刷新」即可看到 PR 列。` })
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }

  const clearToken = async (host: string): Promise<void> => {
    setBusy(true)
    try {
      const status = await clearGiteeToken(host)
      setSnapshot(current => current === undefined ? current : {
        ...current,
        tokens: current.tokens.map(entry => (entry.host === host ? status : entry)),
      })
      setMessage({ tone: 'ok', text: `${host} 的 token 已清除。` })
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }

  if (values === undefined || snapshot === undefined) {
    return (
      <div style={{ color: TOKEN.muted, fontSize: 12, lineHeight: 1.7, padding: '4px 0' }}>
        {busy ? '读取配置中…' : (message?.text ?? '读取配置失败')}
      </div>
    )
  }

  return (
    <div style={{ color: TOKEN.text, fontSize: 13, maxWidth: 720 }}>
      <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.7, marginBottom: 8 }}>
        一个 Workspace 一个需求目录：<code style={{ fontFamily: MONO }}>&lt;项目&gt;/&lt;需求&gt;/&lt;仓库&gt;</code> 放各仓库工作树，
        文档统一进 <code style={{ fontFamily: MONO }}>&lt;需求&gt;/docs</code>。下面改动写入当前 profile 的
        patch，<code style={{ fontFamily: MONO }}>feature-workbench</code> 行。
      </div>

      {fieldRow('项目根目录', '留空 = 当前会话打开时的项目目录', (
        <input
          type="text"
          value={values.root}
          placeholder="例如 /Users/you/code/ai-platform"
          onChange={event => patch({ root: event.target.value })}
          style={INPUT}
        />
      ))}
      {fieldRow('分支前缀', 'feat-dcu-mlu → feat/dcu-mlu；fix- 前缀自动用 fix/', (
        <input type="text" value={values.branchPrefix} onChange={event => patch({ branchPrefix: event.target.value })} style={INPUT} />
      ))}
      {fieldRow('文档目录名', '需求内部的 docs 目录名', (
        <input type="text" value={values.docsDir} onChange={event => patch({ docsDir: event.target.value })} style={INPUT} />
      ))}
      {fieldRow('Gitee 实例', '一行一个域名；gitee.com 之外填企业版/私有化部署的访问域名', (
        <textarea
          rows={2}
          value={values.giteeHosts.join('\n')}
          placeholder="gitee.com"
          onChange={event => patch({ giteeHosts: event.target.value.split('\n').map(line => line.trim()).filter(line => line !== '') })}
          style={{ ...INPUT, resize: 'vertical', lineHeight: 1.6 }}
        />
      ))}
      {fieldRow('GitHub 实例', '一行一个域名；github.com 之外填 GitHub Enterprise 的域名', (
        <textarea
          rows={2}
          value={values.githubHosts.join('\n')}
          placeholder="github.com"
          onChange={event => patch({ githubHosts: event.target.value.split('\n').map(line => line.trim()).filter(line => line !== '') })}
          style={{ ...INPUT, resize: 'vertical', lineHeight: 1.6 }}
        />
      ))}
      {fieldRow('Git 超时', '单条 git 命令的超时（毫秒）', (
        <input
          type="number"
          min={5000}
          step={1000}
          value={values.gitTimeoutMs}
          onChange={event => patch({ gitTimeoutMs: Number(event.target.value) })}
          style={{ ...INPUT, maxWidth: 160 }}
        />
      ))}
      {fieldRow('Git 并发', '同时运行的 git 进程上限（1–32，默认 4）', (
        <input
          type="number"
          min={1}
          max={32}
          step={1}
          value={values.gitConcurrency}
          onChange={event => patch({ gitConcurrency: Number(event.target.value) })}
          style={{ ...INPUT, maxWidth: 160 }}
        />
      ))}
      {fieldRow('Agent 约定', '向所有 Agent 注入目录规范段落', (
        <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 12.5 }}>
          <input type="checkbox" checked={values.promptSection} onChange={event => patch({ promptSection: event.target.checked })} />
          注入约定段落
        </label>
      ))}
      {fieldRow('创建后进入', 'workspace_create 建完自动 cd 到第一个工作树', (
        <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 12.5 }}>
          <input type="checkbox" checked={values.autoEnter} onChange={event => patch({ autoEnter: event.target.checked })} />
          自动进入工作树
        </label>
      ))}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '10px 0 4px' }}>
        <button type="button" style={buttonStyle()} disabled={busy} onClick={() => void save()}>
          保存配置
        </button>
        <button
          type="button"
          style={buttonStyle()}
          disabled={busy}
          onClick={() => setValues(snapshot.defaults)}
        >
          恢复默认值
        </button>
        <span style={{ color: TOKEN.muted, fontSize: 11 }}>
          {snapshot.overridden ? '当前 profile 已有覆盖值' : '当前使用默认值'}
        </span>
      </div>

      <div style={{ borderTop: `1px solid ${TOKEN.border}`, margin: '12px 0', paddingTop: 10 }}>
        <div style={{ fontSize: 12.5, marginBottom: 2 }}>PR token（Gitee / GitHub）</div>
        <div style={{ color: TOKEN.muted, fontSize: 11.5, lineHeight: 1.6, marginBottom: 6 }}>
          PR 列需要各实例的访问令牌（私有仓库必需；GitHub 用 Personal Access Token）。token 保存在系统凭据存储里，不写入配置文件；
          页面只显示状态，不回显值。私有化部署若用自签证书，设置环境变量
          <code style={{ fontFamily: MONO }}> NODE_EXTRA_CA_CERTS=/path/ca.pem</code> 后再重启应用。
        </div>
        {snapshot.tokens.length === 0
          ? <div style={{ color: TOKEN.muted, fontSize: 11.5 }}>先在「Gitee 实例」里填一个域名。</div>
          : snapshot.tokens.map(status => (
            <TokenHostRow
              key={status.host}
              status={status}
              draft={tokenDrafts[status.host] ?? ''}
              busy={busy}
              onDraft={value => setTokenDrafts(current => ({ ...current, [status.host]: value }))}
              onSave={() => void saveToken(status.host)}
              onClear={() => void clearToken(status.host)}
            />
          ))}
      </div>

      {message === undefined ? null : (
        <div style={{ color: message.tone === 'error' ? TOKEN.danger : TOKEN.muted, fontSize: 11.5, lineHeight: 1.6 }}>
          {message.text}
        </div>
      )}
    </div>
  )
}