/**
 * @vitest-environment node
 *
 * A rebuild's progress from a recorded `scripts/build.mjs build:stage -v` run.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BuildProgress, MAX_LINE, expectedStageLabels } from '../progress'

/** What build.mjs printed for a macOS build:stage (trimmed, paths as they were). */
const RECORDED = [
  '[1/6] typecheck:node ‖ typecheck:web ‖ electron-vite build',
  '  ✓ typecheck:web (8.1s)',
  '$ bun run --silent typecheck:web',
  '  ✓ typecheck:node (11.9s)',
  '  ✓ electron-vite build (24.0s)',
  '$ bunx electron-vite build',
  'vite v6.3.5 building SSR bundle for production...',
  '\u001b[32m✓\u001b[39m 1204 modules transformed.',
  '[2/6] stamp build-info',
  '$ bun scripts/stamp-build-info.mjs',
  'stamped /Users/dev/work/ClaudeUI/out/build-info.json',
  '[3/6] electron-builder --mac --dir',
  '$ bunx electron-builder --mac --dir -c.directories.output=/Users/dev/.claude/ui/updates/desktop/rebuild-0123abcd',
  '  • packaging       platform=darwin arch=arm64 electron=38.1.0 appOutDir=/Users/dev/.claude/ui/updates/desktop/rebuild-0123abcd/mac-arm64',
  '[4/6] stamp install-marker',
  '[5/6] codesign',
  '[6/6] xattr -cr',
  '',
  'build:stage ✓ (6 stages, 61.2s)'
]

const scrub = (line: string): string =>
  line
    .split('/Users/dev/.claude/ui/updates/desktop')
    .join('…')
    .split('/Users/dev/work/ClaudeUI')
    .join('<tree>')
    .split('/Users/dev')
    .join('~')

describe('BuildProgress', () => {
  it('follows the stages of a recorded run, with elapsed times', () => {
    let t = 1_000
    const p = new BuildProgress(() => t, scrub, expectedStageLabels('darwin'))
    expect(p.stages()).toEqual([])
    expect(p.push(RECORDED[0])).toBe(true)
    expect(p.stages()).toEqual([
      {
        label: 'typecheck:node ‖ typecheck:web ‖ electron-vite build',
        state: 'running',
        elapsedMs: 0
      },
      { label: 'stamp build-info', state: 'pending' },
      { label: 'electron-builder --mac --dir', state: 'pending' },
      { label: 'stamp install-marker', state: 'pending' },
      { label: 'codesign', state: 'pending' },
      { label: 'xattr -cr', state: 'pending' }
    ])
    t = 25_000
    for (const line of RECORDED.slice(1, 8)) expect(p.push(line)).toBe(false)
    expect(p.lastLine()).toBe('✓ 1204 modules transformed.')
    expect(p.push(RECORDED[8])).toBe(true)
    const s = p.stages()
    expect(s[0]).toEqual({ label: s[0].label, state: 'done', elapsedMs: 24_000 })
    expect(s[1]).toMatchObject({ label: 'stamp build-info', state: 'running' })
    for (const line of RECORDED.slice(9)) p.push(line)
    t = 62_000
    p.finish()
    expect(p.stages().map((x) => x.state)).toEqual(Array(6).fill('done'))
    expect(p.lastLine()).toBe('build:stage ✓ (6 stages, 61.2s)')
    expect(p.failure()).toBeNull()
  })

  it('replaces local paths before a line is kept', () => {
    const p = new BuildProgress(() => 0, scrub)
    for (const line of RECORDED.slice(0, 14)) p.push(line)
    expect(p.lastLine()).toBe(
      '• packaging       platform=darwin arch=arm64 electron=38.1.0 appOutDir=…/rebuild-0123abcd/mac-arm64'
    )
    p.push(RECORDED[10])
    expect(p.lastLine()).toBe('stamped <tree>/out/build-info.json')
    expect(JSON.stringify(p.snapshot())).not.toContain('/Users/dev')
  })

  it('names the failing stage from `✗ <label> failed (exit N)`', () => {
    const p = new BuildProgress(() => 0, scrub)
    p.push('[1/6] typecheck:node ‖ typecheck:web ‖ electron-vite build')
    p.push("src/main/x.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.")
    p.push('  ✗ typecheck:node failed (exit 2)')
    p.push('  ✓ electron-vite build (20.0s)')
    expect(p.failure()).toEqual({ label: 'typecheck:node', code: 2 })
    expect(p.currentStage()).toBe('typecheck:node ‖ typecheck:web ‖ electron-vite build')
  })

  it('replays a real build:stage --install run (macOS, fresh tree) stage for stage', () => {
    // Recorded 2026-12-03 from `bun scripts/build.mjs build:stage --install -v` in a fresh checkout
    // (no node_modules, no vendor): bun install's postinstall prints its own [1/3]…[3/3].
    const log = readFileSync(
      join(__dirname, 'fixtures', 'build-stage-install-darwin.txt'),
      'utf8'
    ).split('\n')
    let t = 0
    const p = new BuildProgress(() => ++t, scrub, expectedStageLabels('darwin', { install: true }))
    const accepted = log.filter((line) => p.push(line))
    expect(accepted).toEqual(
      expectedStageLabels('darwin', { install: true }).map((l, i) => `[${i + 1}/7] ${l}`)
    )
    p.finish()
    expect(p.stages().map((s) => [s.label, s.state])).toEqual(
      expectedStageLabels('darwin', { install: true }).map((l) => [l, 'done'])
    )
    expect(p.failure()).toBeNull()
  })

  describe('with bun install as the first stage', () => {
    // What build.mjs prints: the outer run, with the nested postinstall's own lines streamed in.
    const NESTED = [
      '[1/7] bun install',
      '$ bun install --frozen-lockfile',
      '[1/3] electron install',
      '[2/3] native deps',
      '  ✗ native deps failed (exit 1)',
      '[3/3] ensure-cli ‖ ensure-opencode ‖ ensure-pi',
      '  ✗ ensure-cli failed (exit 1)',
      '[4/4] something'
    ]

    it('ignores the nested [i/N] lines: one running stage, the outer total', () => {
      const p = new BuildProgress(() => 0, scrub, expectedStageLabels('darwin', { install: true }))
      for (const line of NESTED) p.push(line)
      const s = p.stages()
      expect(s).toHaveLength(7)
      expect(s[0]).toMatchObject({ label: 'bun install', state: 'running' })
      expect(s[1].label).toBe('typecheck:node ‖ typecheck:web ‖ electron-vite build')
      expect(p.currentStage()).toBe('bun install')
      p.push('[2/7] typecheck:node ‖ typecheck:web ‖ electron-vite build')
      expect(p.stages()[0].state).toBe('done')
    })

    it('a nested failure is not the failure; the outer one at bun install is', () => {
      const p = new BuildProgress(() => 0, scrub)
      for (const line of NESTED) p.push(line)
      expect(p.failure()).toBeNull()
      p.push('  ✗ bun install failed (exit 1)')
      expect(p.failure()).toEqual({ label: 'bun install', code: 1 })
    })

    it('a failure names the current stage or one of its members, nothing else', () => {
      const p = new BuildProgress(() => 0, scrub)
      p.push('[1/6] stamp build-info')
      p.push('  ✗ codesign failed (exit 1)')
      expect(p.failure()).toBeNull()
      p.push('  ✗ stamp build-info failed (exit 3)')
      expect(p.failure()).toEqual({ label: 'stamp build-info', code: 3 })
    })

    it('puts bun install first in the expected labels, on both hosts', () => {
      for (const platform of ['darwin', 'win32'] as const) {
        const base = expectedStageLabels(platform)
        expect(expectedStageLabels(platform, { install: true })).toEqual(['bun install', ...base])
      }
    })
  })

  it('an unexpected stage count falls back to numbered pending stages', () => {
    const p = new BuildProgress(
      () => 0,
      (l) => l,
      expectedStageLabels('win32')
    )
    p.push('[1/3] something else')
    expect(p.stages().map((s) => s.label)).toEqual(['something else', 'Stage 2', 'Stage 3'])
  })

  it('caps a long line and ignores blank ones', () => {
    const p = new BuildProgress(
      () => 0,
      (l) => l
    )
    p.push('x'.repeat(1000))
    expect(p.lastLine()!.length).toBe(MAX_LINE)
    p.push('   ')
    p.push('\r')
    expect(p.lastLine()!.startsWith('xxx')).toBe(true)
  })
})
