import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'

/**
 * The theme tokens in app.css, read the way the browser resolves them, plus the
 * WCAG 2.x contrast ratio. For specs that pin a colour pair to a contrast floor.
 */
export const appCss = readFileSync(join(__dirname, '../../renderer/src/assets/app.css'), 'utf8')

const lightAt = appCss.indexOf("[data-theme='light'] {")
const monokaiAt = appCss.indexOf("[data-theme='monokai'] {")
const bodyAt = appCss.indexOf('body {')
const BLOCKS = {
  dark: appCss.slice(0, lightAt),
  light: appCss.slice(lightAt, monokaiAt),
  monokai: appCss.slice(monokaiAt, bodyAt)
} as const

export type Theme = keyof typeof BLOCKS
export const THEMES = Object.keys(BLOCKS) as Theme[]

/** A theme token: the theme's own value, else the dark one (Monokai and light inherit what they do not set). */
export function themeToken(theme: Theme, name: string): string {
  const re = new RegExp(`--color-${name}: (#[0-9a-f]{6});`)
  const hit = BLOCKS[theme].match(re) ?? BLOCKS.dark.match(re)
  expect(hit, `--color-${name} in ${theme}`).not.toBeNull()
  return hit![1]
}

function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2)
}

/** WCAG 2.x contrast ratio of two `#rrggbb` colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
