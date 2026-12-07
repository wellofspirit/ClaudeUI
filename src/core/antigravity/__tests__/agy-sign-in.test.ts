/**
 * @vitest-environment node
 *
 * Antigravity sign-in (S7 Part A): ClaudeUI runs agy's own `agy acp --login` and relays the pasted
 * code. Driven against a fake agy (`fixtures/fake-agy-login.mjs`, the probe's captured text) run
 * by a real `spawn`: the argv and environment, the link and its host check, the code written once
 * and never logged nor surfaced, success → re-check, a failure's reason, cancel by EOF, the
 * bound, and one flow at a time. Never the real agy, never `~/.gemini`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'

const logger = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  isEnabled: () => false
}))
vi.mock('../../services/logger', () => ({ logger }))

import { AGY_NO_CWD_IN_PATH_ENV } from '../agy-hook-source'
import {
  AGY_SIGN_IN_CODE_MAX,
  AGY_SIGN_IN_ENDED,
  AgySignIn,
  AgySignInRefusal,
  agyLoginArgs,
  agySignInSpawnSpec,
  codeProblem,
  failureReason,
  findSignInUrlLine,
  redact,
  secretsOf,
  trustedSignInUrl,
  type AgySignInDeps,
  type AgySignInState
} from '../agy-sign-in'
import type { AgyDataDirs } from '../agy-data-dirs'
import type { AgyProbeResult } from '../agy-probe'

const FAKE = path.join(__dirname, 'fixtures', 'fake-agy-login.mjs')
const CODE = '4/0AVGzR1BxQe-secret-one-time-code_xyz'
const LANDING = `https://antigravity.google/oauth-callback?state=xyz&code=${encodeURIComponent(CODE)}&scope=openid`

let dir: string
let recordFile: string

function dirs(passGeminiDir = false): AgyDataDirs {
  const geminiDir = path.join(dir, 'gemini')
  return {
    geminiDir,
    passGeminiDir,
    appDir: path.join(geminiDir, 'antigravity-cli'),
    brainDir: path.join(geminiDir, 'antigravity-cli', 'brain'),
    conversationsDir: path.join(geminiDir, 'antigravity-cli', 'conversations'),
    geminiDirArgs: passGeminiDir ? ['--gemini-dir', geminiDir] : []
  }
}

interface Harness {
  flow: AgySignIn
  afterSignIn: ReturnType<typeof vi.fn<() => Promise<AgyProbeResult>>>
  killed: ChildProcess[]
}

function harness(scenario: string, over: Partial<AgySignInDeps> = {}): Harness {
  const killed: ChildProcess[] = []
  const afterSignIn = vi.fn(async (): Promise<AgyProbeResult> => ({ kind: 'ok' }))
  const flow = new AgySignIn({
    locate: () => ({
      launch: {
        command: process.execPath,
        args: [FAKE],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
      },
      version: '1.5.22'
    }),
    dataDirs: () => dirs(),
    authMethods: () => [],
    afterSignIn,
    killTree: (child) => {
      killed.push(child)
      child.kill('SIGKILL')
    },
    cwd: dir,
    baseEnv: {
      ...process.env,
      FAKE_AGY_SCENARIO: scenario,
      FAKE_AGY_RECORD: recordFile,
      ANTIGRAVITY_GEMINI_DIR: '/elsewhere'
    },
    cancelGraceMs: 2_000,
    ...over
  })
  return { flow, afterSignIn, killed }
}

function recorded(): {
  argv: string[]
  cwd: string
  env: Record<string, string | null>
  received: string[]
  eof?: boolean
} {
  return JSON.parse(readFileSync(recordFile, 'utf8'))
}

/** Everything any logger method was called with, as one string. */
function everythingLogged(): string {
  return JSON.stringify(
    [logger.warn, logger.info, logger.debug, logger.error].flatMap((fn) => fn.mock.calls)
  )
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 10))
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'agy-sign-in-'))
  recordFile = path.join(dir, 'record.json')
  for (const fn of [logger.warn, logger.info, logger.debug, logger.error]) fn.mockClear()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('pure helpers', () => {
  it('takes the advertised terminal method’s args when safe, else --login', () => {
    expect(agyLoginArgs([])).toEqual(['--login'])
    expect(
      agyLoginArgs([
        { id: 'oauth', name: 'Google' },
        { id: 'terminal-login', name: 'Terminal', type: 'terminal', args: ['--login'] }
      ])
    ).toEqual(['--login'])
    expect(
      agyLoginArgs([{ id: 't', name: 'T', type: 'terminal', args: ['--sign-in', '--quiet'] }])
    ).toEqual(['--sign-in', '--quiet'])
    for (const args of [
      [],
      ['login'],
      ['--gemini-dir'],
      ['--app-data-dir'],
      ['--login', '; rm -rf ~'],
      ['--a', '--b', '--c', '--d', '--e']
    ]) {
      expect(agyLoginArgs([{ id: 't', name: 'T', type: 'terminal', args }])).toEqual(['--login'])
    }
  })

  it('trusts only https://accounts.google.com links', () => {
    expect(trustedSignInUrl('https://accounts.google.com/o/oauth2/auth?x=1')).toBe(
      'https://accounts.google.com/o/oauth2/auth?x=1'
    )
    for (const bad of [
      'http://accounts.google.com/o/oauth2/auth',
      'https://accounts.google.com.evil.example/x',
      'https://evil.example/?accounts.google.com',
      'https://user:pw@accounts.google.com/x',
      'https://accounts.google.com:8443/x',
      'javascript:alert(1)',
      'not a url'
    ]) {
      expect(trustedSignInUrl(bad)).toBeNull()
    }
  })

  it('finds the URL line among agy’s output', () => {
    expect(
      findSignInUrlLine([
        'Open this link in a browser to log in with Google:',
        '',
        '  https://accounts.google.com/o/oauth2/auth?a=b  ',
        ''
      ])
    ).toBe('https://accounts.google.com/o/oauth2/auth?a=b')
    expect(findSignInUrlLine(['see https://x.example/ for help'])).toBeNull()
  })

  it('accepts one line up to the cap, and its refusals never quote the input', () => {
    expect(codeProblem(CODE)).toBeNull()
    expect(codeProblem(LANDING)).toBeNull()
    expect(codeProblem('')).not.toBeNull()
    expect(codeProblem('x'.repeat(AGY_SIGN_IN_CODE_MAX + 1))).not.toBeNull()
    for (const bad of [`${CODE}\nsecond`, `${CODE}\r`, `a\tb`, 'a\u0000b']) {
      const problem = codeProblem(bad)
      expect(problem).not.toBeNull()
      expect(problem).not.toContain(CODE)
    }
  })

  it('redacts the pasted text and a landing URL’s code, raw and encoded', () => {
    const secrets = secretsOf(LANDING)
    expect(redact(`bad: ${LANDING}`, secrets)).not.toContain(CODE)
    expect(redact(`bad code ${CODE}`, secrets)).toBe('bad code [redacted]')
    expect(redact(`bad ${encodeURIComponent(CODE)}`, secrets)).toBe('bad [redacted]')
    expect(redact(`bad ${encodeURIComponent(CODE).replace(/%2F/g, '%2f')}`, secrets)).toBe(
      'bad [redacted]'
    )
  })

  it('a failure reason is agy’s last meaningful line, redacted and capped', () => {
    const exit = { code: 2, signal: null }
    expect(
      failureReason(
        ['Then paste the authorization code, or …', `Error: bad code ${CODE}`],
        secretsOf(CODE),
        exit
      )
    ).toBe('Error: bad code [redacted]')
    expect(failureReason([], [], exit)).toBe('Antigravity exited with code 2.')
    expect(
      failureReason(['https://accounts.google.com/x'], [], { code: null, signal: 'SIGKILL' })
    ).toBe('Antigravity was stopped (SIGKILL).')
    expect(failureReason(['x'.repeat(1000)], [], exit).length).toBeLessThanOrEqual(300)
  })

  it('the spawn spec keeps the launch’s env, adds NO_COLOR and drops ANTIGRAVITY_*', () => {
    const spec = agySignInSpawnSpec(
      { command: '/store/antigravity', args: [], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
      ['acp', '--disable-telemetry', '--login'],
      { PATH: '/usr/bin', HOME: '/h', ANTIGRAVITY_APP_DATA_DIR: '/x' }
    )
    expect(spec.command).toBe('/store/antigravity')
    expect(spec.args).toEqual(['acp', '--disable-telemetry', '--login'])
    expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(spec.env.NO_COLOR).toBe('1')
    expect(Object.keys(spec.env).some((k) => k.startsWith('ANTIGRAVITY_'))).toBe(false)
    expect(spec.env[AGY_NO_CWD_IN_PATH_ENV]).toBe(process.platform === 'win32' ? '1' : undefined)
  })
})

describe('AgySignIn against a fake agy', () => {
  /** A state without its flow id. */
  const phase = (state: AgySignInState): AgySignInState => {
    const { flowId: _flowId, ...rest } = state
    return rest as AgySignInState
  }

  it('starts agy’s own --login (argv, env, cwd) and answers its Google link with a flow id', async () => {
    const h = harness('ok', { dataDirs: () => dirs(true) })
    const state = await h.flow.start()
    expect(state.phase).toBe('awaiting-code')
    expect(state.flowId).toMatch(/^[0-9a-f-]{36}$/)
    expect(state.phase === 'awaiting-code' && state.url).toMatch(
      /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/
    )
    const rec = recorded()
    expect(rec.argv).toEqual([
      'acp',
      '--disable-telemetry',
      '--gemini-dir',
      path.join(dir, 'gemini'),
      '--login'
    ])
    expect(rec.env).toEqual({
      NO_COLOR: '1',
      ANTIGRAVITY_GEMINI_DIR: null,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
    })
    expect(rec.cwd).toBe(realpath(dir))
    await h.flow.cancel(state.flowId)
  })

  it('a link split across two reads is joined before it is read', async () => {
    const h = harness('split-url')
    const state = await h.flow.start()
    expect(state.phase).toBe('awaiting-code')
    expect(state.phase === 'awaiting-code' && state.url).toMatch(/state=xyz$/)
    await h.flow.cancel(state.flowId)
  })

  it('writes the code once with a newline, then success re-checks the sign-in', async () => {
    const h = harness('ok')
    const { flowId } = await h.flow.start()
    const state = await h.flow.submit(`  ${CODE}  `, flowId)
    expect(state).toEqual({ phase: 'succeeded', flowId })
    expect(h.afterSignIn).toHaveBeenCalledTimes(1)
    const rec = recorded()
    expect(rec.received).toEqual([CODE])
    expect(rec.eof).toBe(true)
    // Once: a second submit is refused, and nothing more reaches agy.
    await expect(h.flow.submit(CODE, flowId)).rejects.toBeInstanceOf(AgySignInRefusal)
    expect(everythingLogged()).not.toContain(CODE)
    expect(everythingLogged()).not.toContain('secret-one-time')
  })

  it('a code for another flow id, or none, is refused and never reaches agy', async () => {
    const h = harness('ok')
    const { flowId } = await h.flow.start()
    for (const wrong of ['not-this-flow', '', undefined, null]) {
      const err = await h.flow.submit(CODE, wrong).catch((e: Error) => e)
      expect(err).toBeInstanceOf(AgySignInRefusal)
      expect((err as Error).message).toBe(AGY_SIGN_IN_ENDED)
    }
    expect(h.flow.status().phase).toBe('awaiting-code')
    expect(recorded().received).toEqual([])
    await h.flow.cancel(flowId)
  })

  it('cancel names its flow: another id does nothing, a missing one is refused', async () => {
    const h = harness('ok')
    const { flowId } = await h.flow.start()
    await h.flow.cancel('another-clients-flow')
    expect(h.flow.status().phase).toBe('awaiting-code')
    await expect(h.flow.cancel(undefined)).rejects.toBeInstanceOf(AgySignInRefusal)
    expect(h.flow.status().phase).toBe('awaiting-code')
    await h.flow.cancel(flowId)
    expect(h.flow.status()).toEqual({ phase: 'idle' })
    // The ended flow's id now answers "ended", never another flow's state.
    expect(h.flow.status(flowId)).toEqual({ phase: 'failed', error: AGY_SIGN_IN_ENDED })
  })

  it('a re-check that still says signed out is a failure with agy’s words', async () => {
    const h = harness('ok')
    h.afterSignIn.mockResolvedValueOnce({ kind: 'signed-out', message: 'Authentication required' })
    const { flowId } = await h.flow.start()
    const state = await h.flow.submit(CODE, flowId)
    expect(state.phase).toBe('failed')
    expect(state.phase === 'failed' && state.error).toContain('Authentication required')
  })

  it('a rejected code fails with agy’s reason, and the code is never surfaced or logged', async () => {
    const h = harness('reject')
    const { flowId } = await h.flow.start()
    const state = await h.flow.submit(LANDING, flowId)
    expect(state.phase).toBe('failed')
    const error = state.phase === 'failed' ? state.error : ''
    expect(error).toMatch(/^Error: invalid authorization code/)
    expect(error).not.toContain(CODE)
    expect(error).not.toContain(encodeURIComponent(CODE))
    expect(error).not.toContain('secret-one-time')
    expect(h.afterSignIn).not.toHaveBeenCalled()
    expect(everythingLogged()).not.toContain('secret-one-time')
  })

  it('agy failing before the link: failed with its last line', async () => {
    const h = harness('exit-early')
    expect(phase(await h.flow.start())).toEqual({
      phase: 'failed',
      error: 'Error: could not reach the sign-in service'
    })
  })

  it('agy exiting 0 without asking is a sign-in (re-checked)', async () => {
    const h = harness('exit-0-early')
    expect(phase(await h.flow.start())).toEqual({ phase: 'succeeded' })
    expect(h.afterSignIn).toHaveBeenCalledTimes(1)
  })

  it('a link to another host is refused, never handed out, and agy is ended', async () => {
    const h = harness('bad-host')
    const state = await h.flow.start()
    expect(state.phase).toBe('failed')
    expect(JSON.stringify(state)).not.toContain('evil.example/o/oauth2')
    expect(state.phase === 'failed' && state.error).toContain('evil.example')
    expect(h.killed).toHaveLength(1)
    await until(() => h.killed[0].exitCode !== null || h.killed[0].signalCode !== null)
  })

  // The real sign-in child's POSIX shutdown keeps its cwd open on Windows, where agy cannot run.
  it.skipIf(process.platform === 'win32')('no link in time: failed, and agy is ended', async () => {
    const h = harness('no-url', { urlWaitMs: 200 })
    expect(phase(await h.flow.start())).toEqual({
      phase: 'failed',
      error: 'Antigravity did not offer a sign-in link.'
    })
    expect(h.killed).toHaveLength(1)
  })

  it('cancel closes stdin: agy exits on its own (no kill) and the flow is idle', async () => {
    const h = harness('ok')
    const { flowId } = await h.flow.start()
    await h.flow.cancel(flowId)
    expect(h.flow.status()).toEqual({ phase: 'idle' })
    expect(recorded().eof).toBe(true)
    expect(recorded().received).toEqual([])
    expect(h.killed).toHaveLength(0)
  })

  it('cancel kills the tree when agy ignores the EOF', async () => {
    const h = harness('hang-after-code', { cancelGraceMs: 100 })
    const { flowId } = await h.flow.start()
    await h.flow.cancel(flowId)
    expect(h.killed).toHaveLength(1)
    expect(h.flow.status()).toEqual({ phase: 'idle' })
  })

  it('no cancel while agy finishes after the code: it is left to exit (review m2)', async () => {
    const h = harness('slow-ok', {
      submitWaitMs: 20,
      cancelGraceMs: 50,
      baseEnv: {
        ...process.env,
        FAKE_AGY_SCENARIO: 'slow-ok',
        FAKE_AGY_RECORD: recordFile,
        FAKE_AGY_FINISH_MS: '400'
      }
    })
    const { flowId } = await h.flow.start()
    expect(phase(await h.flow.submit(CODE, flowId))).toEqual({ phase: 'verifying' })
    await h.flow.cancel(flowId)
    expect(h.killed).toHaveLength(0)
    await until(() => h.flow.status().phase === 'succeeded')
    expect(h.killed).toHaveLength(0)
  })

  it('a code agy never answers is bounded by the flow’s timeout', async () => {
    const h = harness('hang-after-code', { maxMs: 400, submitWaitMs: 5_000 })
    const { flowId } = await h.flow.start()
    expect(phase(await h.flow.submit(CODE, flowId))).toEqual({
      phase: 'failed',
      error: 'The sign-in timed out. Start again.'
    })
    expect(h.killed).toHaveLength(1)
  })

  it('submit answers verifying past its wait; status(flowId) then reports the outcome', async () => {
    const h = harness('slow-ok', { submitWaitMs: 50 })
    const { flowId } = await h.flow.start()
    expect(await h.flow.submit(CODE, flowId)).toEqual({ phase: 'verifying', flowId })
    await until(() => h.flow.status(flowId).phase === 'succeeded')
  })

  it('one flow at a time: concurrent starts share it; a later start answers the same flow, never killing it', async () => {
    const children: ChildProcess[] = []
    const spawnFn = ((...args: Parameters<typeof spawn>) => {
      const child = spawn(...args)
      children.push(child)
      return child
    }) as typeof spawn
    const h = harness('ok', { spawnFn })
    const [a, b] = await Promise.all([h.flow.start(), h.flow.start()])
    expect(a).toEqual(b)
    const again = await h.flow.start()
    expect(again).toEqual(a)
    expect(children).toHaveLength(1)
    expect(children[0].exitCode).toBeNull()
    await h.flow.cancel(a.flowId)
    // After it ended, a start is a new flow with a new id.
    const fresh = await h.flow.start()
    expect(children).toHaveLength(2)
    expect(fresh.flowId).not.toBe(a.flowId)
    await h.flow.cancel(fresh.flowId)
  })

  it('a start while a code is being checked is refused', async () => {
    const h = harness('hang-after-code', { submitWaitMs: 20, maxMs: 1_000 })
    const { flowId } = await h.flow.start()
    expect(phase(await h.flow.submit(CODE, flowId))).toEqual({ phase: 'verifying' })
    await expect(h.flow.start()).rejects.toBeInstanceOf(AgySignInRefusal)
    await until(() => h.flow.status().phase === 'failed')
  })

  it('bad input is refused without ending the flow, and without quoting it', async () => {
    const h = harness('ok')
    const { flowId } = await h.flow.start()
    const err = await h.flow.submit(`${CODE}\nmore`, flowId).catch((e: Error) => e)
    expect(err).toBeInstanceOf(AgySignInRefusal)
    expect((err as Error).message).not.toContain(CODE)
    expect(h.flow.status().phase).toBe('awaiting-code')
    expect(recorded().received).toEqual([])
    await h.flow.cancel(flowId)
  })

  it('submit with no flow is refused; not installed fails the start', async () => {
    const h = harness('ok', { locate: () => null })
    await expect(h.flow.submit(CODE, 'x')).rejects.toBeInstanceOf(AgySignInRefusal)
    expect(await h.flow.start()).toEqual({
      phase: 'failed',
      error: 'Antigravity is not installed.'
    })
  })

  describe('quit (core stop)', () => {
    it('prepareQuit ends a flow waiting for its code by EOF (no kill)', async () => {
      const h = harness('ok')
      await h.flow.start()
      await h.flow.prepareQuit(2_000)
      expect(recorded().eof).toBe(true)
      expect(recorded().received).toEqual([])
      expect(h.killed).toHaveLength(0)
      expect(h.flow.status()).toEqual({ phase: 'idle' })
    })

    it('prepareQuit lets a finishing flow exit, within its wait', async () => {
      const h = harness('slow-ok', { submitWaitMs: 20 })
      const { flowId } = await h.flow.start()
      await h.flow.submit(CODE, flowId)
      await h.flow.prepareQuit(5_000)
      expect(h.killed).toHaveLength(0)
      await until(() => h.flow.status().phase === 'succeeded')
    })

    // This real child deliberately ignores shutdown; agy is not a supported Windows process.
    it.skipIf(process.platform === 'win32')(
      'prepareQuit’s wait is bounded: a finishing agy that never exits does not hold the quit',
      async () => {
        const h = harness('hang-after-code', { submitWaitMs: 20 })
        const { flowId } = await h.flow.start()
        await h.flow.submit(CODE, flowId)
        const began = Date.now()
        await h.flow.prepareQuit(150)
        expect(Date.now() - began).toBeLessThan(1_500)
        expect(h.killed).toHaveLength(0)
        expect(h.flow.status().phase).toBe('verifying')
        h.killed.length = 0
        // Test cleanup only: the fake never exits on its own.
        ;(h.flow as unknown as { run: { child: ChildProcess } }).run.child.kill('SIGKILL')
      }
    )

    it('stop sends EOF to a flow still waiting for its code, and leaves a finishing one', async () => {
      const waiting = harness('ok')
      await waiting.flow.start()
      waiting.flow.stop()
      await until(() => waiting.flow.status().phase === 'idle')
      expect(recorded().eof).toBe(true)

      const finishing = harness('slow-ok', { submitWaitMs: 20 })
      const { flowId } = await finishing.flow.start()
      await finishing.flow.submit(CODE, flowId)
      finishing.flow.stop()
      await until(() => finishing.flow.status().phase === 'succeeded')
      expect(finishing.killed).toHaveLength(0)
    })

    it('with no flow, both are no-ops', async () => {
      const h = harness('ok')
      await expect(h.flow.prepareQuit(10)).resolves.toBeUndefined()
      expect(() => h.flow.stop()).not.toThrow()
    })
  })
})

function realpath(p: string): string {
  // macOS tmpdir is a symlink (/var → /private/var); a child's cwd reports the real path.
  return realpathSync(p)
}
