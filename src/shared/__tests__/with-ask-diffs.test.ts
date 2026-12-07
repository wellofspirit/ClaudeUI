/**
 * `withAskDiffs`: a pending edit draws the diffs its ask carried (`PendingApproval.fileDiffs`)
 * only when its own view has nothing to draw; every other view is left as it is.
 */
import { describe, expect, it } from 'vitest'
import { withAskDiffs, type ToolView } from '../tool-kinds'
import type { FileDiff } from '../types'

const DIFFS: FileDiff[] = [
  { path: '/w/a.md', patch: '--- /w/a.md\n+++ /w/a.md\n@@ -1,1 +1,1 @@\n-x\n+y\n' }
]

describe('withAskDiffs', () => {
  it('gives a pending edit with no before/after pair the ask’s diffs', () => {
    const view: ToolView = { kind: 'fileEdit', path: '/w/a.md', before: '', after: '' }
    expect(withAskDiffs(view, DIFFS)).toEqual({ ...view, files: DIFFS })
  })

  it('leaves a view that can draw itself, another kind, or no diffs alone', () => {
    const pair: ToolView = { kind: 'fileEdit', path: '/w/a.md', before: 'x', after: 'y' }
    const own: ToolView = { kind: 'fileEdit', path: '/w/a.md', before: '', after: '', files: DIFFS }
    const write: ToolView = { kind: 'fileWrite', path: '/w/a.md', content: 'y' }
    expect(withAskDiffs(pair, DIFFS)).toBe(pair)
    expect(withAskDiffs(own, [{ path: '/w/b.md', patch: '' }])).toBe(own)
    expect(withAskDiffs(write, DIFFS)).toBe(write)
    const bare: ToolView = { kind: 'fileEdit', path: '/w/a.md', before: '', after: '' }
    expect(withAskDiffs(bare, undefined)).toBe(bare)
    expect(withAskDiffs(bare, [])).toBe(bare)
  })
})
