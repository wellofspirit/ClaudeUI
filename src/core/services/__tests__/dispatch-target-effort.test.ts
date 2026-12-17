/**
 * The effort a pi or Antigravity dispatch target runs at (ADR-116): `targetStartingEffort`, and
 * which level a new or resumed target was asked for (`requestedTargetEffort`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelInfo } from '../../../shared/types'

const mocks = vi.hoisted(() => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }))
vi.mock('../logger', () => ({ logger: mocks.logger }))

import { emitEvent } from '../sync-host'
import { requestedTargetEffort, targetStartingEffort } from '../dispatch-target-shared'

const row = (over: Partial<ModelInfo> = {}): ModelInfo =>
  ({
    value: 'p/m',
    displayName: 'M',
    description: 'M',
    engineId: 'pi',
    vendorId: 'p',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    supportsAdaptiveThinking: false,
    ...over
  }) as ModelInfo

const saved = (settings: Record<string, unknown>): void =>
  emitEvent('config:settings-changed', [settings])

afterEach(() => {
  saved({ engineEffortDefaults: {}, newSessionModel: 'last-picked' })
  mocks.logger.warn.mockClear()
})

describe('targetStartingEffort', () => {
  it('an asked-for level the model takes is used as asked, over the saved one', () => {
    saved({ engineEffortDefaults: { pi: { 'p/m': 'low' } } })
    expect(targetStartingEffort('pi', 'p/m', [row()], 'high')).toBe('high')
  })

  it('a level the model does not take becomes its default, not the nearest level', () => {
    const levels = targetStartingEffort('pi', 'p/m', [row()], 'max')
    expect(levels).not.toBe('max')
    expect(['low', 'medium', 'high']).toContain(levels)
  })

  it('with none asked: the saved starting effort where the engine remembers one', () => {
    saved({ engineEffortDefaults: { pi: { 'p/m': 'low' } } })
    expect(targetStartingEffort('pi', 'p/m', [row()])).toBe('low')
  })

  it('a saved pick is not applied while new sessions start on the configured default', () => {
    saved({ engineEffortDefaults: { pi: { 'p/m': 'low' } }, newSessionModel: 'configured-default' })
    expect(targetStartingEffort('pi', 'p/m', [row()])).not.toBe('low')
  })

  it('nothing for a model that takes no effort or is not in the catalog, logged when one was asked', () => {
    expect(
      targetStartingEffort('antigravity', 'p/m', [row({ supportsEffort: false })], 'high')
    ).toBe(undefined)
    expect(targetStartingEffort('pi', 'p/m', null)).toBeUndefined()
    expect(mocks.logger.warn).toHaveBeenCalledTimes(1)
    expect(mocks.logger.warn.mock.calls[0][1]).toContain('effort high not applied')
  })
})

describe('requestedTargetEffort', () => {
  it('a resumed target keeps its row’s level (none stays none); a new one takes its launch’s', () => {
    expect(requestedTargetEffort({ effort: 'max' }, { effort: 'low' })).toBe('max')
    expect(requestedTargetEffort({}, { effort: 'low' })).toBeUndefined()
    expect(requestedTargetEffort(undefined, { effort: 'low' })).toBe('low')
    expect(requestedTargetEffort(undefined, undefined)).toBeUndefined()
  })
})
