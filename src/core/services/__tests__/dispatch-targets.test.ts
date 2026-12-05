/**
 * @vitest-environment node
 *
 * Who may dispatch into whom (ADR-033): every other engine.
 */
import { describe, expect, it } from 'vitest'
import { ENGINE_IDS } from '../../../shared/types'
import { canDispatchInto, DISPATCH_TARGETS } from '../dispatch-targets'
import { describeDispatchModels } from '../dispatch-model-hint'

describe('DISPATCH_TARGETS', () => {
  it('never lists an engine as its own target', () => {
    for (const from of ENGINE_IDS) expect(DISPATCH_TARGETS[from]).not.toContain(from)
  })

  it('offers every other engine in both directions', () => {
    for (const from of ENGINE_IDS)
      for (const to of ENGINE_IDS) expect(canDispatchInto(from, to)).toBe(from !== to)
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
