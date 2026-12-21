import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { THEMES, contrast, themeToken } from '../../test/helpers/theme-css'

/**
 * Labels on an accent fill (primary buttons, selected toggles, badges) take
 * `text-on-accent`, a per-theme token: white fails on the dark and Monokai
 * accents (2.6:1 and 1.8:1), so those themes put dark text there instead.
 */
describe('text on the accent fill', () => {
  it.each(THEMES)('holds 4.5:1 on the %s accent', (theme) => {
    const ratio = contrast(themeToken(theme, 'on-accent'), themeToken(theme, 'accent'))
    expect(ratio).toBeGreaterThanOrEqual(4.5)
  })

  it('is never a fixed colour or a surface token in a component', () => {
    const root = join(__dirname, '../../')
    const fill = /(?<![\w/:-])bg-accent(?:\/\d+)?(?![\w/-])/
    const fixed = /(?<![\w/:-])text-(?:white|bg-primary|bg-secondary)(?![\w/-])/
    const offenders: string[] = []
    for (const rel of readdirSync(root, { recursive: true }) as string[]) {
      if (!rel.endsWith('.tsx') || rel.includes('__tests__')) continue
      readFileSync(join(root, rel), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (fill.test(line) && fixed.test(line)) offenders.push(`${rel}:${i + 1}`)
        })
    }
    expect(offenders).toEqual([])
  })
})
