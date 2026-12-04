/**
 * @vitest-environment node
 *
 * Who may dispatch into whom (ADR-033): every other engine, except Antigravity,
 * which is neither a dispatch target nor a dispatch source in this build.
 */
import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../../../shared/types'
import { canDispatchInto, DISPATCH_TARGETS } from '../dispatch-targets'
import { describeDispatchModels } from '../dispatch-model-hint'

describe('DISPATCH_TARGETS', () => {
  it('never lists an engine as its own target', () => {
    for (const from of ENGINE_IDS) expect(DISPATCH_TARGETS[from]).not.toContain(from)
  })

  it('keeps Antigravity out in both directions', () => {
    expect(DISPATCH_TARGETS.antigravity).toEqual([])
    for (const from of ENGINE_IDS) expect(canDispatchInto(from, 'antigravity')).toBe(false)
    expect(canDispatchInto('antigravity', 'claude')).toBe(false)
  })

  it('still lets Claude, opencode and pi dispatch into each other', () => {
    expect(canDispatchInto('claude', 'pi')).toBe(true)
    expect(canDispatchInto('opencode', 'claude')).toBe(true)
    expect(canDispatchInto('pi', 'opencode')).toBe(true)
  })
})

describe('describeDispatchModels for Antigravity', () => {
  it('describes its "<vendor>/<model>" values, never Claude aliases', () => {
    const hint = describeDispatchModels({ targetEngine: 'antigravity' })
    expect(hint.long).toContain('"vendor/modelId"')
    expect(hint.long).not.toMatch(/Claude/)
  })
})
