/**
 * @vitest-environment node
 *
 * Boot's Antigravity wiring (`agy-events.ts`, S6 Parts D and E): the catalog's recovery reaches
 * every client as `engine:models-changed`, a sign-in after a sign-out as `provider:auth-resolved`
 * plus a catalog re-check, and a harness change restarts both back-offs without ending a believed
 * sign-out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const discovery = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  invalidateAgyModelCache: vi.fn()
}))
const probe = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  resetAgyProbeBackoff: vi.fn()
}))
vi.mock('../model-discovery', () => ({
  onAgyCatalogRecovered: (fn: () => void) => {
    discovery.listeners.add(fn)
    return () => discovery.listeners.delete(fn)
  },
  invalidateAgyModelCache: discovery.invalidateAgyModelCache
}))
vi.mock('../agy-probe', () => ({
  onAgySignInResolved: (fn: () => void) => {
    probe.listeners.add(fn)
    return () => probe.listeners.delete(fn)
  },
  resetAgyProbeBackoff: probe.resetAgyProbeBackoff
}))

import { agyHarnessChanged, startAgyAccountEvents } from '../agy-events'

const fire = (set: Set<() => void>): void => {
  for (const fn of [...set]) fn()
}

let stop: () => void = () => {}
beforeEach(() => {
  discovery.invalidateAgyModelCache.mockClear()
  probe.resetAgyProbeBackoff.mockClear()
})
afterEach(() => stop())

describe('startAgyAccountEvents', () => {
  it('a recovered catalog tells every client to reload antigravity’s models', () => {
    const emit = vi.fn()
    stop = startAgyAccountEvents(emit)
    fire(discovery.listeners)
    expect(emit).toHaveBeenCalledWith('engine:models-changed', [{ engineId: 'antigravity' }])
  })

  it('a sign-in after a sign-out resolves the owed sign-in, then re-checks the catalog', () => {
    const emit = vi.fn()
    stop = startAgyAccountEvents(emit)
    fire(probe.listeners)
    expect(emit).toHaveBeenCalledWith('provider:auth-resolved', [
      { providerId: 'antigravity:google' }
    ])
    expect(discovery.invalidateAgyModelCache).toHaveBeenCalledTimes(1)
  })

  it('an emitter that throws (shutdown) neither escapes nor skips the re-check', () => {
    stop = startAgyAccountEvents(() => {
      throw new Error('no subscriber')
    })
    expect(() => fire(probe.listeners)).not.toThrow()
    expect(() => fire(discovery.listeners)).not.toThrow()
    expect(discovery.invalidateAgyModelCache).toHaveBeenCalledTimes(1)
  })

  it('stops listening', () => {
    const emit = vi.fn()
    startAgyAccountEvents(emit)()
    fire(discovery.listeners)
    fire(probe.listeners)
    expect(emit).not.toHaveBeenCalled()
  })
})

describe('agyHarnessChanged', () => {
  it('re-checks the catalog and restarts the sign-in probe’s back-off', () => {
    agyHarnessChanged()
    expect(discovery.invalidateAgyModelCache).toHaveBeenCalledTimes(1)
    expect(probe.resetAgyProbeBackoff).toHaveBeenCalledTimes(1)
  })
})
