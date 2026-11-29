/**
 * Client half: one right-sidebar tab that shows the workspace workspaces of the
 * Session currently on screen.
 *
 * Registration follows the Host's two-stage tab contract: a tab type (which also
 * contributes the guide entry) and a keyed body in `sidebar.right.pane.tab`.
 */

import type { ReactNode } from 'react'
import { AdminBody, HISTORY_TAB_ID, HistoryBody, PanelBody, REVIEW_TAB_ID, ReviewBody } from './panel.js'
import { WORKBENCH_LOGO_DATA_URL } from './logo.js'
import { SettingsCard } from './settings.js'
import type { ClientContext } from './types.js'

/** Cordis plugin name of the client half. */
export const name = 'dsh-feature-workbench'

/** Client services the tab needs; the Host drops the tab when they are absent. */
export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs'] as const

/** Tab type id: the implementation identity and the key of the body registration. */
export const TAB_ID = 'dsh-feature-workbench'

/** Tab kind: the discriminator `sidebarRight.openTab` uses. */
export const TAB_KIND = 'dsh-feature-workbench'

/** Second tab: every other requirement plus the legacy worktrees. */
export const ADMIN_TAB_ID = 'dsh-feature-workbench-admin'

/** Kind of the management tab; distinct from the session tab. */
export const ADMIN_TAB_KIND = 'dsh-feature-workbench-admin'

/**
 * Read an optional client service without letting its absence throw.
 * @param read - service accessor on the client context.
 * @returns the service, or undefined when the profile does not provide it.
 */
function optional<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

/**
 * Icon shared by the guide entry and the tab chip.
 *
 * Rendered as an image so its own colours survive the chip's label styling, and
 * so the visible size is exactly the requested one.
 */
function WorkbenchIcon(props: { size?: number }): ReactNode {
  const size = props.size ?? 16
  return (
    <img
      src={WORKBENCH_LOGO_DATA_URL}
      alt=""
      width={size}
      height={size}
      draggable={false}
      style={{ display: 'block', flex: 'none', objectFit: 'contain', borderRadius: 3 }}
    />
  )
}

/** Tab chip content: glyph plus the tab name. */
function TabTitle(props: { label?: string }): ReactNode {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0, lineHeight: 1 }}>
      <WorkbenchIcon size={16} />
      <span style={{ lineHeight: '16px', whiteSpace: 'nowrap' }}>{props.label ?? '工作台'}</span>
    </span>
  )
}

/**
 * Register the tab type, its body, and its title.
 * @param ctx - client plugin context.
 * @returns disposer that removes everything registered here.
 */
export function registerPanel(ctx: ClientContext): () => void {
  const tabs = optional(() => ctx.sidebarRightTabs)
  if (tabs === undefined) {
    console.warn('[dsh-feature-workbench] 宿主未提供 sidebarRightTabs：面板注册降级为无')
    return () => {}
  }
  const disposers: Array<() => void> = []
  const registerTab = (spec: {
    id: string
    kind: string
    title: string
    guideTitle: string
    description: string
    order: number
    /** Whether the tab also appears in the sidebar guide; review opens on demand. */
    guide?: boolean
    body: ReactNode
  }): void => {
    try {
      disposers.push(tabs.register({
        id: spec.id,
        kind: spec.kind,
        priority: 'extension',
        title: () => spec.title,
        ...(spec.guide === false ? {} : {
          guide: [{
            id: spec.id,
            order: spec.order,
            title: () => spec.guideTitle,
            description: () => spec.description,
            icon: WorkbenchIcon,
          }],
        }),
      }))
    } catch (error) {
      console.warn(`[dsh-feature-workbench] 页签类型注册失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const Bridge = (): ReactNode => spec.body
    try {
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab', key: spec.id }, Bridge)))
    } catch {
      console.warn(`[dsh-feature-workbench] ${spec.id} 正文槽位注册失败（降级为无正文）`)
    }
    try {
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: spec.id }, () => (
          <TabTitle label={spec.title} />
        ))))
    } catch {
      console.warn(`[dsh-feature-workbench] ${spec.id} 标题槽位注册失败（降级为纯文字）`)
    }
  }

  registerTab({
    id: HISTORY_TAB_ID,
    kind: HISTORY_TAB_ID,
    title: '提交与改动',
    guideTitle: '提交与改动',
    description: '分支最近的提交与未提交改动',
    order: 48,
    guide: false,
    body: <HistoryBody ctx={ctx} />,
  })

  registerTab({
    id: REVIEW_TAB_ID,
    kind: REVIEW_TAB_ID,
    title: '变更审查',
    guideTitle: '变更审查',
    description: 'PR 本地改动与文件对比',
    order: 47,
    guide: false,
    body: <ReviewBody ctx={ctx} />,
  })

  registerTab({
    id: ADMIN_TAB_ID,
    kind: ADMIN_TAB_KIND,
    title: '管理',
    guideTitle: '工作台管理',
    description: '项目里其它 Workspace、遗留工作树与清理',
    order: 46,
    body: <AdminBody ctx={ctx} />,
  })
  // The Session-scoped view lives in the conversation's view ring (next to
  // 轨迹 / 统计); only the management page stays in the right sidebar.
  const SessionView = (props: { sessionId?: string }): ReactNode => <PanelBody ctx={ctx} sessionId={props.sessionId} />
  try {
    disposers.push(ctx.slots.inject('conversation.view', () => ctx.slots.register({
      name: 'conversation.view',
      id: TAB_ID,
      order: 20,
      label: () => '工作台',
    }, SessionView)))
  } catch {
    console.warn('[dsh-feature-workbench] conversation.view 槽位注册失败（工作台页签降级为无）')
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/**
 * Register the settings section that configures the plugin and the Gitee token.
 * @param ctx - client plugin context.
 * @returns disposer that removes the section.
 */
export function registerSettingsSection(ctx: ClientContext): () => void {
  try {
    return ctx.slots.inject('settings.section', () =>
      ctx.slots.register(
        {
          name: 'settings.section',
          id: 'dsh-feature-workbench',
          order: 210,
          label: () => '工作台',
        },
        SettingsCard,
      ))
  } catch {
    console.warn('[dsh-feature-workbench] settings.section 槽位注册失败（设置页入口降级为无）')
    return () => {}
  }
}

/**
 * Register the panel and the settings section for the lifetime of the plugin.
 * @param ctx - client plugin context.
 */
export function apply(ctx: ClientContext): void {
  const register = (): void => {
    registerPanel(ctx)
    registerSettingsSection(ctx)
  }
  if (typeof ctx.effect === 'function') ctx.effect(register, 'feature-workbench: panel and settings')
  else register()
}