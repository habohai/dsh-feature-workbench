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
  /** Opaque popover surface for floating menus. */
  popover: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-3, #ffffff))',
  warning: 'var(--dsw-alias-border-inverted, rgba(200,120,0,0.55))',
  /** Readable text colour for failures; the border token is too pale for text. */
  danger: 'var(--dsw-alias-label-warning, #b54708)',
} as const

/** Brand accent of the plugin artwork. */
export const ACCENT = '#2F55E8'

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
/**
 * Borderless action button used inside list rows.
 * @param active - whether the pointer or state highlights it.
 * @returns style object.
 */
export function ghostButton(active = false): CSSProperties {
  return {
    appearance: 'none',
    border: 'none',
    background: active ? TOKEN.hover : 'transparent',
    color: TOKEN.muted,
    borderRadius: 5,
    padding: '1px 6px',
    fontSize: 10.5,
    lineHeight: 1.6,
    cursor: 'pointer',
    flex: 'none',
  }
}

/** Small section caption inside a card. */
export function sectionLabel(text: string): ReactNode {
  return (
    <div style={{ color: TOKEN.muted, fontSize: 10, letterSpacing: 0.2, padding: '6px 0 2px' }}>
      {text}
    </div>
  )
}

/**
 * Primary action button, using the plugin's brand colour.
 * @param disabled - render as inactive.
 * @returns style object.
 */
export function primaryButton(disabled = false): CSSProperties {
  return {
    appearance: 'none',
    border: 'none',
    background: disabled ? TOKEN.surface : ACCENT,
    color: disabled ? TOKEN.muted : '#fff',
    borderRadius: 6,
    padding: '3px 10px',
    fontSize: 12,
    fontWeight: 500,
    cursor: disabled ? 'default' : 'pointer',
    flex: 'none',
  }
}
