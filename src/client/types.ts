/**
 * Narrow structural contracts for the browser half of this bundle.
 *
 * The client artifact is a lazy module-table factory, so it must not import DSH
 * client packages. These interfaces describe only the members used here; the
 * running Host and Client remain the authority for their behaviour.
 */

import type { ReactNode } from 'react'

/** Observable snapshot the Client services expose. */
export interface ClientSnapshot<T> {
  subscribe(listener: () => void): () => void
  getSnapshot(): T
}

/** Right sidebar navigation surface. */
export interface ClientSidebarRight {
  /** Session currently shown in the main column. */
  readonly mounted?: ClientSnapshot<string | undefined>
  openTab(kind: string, options?: { params?: Record<string, unknown> }): void
  /** Open a `dsh-resource://` address with whichever tab type claims it. */
  openResource?(address: string, options?: { params?: Record<string, unknown> }): void
  isExpanded?(): boolean
  toggleExpanded?(): void
}

/** One guide row opening a page tab. */
export interface ClientSidebarGuideEntry {
  id: string
  order?: number
  title: () => string
  description: () => string
  icon?: (props: { size?: number }) => ReactNode
}

/** Static declaration of one right-sidebar tab type. */
export interface ClientTabTypeDefinition {
  id: string
  kind: string
  priority?: 'extension' | 'builtin' | 'fallback'
  title?: () => string
  guide?: ClientSidebarGuideEntry[]
}

/** Right sidebar tab type registry. */
export interface ClientSidebarRightTabs {
  register(definition: ClientTabTypeDefinition): () => void
}

/** Client slot registry. */
export interface ClientSlots {
  inject(name: string, factory: () => () => void): () => void
  register(
    spec: {
      name: string
      /** Keyed slots use `key`; settings sections use `id`, `order`, `label`. */
      key?: string
      id?: string
      order?: number
      label?: () => string
      children?: Record<string, unknown>
      inject?: () => Record<string, unknown>
    },
    component: unknown,
  ): () => void
}

/** Workspace navigation surface: selecting another Session from this panel. */
export interface ClientUiWorkspace {
  /** Show a Session's Conversation as one navigation action. */
  openSession(sessionId: string): void
}

/** Client plugin context: the services declared in the client `inject` list. */
export interface ClientContext {
  readonly slots: ClientSlots
  readonly sidebarRight?: ClientSidebarRight
  readonly sidebarRightTabs?: ClientSidebarRightTabs
  effect?(callback: () => (() => void) | void, label?: string): void
  /** Optional service lookup; absent services are not declared in `inject`. */
  get?(name: string): unknown
}