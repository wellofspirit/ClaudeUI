/**
 * @vitest-environment node
 *
 * S7 — the engine-routed driven sign-in channels (`engine-auth:sign-in`, `:submit-code`,
 * `:sign-in-status`, `:cancel`), declared once in `core/ipc/auth-commands.ts` and spread by both
 * transports. Pinned here: each is `config` (no new capability; reachability is the remote-surface
 * dump's), routes to the engine's provider, refuses an engine without the method, passes the
 * caller's origin to `signIn`, and never puts the pasted code in an error or a log line.
 */
import { describe, expect, it, vi } from 'vitest'
import type { EngineAuthProvider } from '../../auth/EngineAuthProvider'
import type { CommandConnection } from '../command-registry'

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('../../shared-providers', () => ({ sharedProviderService: {} }))
vi.mock('../../services/logger', () => ({ logger }))

import { authCommands, type AuthCommandDeps } from '../auth-commands'

const CODE = 'one-time-code-do-not-log'
const CHANNELS = {
  'engine-auth:sign-in': 'command',
  'engine-auth:submit-code': 'command',
  'engine-auth:sign-in-status': 'query',
  'engine-auth:cancel': 'command'
} as const

function build(provider: Partial<EngineAuthProvider>): ReturnType<typeof authCommands> {
  return authCommands({
    requireEngineAuth: (engineId) => {
      if (engineId === 'opencode') return { probe: vi.fn() } as unknown as EngineAuthProvider
      return { probe: vi.fn(), ...provider } as unknown as EngineAuthProvider
    },
    setAccountEnabled: () => {
      throw new Error('not used')
    }
  } as unknown as AuthCommandDeps)
}

function handler(
  commands: ReturnType<typeof authCommands>,
  channel: keyof typeof CHANNELS
): (...args: unknown[]) => Promise<{ ok: boolean; data?: unknown; error?: string }> {
  const found = commands.find((c) => c.channel === channel)
  if (!found) throw new Error(`no registration for ${channel}`)
  return found.handler as never
}

const host = { identity: { method: 'host' } } as unknown as CommandConnection
const remote = { identity: { method: 'token' } } as unknown as CommandConnection

describe('engine-auth:* (S7)', () => {
  it('each is declared once, `config`, with its kind', () => {
    const commands = build({})
    for (const [channel, kind] of Object.entries(CHANNELS)) {
      const found = commands.filter((c) => c.channel === channel)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({ capability: 'config', kind })
    }
    expect(commands.find((c) => c.channel === 'engine-auth:sign-in')?.withConnection).toBe(true)
  })

  it('sign-in routes to the provider and passes who called', async () => {
    const signIn = vi.fn(async () => ({
      status: 'authorizing' as const,
      account: null,
      error: null
    }))
    const commands = build({ signIn })
    await handler(commands, 'engine-auth:sign-in')(host, 'antigravity')
    await handler(commands, 'engine-auth:sign-in')(remote, 'antigravity')
    expect(signIn.mock.calls).toEqual([[{ remote: false }], [{ remote: true }]])
  })

  it('submit, status and cancel route to the provider', async () => {
    const submitCode = vi.fn(async () => ({
      status: 'success' as const,
      account: null,
      error: null
    }))
    const signInStatus = vi.fn(async () => ({
      status: 'idle' as const,
      account: null,
      error: null
    }))
    const cancelSignIn = vi.fn(async () => {})
    const commands = build({ submitCode, signInStatus, cancelSignIn })
    expect(await handler(commands, 'engine-auth:submit-code')('antigravity', CODE, 'f1')).toEqual({
      ok: true,
      data: { status: 'success', account: null, error: null }
    })
    expect(submitCode).toHaveBeenCalledWith(CODE, 'f1')
    expect((await handler(commands, 'engine-auth:sign-in-status')('antigravity', 'f1')).ok).toBe(
      true
    )
    expect(signInStatus).toHaveBeenCalledWith('f1')
    await handler(commands, 'engine-auth:cancel')('antigravity', 'f1')
    expect(cancelSignIn).toHaveBeenCalledWith('f1')
    // The web transport sends an omitted id as null: it reaches the provider as undefined.
    await handler(commands, 'engine-auth:cancel')('antigravity', null)
    expect(cancelSignIn).toHaveBeenLastCalledWith(undefined)
  })

  it('an engine without the method is refused; cancel is a no-op there', async () => {
    const commands = build({})
    const result = await handler(commands, 'engine-auth:submit-code')('opencode', CODE)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('Engine "opencode" does not support submitCode')
    expect((await handler(commands, 'engine-auth:cancel')('opencode')).ok).toBe(true)
    expect((await handler(commands, 'engine-auth:sign-in')(host, 'opencode')).ok).toBe(false)
    expect((await handler(commands, 'engine-auth:sign-in-status')('opencode')).ok).toBe(false)
  })

  it('a refused code never reaches the error or the log', async () => {
    logger.error.mockClear()
    const submitCode = vi.fn(async () => {
      throw new Error('Paste the code, or the address of the page you landed on, on one line.')
    })
    const result = await handler(build({ submitCode }), 'engine-auth:submit-code')(
      'antigravity',
      CODE
    )
    expect(result.ok).toBe(false)
    expect(result.error).not.toContain(CODE)
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(CODE)
  })
})
