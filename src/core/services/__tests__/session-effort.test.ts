/**
 * @vitest-environment node
 *
 * `recordSessionEffort`: the level goes to `session_meta` under the routing id, and the registry
 * entry every replica holds follows it (a reopen restores the level from that entry), built on
 * canonical's own map so no other session's entry moves.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  setSessionEffort: vi.fn(),
  emitEvent: vi.fn(),
  canonical: { sessionEngines: {} as Record<string, unknown> }
}))
vi.mock('../db', () => ({ setSessionEffort: mocks.setSessionEffort }))
vi.mock('../sync-host', () => ({
  emitEvent: mocks.emitEvent,
  syncCore: { getCanonicalState: () => mocks.canonical }
}))

import { recordSessionEffort } from '../session-effort'

const model = { engineId: 'antigravity', vendorId: 'google', modelId: 'gemini-4-carbon' }
const other = { engineId: 'claude' }

beforeEach(() => {
  mocks.setSessionEffort.mockReset()
  mocks.emitEvent.mockReset()
  mocks.canonical.sessionEngines = { rid: { engineId: 'antigravity', model }, other }
})

describe('recordSessionEffort', () => {
  it('writes the row and sends the registry entry with the new level', () => {
    recordSessionEffort('rid', 'antigravity', 'low')
    expect(mocks.setSessionEffort).toHaveBeenCalledWith('rid', 'antigravity', 'low')
    expect(mocks.emitEvent).toHaveBeenCalledWith('config:sessions-changed', [
      { sessionEngines: { rid: { engineId: 'antigravity', model, effort: 'low' }, other } }
    ])
  })

  it('null takes the level off the entry', () => {
    mocks.canonical.sessionEngines.rid = { engineId: 'antigravity', model, effort: 'high' }
    recordSessionEffort('rid', 'antigravity', null)
    expect(mocks.setSessionEffort).toHaveBeenCalledWith('rid', 'antigravity', null)
    expect(mocks.emitEvent).toHaveBeenCalledWith('config:sessions-changed', [
      { sessionEngines: { rid: { engineId: 'antigravity', model }, other } }
    ])
  })

  it('sends nothing when the entry already holds that level, or there is no entry', () => {
    mocks.canonical.sessionEngines.rid = { engineId: 'antigravity', model, effort: 'low' }
    recordSessionEffort('rid', 'antigravity', 'low')
    recordSessionEffort('unknown', 'antigravity', 'low')
    recordSessionEffort('other', 'claude', null)
    expect(mocks.setSessionEffort).toHaveBeenCalledTimes(3)
    expect(mocks.emitEvent).not.toHaveBeenCalled()
  })
})
