import { describe, it, expect } from 'vitest'
import {
  appCss as css,
  contrast,
  themeToken as token,
  type Theme
} from '../../test/helpers/theme-css'

/**
 * The status dot (`.status-dot`, the sidebar's session dot and the agent roster's
 * rows) is a graphic: every state holds 3:1 against the panel in every theme. The
 * dot colours are read out of app.css the way the browser resolves them, per theme.
 */

/** What `--dot-color` is for a state: a hex written in a rule, or a `var(--color-x)` the theme resolves. */
function dotColour(theme: Theme, state: string): string {
  const ruleFor = (selector: string): string | undefined =>
    css.match(
      new RegExp(`${selector.replace(/[[\]'.]/g, '\\$&')}[^{]*\\{[^}]*--dot-color: ([^;]+);`)
    )?.[1]
  const themed =
    theme === 'light'
      ? ruleFor(`[data-theme='light'] .status-dot[data-state='${state}']`)
      : undefined
  const value = themed ?? ruleFor(`.status-dot[data-state='${state}']`)
  expect(value, `--dot-color of ${state}`).toBeDefined()
  const variable = value!.match(/^var\(--color-([\w-]+)\)$/)
  return variable ? token(theme, variable[1]) : value!
}

// 'running' and 'idle' share a rule with a selector list, so match them through `idle`.
const STATES = [
  'running',
  'idle',
  'subagents',
  'attention',
  'watching',
  'inactive',
  'failed'
] as const

describe('the status dot colours in app.css', () => {
  it('draws running and idle in the theme’s success colour, not a fixed green', () => {
    for (const theme of ['dark', 'light', 'monokai'] as const) {
      expect(dotColour(theme, 'running')).toBe(token(theme, 'success'))
      expect(dotColour(theme, 'idle')).toBe(token(theme, 'success'))
    }
    expect(css).not.toMatch(/--dot-color: #4ade80/)
  })

  it('draws a failed agent in the theme’s danger colour', () => {
    for (const theme of ['dark', 'light', 'monokai'] as const) {
      expect(dotColour(theme, 'failed')).toBe(token(theme, 'danger'))
    }
  })

  it.each(['dark', 'light', 'monokai'] as const)(
    'holds 3:1 on the %s panel, for every state',
    (theme) => {
      for (const surface of ['bg-secondary', 'bg-primary']) {
        for (const state of STATES) {
          const ratio = contrast(dotColour(theme, state), token(theme, surface))
          expect(ratio, `${state} on ${theme} ${surface}`).toBeGreaterThanOrEqual(3)
        }
      }
    }
  )
})
