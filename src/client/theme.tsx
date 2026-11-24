/**
 * Shared visual vocabulary of the panel and the settings page.
 *
 * Only Host theme tokens are used for color, so the plugin follows light/dark
 * switching; the literal values are fallbacks for hosts that rename a token.
 */

import type { CSSProperties, ReactNode } from 'react'

/** Host theme tokens with literal fallbacks. */
export const TOKEN = {
  text: 'var(--dsw-alias-label-primary, inherit)',
  muted: 'var(--dsw-alias-label-secondary, #6b7280)',
  border: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.28))',
  surface: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.08))',
  hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.16))',
  warning: 'var(--dsw-alias-border-inverted, rgba(200,120,0,0.55))',
} as const

/** Monospace stack used for paths, branches, and document text. */
export const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

/**
 * Small bordered button used by both surfaces.
 * @param active - whether the button is highlighted.
 * @returns style object.
 */
export function buttonStyle(active = false): CSSProperties {
  return {
    appearance: 'none',
    border: `1px solid ${TOKEN.border}`,
    background: active ? TOKEN.surface : 'transparent',
    color: TOKEN.text,
    borderRadius: 6,
    padding: '3px 8px',
    fontSize: 12,
    cursor: 'pointer',
    flex: 'none',
  }
}

/** One labelled form row. */
export function fieldRow(label: string, hint: string | undefined, control: ReactNode): ReactNode {
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: '6px 0' }}>
      <div style={{ width: 132, flex: 'none', fontSize: 12.5 }}>
        {label}
        {hint === undefined ? null : (
          <div style={{ color: TOKEN.muted, fontSize: 11, marginTop: 2 }}>{hint}</div>
        )}
      </div>
      <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', gap: 8, alignItems: 'center' }}>{control}</div>
    </div>
  )
}

/** Text input style shared by the settings form. */
export const INPUT: CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  background: 'transparent',
  color: TOKEN.text,
  border: `1px solid ${TOKEN.border}`,
  borderRadius: 6,
  padding: '4px 8px',
  fontSize: 12.5,
  fontFamily: MONO,
}