/**
 * Error boundary around each surface this plugin renders.
 *
 * A slot entry that throws is removed by the host, which shows the user a blank
 * panel with no explanation. Catching here keeps the surface mounted and turns
 * the failure into a readable line plus a retry, so the next bug report carries
 * the actual message instead of "歇菜了".
 */

import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { buttonStyle, TOKEN } from './theme.js'

/** Props of one boundary. */
interface Props {
  /** Human name of the surface, used in the message and the console log. */
  label: string
  children: ReactNode
}

/** Boundary state. */
interface State {
  error?: Error
}

/** Renders its children, or a compact failure notice with a retry. */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = {}

  /**
   * Capture the render error so the next render can show it.
   * @param error - thrown value.
   * @returns the next state.
   */
  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  /**
   * Log the failure with its component stack for the session log.
   * @param error - thrown value.
   * @param info - React component stack.
   */
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[dsh-feature-workbench] ${this.props.label} crashed`, error, info.componentStack)
  }

  override render(): ReactNode {
    const { error } = this.state
    if (error === undefined) return this.props.children
    return (
      <div style={{ padding: 12, fontSize: 12, lineHeight: 1.7, color: TOKEN.text }}>
        <div style={{ marginBottom: 6 }}>{this.props.label}渲染失败：{error.message}</div>
        <button
          type="button"
          style={buttonStyle()}
          onClick={() => this.setState({ error: undefined })}
        >
          重试
        </button>
        <div style={{ color: TOKEN.muted, fontSize: 10.5, marginTop: 6 }}>
          详细栈已打印到控制台；重启应用或刷新页面通常可恢复。
        </div>
      </div>
    )
  }
}
