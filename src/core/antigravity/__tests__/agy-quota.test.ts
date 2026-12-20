/** @vitest-environment node */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunFn, RunResult } from '../../harness/detect/run'

const { mockEmit, mockTier } = vi.hoisted(() => ({
  mockEmit: vi.fn(),
  mockTier: vi.fn((): { name: string; id?: string } | null => ({
    name: 'Google AI Pro',
    id: 'g1-pro-tier'
  }))
}))
vi.mock('../../services/sync-host', () => ({ emitEvent: mockEmit }))
vi.mock('../model-discovery', () => ({ peekAgyTier: mockTier }))

import { PERSISTED_SESSIONS_DIR } from '../../services/persisted-sessions-dir'
import { AGY_QUOTA_ARGS, AGY_QUOTA_REFRESH_FLOOR_MS, AgyQuota, parseAgyUsage } from '../agy-quota'

/** 1.6.1 wire shape with the previous fixture's sample usage, not live account values. */
const CAPTURE = readFileSync(path.join(__dirname, 'fixtures', 'agy-usage-1.6.1.json'), 'utf-8')

const ok = (stdout: string): RunResult => ({ stdout, code: 0, timedOut: false })
const location = { launch: { command: '/bin/agy', args: [] }, version: '1.6.1' }

function reader(
  run: RunFn,
  over: { signedOut?: boolean; installed?: boolean; ledgerLabel?: string } = {}
) {
  let now = 1_000_000
  const quota = new AgyQuota({
    run,
    locate: () => location,
    installed: () => over.installed ?? true,
    signedOut: () => over.signedOut ?? false,
    ledgerLabel: () => over.ledgerLabel,
    now: () => now
  })
  return { quota, advance: (ms: number) => (now += ms) }
}

describe('parseAgyUsage', () => {
  it('maps every group bucket to a scoped window, shortest first, even without reset_time', () => {
    const parsed = parseAgyUsage(CAPTURE)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.windows.map((w) => [w.kind, w.label, w.windowMinutes])).toEqual([
      ['5h:gemini', '5-hour Gemini', 300],
      ['7d:gemini', '7-day Gemini', 10080],
      ['5h:3p', '5-hour Claude and GPT', 300],
      ['7d:3p', '7-day Claude and GPT', 10080]
    ])
    const [gemini5h, gemini7d, thirdParty5h] = parsed.windows
    expect(gemini5h.usedPercent).toBeCloseTo(43.35, 1)
    expect(gemini5h.resetsAt).toBe('2026-12-08T12:48:44.000Z')
    expect(gemini7d.usedPercent).toBeCloseTo(13.83, 1)
    expect(thirdParty5h).toMatchObject({ usedPercent: 0, resetsAt: null })
    expect(parsed.windows[3]).toMatchObject({ usedPercent: 0, resetsAt: null })
  })

  it('also treats the older epoch sentinel as no reset', () => {
    const bucket = {
      id: '3p-5h',
      window: '5h',
      remaining_fraction: 1,
      reset_time: '1970-01-01T00:00:00Z'
    }
    const parsed = parseAgyUsage(
      JSON.stringify({
        status: 'SUCCESS',
        command: { data: { groups: [{ buckets: [bucket] }] } }
      })
    )
    expect(parsed.ok && parsed.windows).toMatchObject([{ kind: '5h:3p', resetsAt: null }])
  })

  it('keeps a window agy names but ClaudeUI cannot measure, under its own name', () => {
    const stdout = JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-monthly', window: 'monthly', remaining_fraction: 0.5 },
                { id: 'gemini-5h', window: '5h', remaining_fraction: 1.2 },
                { id: 'gemini-weekly', window: 'weekly' }
              ]
            }
          ]
        }
      }
    })
    const parsed = parseAgyUsage(stdout)
    expect(
      parsed.ok && parsed.windows.map((w) => [w.kind, w.usedPercent, w.windowMinutes])
    ).toEqual([
      // Clamped: a fraction above 1 is not negative usage.
      ['5h:gemini', 0, 300],
      ['monthly:gemini', 50, null]
    ])
  })

  it('reads the object out of a notice line printed around it', () => {
    const parsed = parseAgyUsage(`A new version of agy is available.\n${CAPTURE}\n`)
    expect(parsed.ok && parsed.windows).toHaveLength(4)
  })

  it('fails on a non-success status, garbled output, or no windows', () => {
    expect(parseAgyUsage('{"status":"ERROR","response":"quota backend is unavailable"}')).toEqual({
      ok: false,
      error: 'agy usage: quota backend is unavailable',
      signedOut: false
    })
    expect(parseAgyUsage('Error: not authenticated: no stored credentials found')).toMatchObject({
      ok: false,
      signedOut: true
    })
    expect(parseAgyUsage('')).toMatchObject({ ok: false, error: 'agy usage answered nothing' })
    expect(parseAgyUsage('{"status":"SUCCESS","command":{"data":{"groups":[]}}}')).toMatchObject({
      ok: false,
      error: 'agy usage reported no quota windows'
    })
  })
})

describe('AgyQuota', () => {
  beforeEach(() => {
    mockEmit.mockClear()
    mockTier.mockClear()
  })

  it('runs `agy usage --json` in the neutral folder without ANTIGRAVITY_* and names the ledger account', async () => {
    process.env.ANTIGRAVITY_GEMINI_DIR = '/elsewhere'
    try {
      const run = vi.fn<RunFn>(async () => ok(CAPTURE))
      const reading = await reader(run).quota.read({ refresh: true })
      const [command, args, options] = run.mock.calls[0]
      expect([command, args]).toEqual(['/bin/agy', [...AGY_QUOTA_ARGS]])
      expect(options.cwd).toBe(PERSISTED_SESSIONS_DIR)
      expect(
        Object.keys(options.env ?? process.env).filter((k) => k.startsWith('ANTIGRAVITY_'))
      ).toEqual([])
      expect(reading).toMatchObject({
        accountKey: 'antigravity:google:native',
        label: 'Google AI Pro',
        vendorId: 'google',
        state: 'ok',
        source: 'local'
      })
      expect(reading?.windows).toHaveLength(4)
      // Every landed read nudges an open dashboard to re-read the cache.
      expect(mockEmit).toHaveBeenCalledWith('usage:limits-changed', [])
    } finally {
      delete process.env.ANTIGRAVITY_GEMINI_DIR
    }
  })

  it("names the account after the ledger's label before agy's plan name is known", async () => {
    mockTier.mockReturnValue(null)
    try {
      const run = vi.fn<RunFn>(async () => ok(CAPTURE))
      const named = await reader(run, { ledgerLabel: 'Google AI Pro' }).quota.read({
        refresh: true
      })
      expect(named?.label).toBe('Google AI Pro')
      expect((await reader(run).quota.read({ refresh: true }))?.label).toBe('Antigravity')
    } finally {
      mockTier.mockReturnValue({ name: 'Google AI Pro', id: 'g1-pro-tier' })
    }
  })

  it('single-flights concurrent refreshes and floors repeats after a success to once a minute', async () => {
    let release: (r: RunResult) => void = () => {}
    const run = vi.fn<RunFn>(() => new Promise<RunResult>((resolve) => (release = resolve)))
    const { quota, advance } = reader(run)
    const a = quota.read({ refresh: true })
    const b = quota.read({ refresh: true })
    // The popup's sequence: the cached read joins the flight rather than starting a second.
    const c = quota.read({ refresh: false })
    release(ok(CAPTURE))
    expect(await a).toBe(await b)
    await c
    expect(run).toHaveBeenCalledTimes(1)

    advance(AGY_QUOTA_REFRESH_FLOOR_MS - 1)
    await quota.read({ refresh: true })
    expect(run).toHaveBeenCalledTimes(1)

    advance(1)
    run.mockImplementation(async () => ok(CAPTURE))
    await quota.read({ refresh: true })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('retries a failed read at once: the floor runs from the last success', async () => {
    const run = vi.fn<RunFn>(async () => ({ stdout: '', code: null, timedOut: true }))
    const { quota } = reader(run)
    expect((await quota.read({ refresh: true }))?.state).toBe('unavailable')
    run.mockImplementation(async () => ok(CAPTURE))
    expect((await quota.read({ refresh: true }))?.state).toBe('ok')
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('a plain read never waits on agy: cached reading, and one background read when cold', async () => {
    const run = vi.fn<RunFn>(async () => ok(CAPTURE))
    const { quota, advance } = reader(run)
    expect(await quota.read({ refresh: false })).toBeNull()
    await vi.waitFor(() => expect(mockEmit).toHaveBeenCalledWith('usage:limits-changed', []))
    expect(run).toHaveBeenCalledTimes(1)
    expect((await quota.read({ refresh: false }))?.state).toBe('ok')
    // Never again on its own, however long it has been.
    advance(10 * AGY_QUOTA_REFRESH_FLOOR_MS)
    await quota.read({ refresh: false })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('a failed cold read is not retried on its own', async () => {
    const run = vi.fn<RunFn>(async () => ({ stdout: '', code: 1, timedOut: false }))
    const { quota } = reader(run)
    await quota.read({ refresh: false })
    await vi.waitFor(() => expect(mockEmit).toHaveBeenCalled())
    await quota.read({ refresh: false })
    await quota.read({ refresh: false })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('forgets the reading on demand (agy changed, or signed in again), and a read in flight stores nothing', async () => {
    let release: (r: RunResult) => void = () => {}
    const run = vi.fn<RunFn>(() => new Promise<RunResult>((resolve) => (release = resolve)))
    const { quota } = reader(run)
    const pending = quota.read({ refresh: true })
    quota.forget()
    release(ok(CAPTURE))
    expect(await pending).toBeNull()
    expect(await quota.read({ refresh: false })).toBeNull()
    // Cold again: the next plain read starts one background read.
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('keeps the last good reading, marked stale, when a refresh fails', async () => {
    const run = vi.fn<RunFn>(async () => ok(CAPTURE))
    const { quota, advance } = reader(run)
    await quota.read({ refresh: true })
    advance(AGY_QUOTA_REFRESH_FLOOR_MS)
    run.mockImplementation(async () => ({ stdout: '', code: null, timedOut: true }))
    const reading = await quota.read({ refresh: true })
    expect(reading).toMatchObject({
      state: 'stale',
      error: expect.stringContaining('did not answer')
    })
    expect(reading?.windows).toHaveLength(4)
  })

  it('reports a failure with no earlier reading as unavailable, and a lost sign-in as such', async () => {
    const run = vi.fn<RunFn>(async () => ({
      stdout: '',
      code: null,
      timedOut: false,
      error: 'ENOENT'
    }))
    const { quota } = reader(run)
    expect(await quota.read({ refresh: true })).toMatchObject({
      state: 'unavailable',
      windows: [],
      error: 'agy usage could not start: ENOENT'
    })
    // agy 1.5.25 signed out, captured live: exit 1, nothing on stdout, the reason on stderr.
    run.mockImplementation(async () => ({
      stdout: '',
      stderr:
        'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n',
      code: 1,
      timedOut: false
    }))
    expect(await quota.read({ refresh: true })).toMatchObject({
      state: 'needs-sign-in',
      error: expect.stringContaining('Please sign in')
    })
    expect(run.mock.calls.at(-1)?.[2]).toMatchObject({ captureStderr: true })
  })

  it('answers nothing, and spawns nothing, without agy or while it is signed out', async () => {
    const run = vi.fn<RunFn>(async () => ok(CAPTURE))
    expect(await reader(run, { installed: false }).quota.read({ refresh: true })).toBeNull()
    const signedOut = reader(run, { signedOut: true }).quota
    expect(await signedOut.read({ refresh: false })).toBeNull()
    signedOut.refreshInBackground()
    expect(run).not.toHaveBeenCalled()
  })
})
