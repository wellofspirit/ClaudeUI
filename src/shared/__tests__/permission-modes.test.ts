/**
 * Tests for the pure permission-mode cycling logic shared by the renderer's
 * Shift+Tab handler.
 */

import { describe, it, expect } from 'vitest'
import {
  nextPermissionMode,
  claudeAutoModeAvailable,
  autoModeAvailableForEngine,
  PERMISSION_MODE_CYCLE,
  PERMISSION_MODE_LABELS
} from '../permission-modes'
import type { ModelInfo, PermissionMode } from '../types'

describe('nextPermissionMode', () => {
  const openGates = { canPlan: true, autoAvailable: true }

  it('cycles through the full sequence when both gates are open', () => {
    expect(nextPermissionMode('default', openGates)).toBe('acceptEdits')
    expect(nextPermissionMode('acceptEdits', openGates)).toBe('plan')
    expect(nextPermissionMode('plan', openGates)).toBe('auto')
    expect(nextPermissionMode('auto', openGates)).toBe('default')
  })

  it('skips plan when canPlan is false', () => {
    expect(nextPermissionMode('acceptEdits', { canPlan: false, autoAvailable: true })).toBe('auto')
  })

  it('skips auto when autoAvailable is false', () => {
    expect(nextPermissionMode('plan', { canPlan: true, autoAvailable: false })).toBe('default')
  })

  it('skips both plan and auto when both gates are closed, and terminates', () => {
    expect(nextPermissionMode('acceptEdits', { canPlan: false, autoAvailable: false })).toBe(
      'default'
    )
  })

  it('treats an unknown/legacy current mode as default', () => {
    expect(nextPermissionMode('localAuto' as PermissionMode, openGates)).toBe('acceptEdits')
  })
})

describe('claudeAutoModeAvailable', () => {
  it('returns true for an empty model list', () => {
    expect(claudeAutoModeAvailable([])).toBe(true)
  })

  it('returns true when supportsAutoMode is undefined on all models', () => {
    const models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: 'claude' },
      { engineId: 'claude' }
    ]
    expect(claudeAutoModeAvailable(models)).toBe(true)
  })

  it('returns false when every Claude model explicitly reports no support', () => {
    const models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: 'claude', supportsAutoMode: false },
      { engineId: 'claude', supportsAutoMode: false }
    ]
    expect(claudeAutoModeAvailable(models)).toBe(false)
  })

  it('returns true when at least one Claude model supports it', () => {
    const models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: 'claude', supportsAutoMode: false },
      { engineId: 'claude', supportsAutoMode: true }
    ]
    expect(claudeAutoModeAvailable(models)).toBe(true)
  })

  it('ignores non-claude engine models, even if they report no support', () => {
    const models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: 'opencode', supportsAutoMode: false },
      { engineId: 'opencode', supportsAutoMode: false }
    ]
    expect(claudeAutoModeAvailable(models)).toBe(true)
  })

  it('treats entries with undefined engineId as claude', () => {
    const models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: undefined, supportsAutoMode: false }
    ]
    expect(claudeAutoModeAvailable(models)).toBe(false)
  })
})

describe('PERMISSION_MODE_LABELS', () => {
  it('covers every PERMISSION_MODE_CYCLE entry with a non-empty label', () => {
    for (const mode of PERMISSION_MODE_CYCLE) {
      expect(PERMISSION_MODE_LABELS[mode]).toBeTruthy()
    }
  })
})

describe('autoModeAvailableForEngine', () => {
  it('is always true for a non-claude engine, even with every model reporting no support', () => {
    const models: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: 'opencode', supportsAutoMode: false },
      { engineId: 'pi', supportsAutoMode: false }
    ]
    expect(autoModeAvailableForEngine('opencode', models, false)).toBe(true)
    expect(autoModeAvailableForEngine('pi', models, false)).toBe(true)
  })

  it('delegates to claudeAutoModeAvailable for the claude engine', () => {
    const allUnsupported: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: 'claude', supportsAutoMode: false }
    ]
    expect(autoModeAvailableForEngine('claude', allUnsupported, false)).toBe(false)
    expect(claudeAutoModeAvailable(allUnsupported)).toBe(false)
  })

  it('treats an undefined engineId as claude', () => {
    const allUnsupported: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: 'claude', supportsAutoMode: false }
    ]
    expect(autoModeAvailableForEngine(undefined, allUnsupported, false)).toBe(false)
  })

  // ADR-050: `disableAutoMode` is Claude Code's own setting. The engine is part of
  // the question: it binds a Claude session and no other.
  describe('with auto mode turned off in Claude settings', () => {
    const supported: Pick<ModelInfo, 'engineId' | 'supportsAutoMode'>[] = [
      { engineId: 'claude', supportsAutoMode: true },
      { engineId: 'opencode' },
      { engineId: 'pi' }
    ]

    it.each(['claude', undefined] as const)(
      'is false for engine %s, whatever the models say',
      (engineId) => {
        expect(autoModeAvailableForEngine(engineId, supported, true)).toBe(false)
        expect(autoModeAvailableForEngine(engineId, [], true)).toBe(false)
      }
    )

    it.each(['opencode', 'pi'] as const)(
      'stays true for engine %s: Claude settings do not govern it',
      (engineId) => {
        expect(autoModeAvailableForEngine(engineId, supported, true)).toBe(true)
        expect(autoModeAvailableForEngine(engineId, [], true)).toBe(true)
      }
    )

    it.each(['claude', 'opencode', 'pi', undefined] as const)(
      'changes nothing for engine %s when the setting is off',
      (engineId) => {
        expect(autoModeAvailableForEngine(engineId, supported, false)).toBe(true)
        expect(autoModeAvailableForEngine(engineId, [], false)).toBe(true)
      }
    )
  })

  // ADR-125: Antigravity's auto mode is agy's own, offered only where agy lists it.
  describe('for an Antigravity session', () => {
    it('is governed by liveAutonomyModes once the session is live', () => {
      expect(
        autoModeAvailableForEngine('antigravity', [], false, ['plan', 'ask', 'autoEdit', 'full'])
      ).toBe(true)
      expect(
        autoModeAvailableForEngine('antigravity', [], false, ['plan', 'ask', 'autoEdit'])
      ).toBe(false)
      // Live report overrides cached model flags in either direction.
      expect(
        autoModeAvailableForEngine(
          'antigravity',
          [{ engineId: 'antigravity', supportsAutoMode: true }],
          false,
          ['plan', 'ask', 'autoEdit']
        )
      ).toBe(false)
    })

    it('defaults to available pre-spawn unless Antigravity models report supportsAutoMode: false', () => {
      expect(autoModeAvailableForEngine('antigravity', [], false)).toBe(true)
      expect(
        autoModeAvailableForEngine(
          'antigravity',
          [{ engineId: 'antigravity', supportsAutoMode: true }],
          true
        )
      ).toBe(true)
      expect(
        autoModeAvailableForEngine(
          'antigravity',
          [{ engineId: 'antigravity', supportsAutoMode: false }],
          false
        )
      ).toBe(false)
      // Claude's model flags and disableAutoMode setting do not bind Antigravity.
      expect(
        autoModeAvailableForEngine(
          'antigravity',
          [{ engineId: 'claude', supportsAutoMode: false }],
          true
        )
      ).toBe(true)
    })

    it('leaves the other engines alone: the live modes are read for Antigravity only', () => {
      expect(autoModeAvailableForEngine('pi', [], false, ['ask'])).toBe(true)
      expect(autoModeAvailableForEngine('opencode', [], false, [])).toBe(true)
      expect(autoModeAvailableForEngine('claude', [], true, ['full'])).toBe(false)
    })
  })
})
