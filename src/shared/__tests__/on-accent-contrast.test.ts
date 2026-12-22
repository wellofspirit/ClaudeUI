import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { THEMES, contrast, themeToken } from '../../test/helpers/theme-css'

/**
 * Labels on an accent fill (primary buttons, selected toggles, badges) take
 * `text-on-accent`, a per-theme token (ADR-128): white fails on the dark and
 * Monokai accents (2.6:1 and 1.8:1), so those themes put dark text there instead.
 */
describe('text on the accent fill', () => {
  it.each(THEMES.flatMap((t) => [[t, 'accent'] as const, [t, 'accent-hover'] as const]))(
    'holds 4.5:1 on the %s %s fill',
    (theme, fill) => {
      const ratio = contrast(themeToken(theme, 'on-accent'), themeToken(theme, fill))
      expect(ratio).toBeGreaterThanOrEqual(4.5)
    }
  )

  // A translucent fill takes the colour of whatever sits under it, so no theme
  // can promise a ratio for it: the fill and its hover are the two solid tokens.
  it('is always the token, on a solid fill', () => {
    // Only where components live: specs make and delete temp homes under src/core
    // while this one runs, and a recursive readdir throws when a folder vanishes.
    const src = join(__dirname, '../../')
    const files = ['renderer', 'web'].flatMap((dir) =>
      (readdirSync(join(src, dir), { recursive: true }) as string[]).map((f) => join(dir, f))
    )
    const fill = /(?<![\w/:-])bg-accent(?:\/\d+)?(?![\w/-])/
    const fixed = /(?<![\w/:-])text-(?:white|bg-primary|bg-secondary)(?![\w/-])/
    const translucent = /(?<![\w/-])bg-accent\/\d+/
    const offenders: string[] = []
    for (const rel of files) {
      if (!rel.endsWith('.tsx') || rel.includes('__tests__')) continue
      readFileSync(join(src, rel), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const fixedInk = fill.test(line) && fixed.test(line)
          const seeThrough = line.includes('text-on-accent') && translucent.test(line)
          if (fixedInk || seeThrough) offenders.push(`${rel}:${i + 1}`)
        })
    }
    expect(offenders).toEqual([])
  })
})
