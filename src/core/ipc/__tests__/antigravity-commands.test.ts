/**
 * Settings › Antigravity's channels (S7 Part B1): the status never starts agy, the re-check asks
 * agy in order and answers the status after it, and both are `config`.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))

import {
  ANTIGRAVITY_CHANNELS,
  antigravityCommands,
  type AntigravityCommandDeps
} from '../antigravity-commands'
import type { AgyProbeResult } from '../../antigravity/agy-probe'

const spawnForbidden = (): never => {
  throw new Error('the status must not start agy')
}

function deps(overrides: Partial<AntigravityCommandDeps> = {}): AntigravityCommandDeps {
  return {
    peekAccount: () => null,
    peekTier: () => null,
    listProblem: () => null,
    hooksFile: () => '/home/u/.gemini/config/hooks.json',
    recheck: spawnForbidden,
    probeAccount: spawnForbidden,
    discoverModels: spawnForbidden,
    refreshList: spawnForbidden,
    ...overrides
  }
}

function handler(d: AntigravityCommandDeps, channel: string): () => Promise<unknown> {
  const cmd = antigravityCommands(d).find((c) => c.channel === channel)
  if (!cmd) throw new Error(`no ${channel}`)
  return cmd.handler as () => Promise<unknown>
}

describe('antigravity:status', () => {
  it('reads what is known without starting agy: nothing yet is unknown, not signed out', async () => {
    expect(await handler(deps(), 'antigravity:status')()).toEqual({
      signIn: { authState: 'unknown', billingType: 'unknown' },
      listProblem: null,
      hooksFile: '/home/u/.gemini/config/hooks.json'
    })
  })

  it('signed in: the plan agy last named is the label', async () => {
    const d = deps({
      peekAccount: () => ({ kind: 'ok' }),
      peekTier: () => ({ id: 'g1-pro-tier', name: 'Google AI Pro' })
    })
    expect(await handler(d, 'antigravity:status')()).toMatchObject({
      signIn: { authState: 'authenticated', billingType: 'subscription', label: 'Google AI Pro' }
    })
  })

  it("signed out: agy's text, and the list problem it causes", async () => {
    const d = deps({
      peekAccount: () => ({ kind: 'signed-out', message: 'Authentication required' }),
      listProblem: () => 'Sign in to Antigravity to list its conversations'
    })
    expect(await handler(d, 'antigravity:status')()).toEqual({
      signIn: {
        authState: 'unauthenticated',
        billingType: 'unknown',
        requiresLogin: true,
        error: 'Authentication required'
      },
      listProblem: 'Sign in to Antigravity to list its conversations',
      hooksFile: '/home/u/.gemini/config/hooks.json'
    })
  })

  it('an unresolvable gemini dir answers no file rather than failing the page', async () => {
    const d = deps({ hooksFile: () => null })
    expect(await handler(d, 'antigravity:status')()).toMatchObject({ hooksFile: null })
  })
})

describe('antigravity:recheck', () => {
  it('forgets first, asks agy in order, then answers the status as it now stands', async () => {
    const calls: string[] = []
    let account: AgyProbeResult | null = { kind: 'signed-out', message: 'Authentication required' }
    const d = deps({
      peekAccount: () => account,
      recheck: () => {
        calls.push('recheck')
      },
      probeAccount: async () => {
        calls.push('probe')
        account = { kind: 'ok' }
      },
      discoverModels: async () => {
        calls.push('models')
      },
      refreshList: async () => {
        calls.push('list')
      }
    })
    const status = await handler(d, 'antigravity:recheck')()
    expect(calls).toEqual(['recheck', 'probe', 'models', 'list'])
    expect(status).toMatchObject({ signIn: { authState: 'authenticated' } })
  })

  it('a failing step does not stop the others or the answer', async () => {
    const calls: string[] = []
    const d = deps({
      recheck: () => undefined,
      probeAccount: async () => {
        calls.push('probe')
        throw new Error('spawn failed')
      },
      discoverModels: async () => {
        calls.push('models')
        throw new Error('timeout')
      },
      refreshList: async () => {
        calls.push('list')
      }
    })
    await expect(handler(d, 'antigravity:recheck')()).resolves.toMatchObject({
      signIn: { authState: 'unknown' }
    })
    expect(calls).toEqual(['probe', 'models', 'list'])
  })
})

describe('declarations', () => {
  it('both channels are config; the status is an unaudited query, the re-check a command', () => {
    const cmds = antigravityCommands(deps())
    expect(cmds.map((c) => c.channel)).toEqual([...ANTIGRAVITY_CHANNELS])
    expect(cmds.map((c) => [c.channel, c.capability, c.kind])).toEqual([
      ['antigravity:status', 'config', 'query'],
      ['antigravity:recheck', 'config', 'command']
    ])
  })
})
