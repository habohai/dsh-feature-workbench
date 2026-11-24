/**
 * Client half: one right-sidebar tab that shows the feature workspaces of the
 * Session currently on screen.
 *
 * Registration follows the Host's two-stage tab contract: a tab type (which also
 * contributes the guide entry) and a keyed body in `sidebar.right.pane.tab`.
 */

import type { ReactNode } from 'react'
import { PanelBody } from './panel.js'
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
 * Glyph shared by the guide entry and the tab chip: the workspace-with-branch mark.
 *
 * The viewBox is cropped to the artwork, so the mark fills the chip instead of
 * floating in the icon's original 36-unit canvas, and the brand blue is fixed
 * rather than inherited: a tab chip otherwise paints it in the label colour and
 * the mark reads as a grey smudge.
 */
function WorkbenchIcon(props: { size?: number; color?: string }): ReactNode {
  const size = props.size ?? 16
  const color = props.color ?? '#2F55E8'
  return (
    <svg width={size} height={size} viewBox="4 4 28 28" aria-hidden="true" style={{ display: 'block' }}>
      <rect x="5.8" y="5.8" width="24.4" height="24.4" rx="7" fill="none" stroke={color} strokeWidth="2.5" />
      <g fill="none" stroke={color} strokeWidth="2.3" strokeLinecap="round">
        <path d="M13.6 13.2v9.6" />
        <path d="M13.6 18.4c3.2 0 3.9-3.6 7.3-3.6" />
      </g>
      <circle cx="13.6" cy="12.6" r="2.1" fill={color} />
      <circle cx="13.6" cy="23.4" r="2.1" fill={color} />
      <circle cx="22.4" cy="14.4" r="2.1" fill={color} />
    </svg>
  )
}

/** Tab chip content: glyph plus the panel name. */
function TabTitle(): ReactNode {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
      <WorkbenchIcon size={15} />
      <span>需求工作台</span>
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
  const disposeType = tabs.register({
    id: TAB_ID,
    kind: TAB_KIND,
    priority: 'extension',
    title: () => '需求工作台',
    guide: [{
      id: TAB_ID,
      order: 45,
      title: () => '需求工作台',
      description: () => '需求工作区、仓库分支与 PR 文档',
      icon: WorkbenchIcon,
    }],
  })
  function PanelBridge(): ReactNode {
    return <PanelBody ctx={ctx} />
  }
  function TitleBridge(): ReactNode {
    return <TabTitle />
  }
  let disposeBody: () => void = () => {}
  try {
    disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, PanelBridge))
  } catch {
    console.warn('[dsh-feature-workbench] sidebar.right.pane.tab 槽位注册失败（面板正文降级为无）')
  }
  let disposeTitle: () => void = () => {}
  try {
    disposeTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, TitleBridge))
  } catch {
    console.warn('[dsh-feature-workbench] sidebar.right.pane.tab.title 槽位注册失败（页签标题降级为纯文字）')
  }
  return () => {
    disposeTitle()
    disposeBody()
    disposeType()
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
          label: () => '需求工作台',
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