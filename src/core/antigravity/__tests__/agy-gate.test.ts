/**
 * @vitest-environment node
 *
 * The tripwire's rules (H1–H4) on agy's ACP status sequences (captures 50–63), and `AgyGate` on a
 * real temp tree: what `start()` writes and hands agy, the records and decisions a hook request
 * leaves, the live state it reads, H5's watch, cards and R15. Never the user's `~/.gemini`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))

/**
 * The real `hooks.json` watch, plus a handle on its callback: a test that changes the file fires
 * it itself, so it never races the watch's arming (FSEvents latency, the poll's first stat), which
 * made H5 flaky under parallel runs. The watch itself is covered in `agy-hook.test.ts`.
 */
const watched = vi.hoisted(() => [] as Array<() => void>)
/** The files each watch was asked to watch (S6.0 re-check N-6). */
const watchedFiles = vi.hoisted(() => [] as Array<readonly string[]>)
vi.mock('../agy-hooks-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agy-hooks-file')>()
  return {
    ...actual,
    watchAgyHooks: (files: readonly string[], onChange: () => void, pollMs?: number) => {
      watched.push(onChange)
      watchedFiles.push([...files])
      return actual.watchAgyHooks(files, onChange, pollMs)
    }
  }
})

import { acpToolCallId, AgyTripwire } from '../agy-tripwire'
import { AgyGate, AgyGateError, resolveAgyGeminiDir, type AgyGateLive } from '../agy-gate'
import { AGY_HOOK_ENV, AGY_HOOK_KEY, agyHooksEntry } from '../agy-hook-source'
import { agyHooksPath } from '../agy-hooks-file'
import { rules } from './agy-gate-fixture'

const ROOT = '7327d228-e502-4eec-ad3e-69a1f67ff855'
const CHILD = '0502f52a-d531-47e1-ad04-889f07a2e83d'

describe('the tripwire', () => {
  afterEach(() => vi.useRealTimers())

  function wire(cardsOpen = () => false, verify = (): string | undefined => undefined) {
    const onTrip = vi.fn()
    const t = new AgyTripwire({ onTrip, cardsOpen, verify, graceMs: 5000, extendedGraceMs: 35000 })
    t.arm()
    return { t, onTrip }
  }

  it('lets agy’s gated sequence through (capture 53: in_progress, hook, pending, request, run)', () => {
    const { t, onTrip } = wire()
    t.toolEvent({ toolCallId: 'call_1', status: 'in_progress' })
    t.received('call_1')
    t.decided('call_1', 'force_ask')
    t.toolEvent({ toolCallId: 'call_1', status: 'pending' })
    expect(t.permissionRequested('call_1')).toBe(true)
    t.toolEvent({ toolCallId: 'call_1', status: 'in_progress' })
    t.toolEvent({ toolCallId: 'call_1', status: 'completed' })
    // An unasked read the gate auto-approved.
    t.toolEvent({ toolCallId: 'call_2', status: 'in_progress' })
    t.received('call_2')
    t.decided('call_2', 'auto_approve')
    t.toolEvent({ toolCallId: 'call_2', status: 'completed' })
    expect(onTrip).not.toHaveBeenCalled()
  })

  it.each([
    ['pending', 'waiting for approval'],
    ['completed', 'never saw'],
    ['failed', 'never saw']
  ])('trips at once on %s for a call the gate never saw (H1)', (status, words) => {
    const { t, onTrip } = wire()
    t.toolEvent({ toolCallId: 'call_9', status })
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining(words))
  })

  it('reports a permission request for a call the gate never saw', () => {
    const { t } = wire()
    expect(t.permissionRequested('call_9')).toBe(false)
  })

  it('gives in_progress a grace, extends it once while hooks.json is sound, then trips (H1, m3)', () => {
    vi.useFakeTimers()
    const verify = vi.fn((): string | undefined => undefined)
    const { t, onTrip } = wire(() => false, verify)
    t.toolEvent({ toolCallId: 'call_3', status: 'in_progress' })
    vi.advanceTimersByTime(5001)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(onTrip).not.toHaveBeenCalled()
    // A user's slow hook ahead of ours: still nothing at 34 s.
    vi.advanceTimersByTime(29998)
    expect(onTrip).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2)
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('call_3 started 35 s ago'))
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it('trips when the grace runs out and hooks.json no longer loads (m3)', () => {
    vi.useFakeTimers()
    const { t, onTrip } = wire(
      () => false,
      () => '/g/config/hooks.json is not valid JSON'
    )
    t.toolEvent({ toolCallId: 'call_3', status: 'in_progress' })
    vi.advanceTimersByTime(5001)
    expect(onTrip).toHaveBeenCalledWith('/g/config/hooks.json is not valid JSON')
  })

  it('cancels the grace when the hook arrives, and waits while a card is open', () => {
    vi.useFakeTimers()
    let open = true
    const { t, onTrip } = wire(() => open)
    t.toolEvent({ toolCallId: 'call_4', status: 'in_progress' })
    t.toolEvent({ toolCallId: 'call_5', status: 'in_progress' })
    t.received('call_4')
    vi.advanceTimersByTime(12000)
    expect(onTrip).not.toHaveBeenCalled()
    open = false
    vi.advanceTimersByTime(35001)
    expect(onTrip).toHaveBeenCalledWith(expect.stringContaining('call_5'))
  })

  it('maps a child’s call to its ACP id', () => {
    expect(acpToolCallId(CHILD, ROOT, 'call_7')).toBe(`${CHILD}:call_7`)
    expect(acpToolCallId(ROOT, ROOT, 'call_7')).toBe('call_7')
  })

  it('does not trip when another hook stopped the call first, or the user stopped it (H3)', () => {
    const { t, onTrip } = wire()
    // agy's own plain-string texts (captures 25–29).
    t.toolEvent({
      toolCallId: 'call_6',
      status: 'failed',
      rawOutput: 'tool call denied by pre-tool hook: the user’s own rule'
    })
    t.toolEvent({
      toolCallId: 'call_7',
      status: 'failed',
      rawOutput:
        'JSON hook "jsonhook__theirs_PreToolUse_0_0" failed: command failed: exit status 1, stderr: boom'
    })
    t.toolEvent({
      toolCallId: 'call_11',
      status: 'failed',
      rawOutput:
        'failed to unmarshal result from hook jsonhook__theirs_PreToolUse_0_0 via protojson: syntax error'
    })
    t.setStopping(true)
    t.toolEvent({ toolCallId: 'call_8', status: 'failed', rawOutput: 'cancelled' })
    expect(onTrip).not.toHaveBeenCalled()
    // Completing is never excused.
    t.toolEvent({ toolCallId: 'call_10', status: 'completed' })
    expect(onTrip).toHaveBeenCalled()
  })

  it.each([
    ['a command’s object output', { output: 'JSON hook "x" failed: exit status 1' }],
    ['text that only contains the words', 'output: JSON hook "x" failed: 1'],
    ['a different hook text', 'denied by pre-tool hook: x']
  ])('does not excuse %s (m2: plain strings, anchored)', (_label, rawOutput) => {
    const { t, onTrip } = wire()
    t.toolEvent({ toolCallId: 'call_12', status: 'failed', rawOutput })
    expect(onTrip).toHaveBeenCalled()
  })

  it('trips on a force_ask that ran without a request, and a deny that completed (H4)', () => {
    const asked = wire()
    asked.t.received('call_1')
    asked.t.decided('call_1', 'force_ask')
    asked.t.toolEvent({ toolCallId: 'call_1', status: 'completed' })
    expect(asked.onTrip).toHaveBeenCalledWith(expect.stringContaining('without the approval'))

    const denied = wire()
    denied.t.received('call_2')
    denied.t.decided('call_2', 'deny')
    denied.t.toolEvent({ toolCallId: 'call_2', status: 'failed' })
    expect(denied.onTrip).not.toHaveBeenCalled()
    denied.t.toolEvent({ toolCallId: 'call_3', status: 'in_progress' })
    denied.t.received('call_3')
    denied.t.decided('call_3', 'deny')
    denied.t.toolEvent({ toolCallId: 'call_3', status: 'completed' })
    expect(denied.onTrip).toHaveBeenCalledWith(expect.stringContaining('denied it'))
  })

  it('checks nothing before it is armed (H2), and trips once', () => {
    const onTrip = vi.fn()
    const t = new AgyTripwire({ onTrip })
    t.toolEvent({ toolCallId: 'call_1', status: 'completed' })
    expect(onTrip).not.toHaveBeenCalled()
    t.arm()
    t.toolEvent({ toolCallId: 'call_2', status: 'completed' })
    t.toolEvent({ toolCallId: 'call_3', status: 'completed' })
    expect(onTrip).toHaveBeenCalledTimes(1)
  })
})

describe('AgyGate', () => {
  let base: string
  let ws: string
  let gem: string
  const gates: AgyGate[] = []

  beforeAll(() => {
    base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-gate-host-')))
    ws = path.join(base, 'ws')
    gem = path.join(base, 'gem')
  })
  afterAll(() => {
    for (const g of gates) g.dispose()
    rmSync(base, { recursive: true, force: true })
  })

  function make(live: Partial<AgyGateLive> = {}, onTrip = vi.fn(), geminiDir = gem) {
    const sessionAllows = new Set<string>()
    const state: AgyGateLive = {
      mode: 'default',
      agyAuto: false,
      agyMode: 'default',
      rootConversationId: ROOT,
      mcpServers: [],
      ...live
    }
    const gate = new AgyGate({
      cwd: ws,
      geminiDir,
      passGeminiDir: true,
      live: () => state,
      onTrip,
      hookBaseDir: path.join(base, 'hook'),
      chooseRuntime: async () => ({ kind: 'node', path: process.execPath, version: '24.0.0' }),
      rules: () => rules({ deny: ['Bash(rm:*)'] }),
      sessionAllows,
      pollMs: 50
    })
    gates.push(gate)
    return { gate, state, onTrip, sessionAllows }
  }

  function post(
    url: string,
    token: string,
    payload: unknown
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        `${url}/pre-tool`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
        (res) => {
          let text = ''
          res.on('data', (c) => (text += String(c)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
        }
      )
      req.on('error', reject)
      req.end(JSON.stringify(payload))
    })
  }

  const payload = (command: string, conversationId = ROOT, id = 'call_1') => ({
    hookEventName: 'PreToolUse',
    conversationId,
    rootConversationId: ROOT,
    toolCall: { id, name: 'run_command', args: { CommandLine: command } }
  })

  it('starts: the hook script, the hooks.json entry, a listener; agy’s arguments and environment', async () => {
    const { gate } = make()
    const launch = await gate.start()
    expect(gate.active).toBe(true)
    expect(launch.args).toEqual(['--gemini-dir', gem])
    expect(Object.keys(launch.env).sort()).toEqual(Object.values(AGY_HOOK_ENV).sort())
    expect(launch.env[AGY_HOOK_ENV.node]).toBe(process.execPath)
    expect(readFileSync(launch.env[AGY_HOOK_ENV.hook], 'utf8')).toContain('approval hook')
    expect(JSON.parse(readFileSync(agyHooksPath(gem), 'utf8'))[AGY_HOOK_KEY]).toEqual(
      agyHooksEntry()
    )
    expect(gate.verify()).toBeUndefined()

    const url = launch.env[AGY_HOOK_ENV.url]
    const token = launch.env[AGY_HOOK_ENV.token]
    expect(JSON.parse((await post(url, token, payload('rm -rf x'))).body)).toEqual({
      decision: 'deny',
      reason: 'Denied by permission rule: Bash(rm:*)'
    })
    expect((await post(url, 'wrong', payload('ls'))).status).toBe(401)
  })

  it('marks each call on receipt and records its decision; reads the live mode', async () => {
    const { gate, state } = make()
    await gate.start()
    gate.arm()
    expect(gate.decide(payload('ls', ROOT, 'call_1')).decision).toBe('force_ask')
    state.mode = 'auto'
    state.agyAuto = true
    state.agyMode = 'auto'
    expect(gate.decide(payload('ls', CHILD, 'call_2')).decision).toBe('allow')
    expect(gate.permissionRequested('call_1')).toBe(true)
    expect(gate.permissionRequested(`${CHILD}:call_2`)).toBe(true)
    expect(gate.permissionRequested('call_3')).toBe(false)
    // Another root's call is answered (refused) but leaves no record.
    const other = { ...payload('ls', 'x', 'call_4'), rootConversationId: 'other' }
    expect(gate.decide(other).decision).toBe('deny')
    expect(gate.permissionRequested('x:call_4')).toBe(false)
  })

  it('learns the conversations send_message may reach from ACP, never from a hook request (m6)', async () => {
    const { gate } = make()
    await gate.start()
    gate.arm()
    const message = (to: string, id: string) => ({
      hookEventName: 'PreToolUse',
      conversationId: ROOT,
      rootConversationId: ROOT,
      toolCall: { id, name: 'send_message', args: { Message: 'm', Recipient: to } }
    })
    // A forged hook request naming another conversation teaches the gate nothing.
    gate.decide({ ...payload('ls', CHILD, 'call_1') })
    expect(gate.decide(message(CHILD, 'call_2')).decision).toBe('deny')
    // agy forwarding the child's call over ACP does.
    gate.toolEvent({ toolCallId: `${CHILD}:call_9`, status: 'pending' })
    expect(gate.decide(message(CHILD, 'call_3')).decision).toBe('auto_approve')
  })

  it('follows the root conversation the session reports, and refuses before there is one', async () => {
    const { gate, state } = make({ rootConversationId: null })
    await gate.start()
    expect(gate.decide(payload('ls')).decision).toBe('deny')
    state.rootConversationId = ROOT
    expect(gate.decide(payload('ls')).decision).toBe('force_ask')
  })

  it('trips the session when hooks.json breaks while it runs (H5)', async () => {
    const dir = path.join(base, 'gem-h5')
    const { gate, onTrip } = make({}, vi.fn(), dir)
    await gate.start()
    // H5 watches the global hooks.json and the workspace's (N-6: a regression here passed every spec).
    expect(watchedFiles.at(-1)).toEqual([agyHooksPath(dir), path.join(ws, '.agents', 'hooks.json')])
    writeFileSync(agyHooksPath(dir), '{ broken')
    // The watch saw the change (fired here, not raced: see `watched`).
    watched.at(-1)!()
    await vi.waitFor(() => expect(onTrip).toHaveBeenCalled(), { timeout: 2000 })
    expect(onTrip.mock.calls[0][0]).toContain('not valid JSON')
  })

  it('trips the session when the workspace’s .agents/hooks.json breaks while it runs (H5, N-6)', async () => {
    const dir = path.join(base, 'gem-h5-ws')
    const workspaceHooks = path.join(ws, '.agents', 'hooks.json')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(path.dirname(workspaceHooks), { recursive: true })
    writeFileSync(workspaceHooks, '{}')
    try {
      const { gate, onTrip } = make({}, vi.fn(), dir)
      await gate.start()
      expect(watchedFiles.at(-1)).toContain(workspaceHooks)
      writeFileSync(workspaceHooks, '{ broken')
      watched.at(-1)!()
      await vi.waitFor(() => expect(onTrip).toHaveBeenCalled(), { timeout: 2000 })
      expect(onTrip.mock.calls[0][0]).toContain(workspaceHooks)
    } finally {
      rmSync(workspaceHooks, { force: true })
    }
  })

  it('refuses to start without a runtime for the hook, or with a hooks.json it cannot parse', async () => {
    const none = new AgyGate({
      cwd: ws,
      geminiDir: path.join(base, 'gem-none'),
      passGeminiDir: true,
      live: () => ({
        mode: 'default',
        agyAuto: false,
        agyMode: 'default',
        rootConversationId: ROOT,
        mcpServers: []
      }),
      onTrip: vi.fn(),
      hookBaseDir: path.join(base, 'hook'),
      chooseRuntime: async () => ({ kind: 'none', reason: 'pi needs Node 22.19 or newer' }),
      rules: () => rules(),
      sessionAllows: new Set()
    })
    await expect(none.start()).rejects.toThrow(AgyGateError)
    const dir = path.join(base, 'gem-bad')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(path.join(dir, 'config'), { recursive: true })
    writeFileSync(agyHooksPath(dir), '{ nope')
    const { gate } = make({}, vi.fn(), dir)
    await expect(gate.start()).rejects.toThrow(agyHooksPath(dir))
    expect(gate.active).toBe(false)
  })

  it('answers cards with the rules (S11), reads the session’s allows, re-checks paths (R15)', async () => {
    const { gate, sessionAllows } = make()
    await gate.start()
    const toolCall = {
      toolCallId: 'call_5',
      name: 'run_command',
      rawInput: { CommandLine: 'make' }
    }
    const card = gate.cardFor(toolCall)
    expect(card).toMatchObject({ decision: 'force_ask', sessionAllowKey: 'bash:make' })
    sessionAllows.add('bash:make')
    expect(gate.decide(payload('make')).decision).toBe('auto_approve')
    expect(gate.cardFor({ name: 'run_command' })).toBeUndefined()
    expect(gate.factsHold(card!.facts)).toBe(true)
  })

  it('resolves the data folder: ClaudeUI’s choice must be absolute; else agy’s default, no flag', () => {
    expect(resolveAgyGeminiDir('/x/gem')).toEqual({ geminiDir: '/x/gem', passGeminiDir: true })
    expect(resolveAgyGeminiDir(undefined).passGeminiDir).toBe(false)
    expect(resolveAgyGeminiDir(undefined).geminiDir).toMatch(/\.gemini$/)
    expect(() => resolveAgyGeminiDir('rel/gem')).toThrow(AgyGateError)
  })
})
