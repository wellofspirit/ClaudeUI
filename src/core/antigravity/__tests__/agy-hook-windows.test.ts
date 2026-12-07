/**
 * @vitest-environment node
 *
 * The Windows hook entries (`cmd /s /c`, ADR-126) and the entry self-test. The entry strings are
 * checked as text on every host; on Windows they run in a real `cmd.exe` exactly as agy launches
 * them (`cmd /s /c "<command>"`, one verbatim command line), across the failure matrix.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))

import {
  AGY_HOOK_COMMAND,
  AGY_HOOK_COMMAND_WIN32,
  AGY_HOOK_ENV,
  AGY_HOOK_TIMEOUT_S,
  AGY_NO_ANSWER_DENY,
  AGY_NO_CWD_IN_PATH_ENV,
  agyHookCommand,
  agyHooksEntry
} from '../agy-hook-source'
import {
  AGY_REC_COMMAND,
  AGY_REC_COMMAND_WIN32,
  AGY_REC_SOURCE,
  agyRecordEntry
} from '../agy-record-source'
import {
  AGY_ENTRY_SELFTEST_TIMEOUT_MS,
  resetAgyEntrySelfTestCache,
  runAgyEntrySelfTest
} from '../agy-entry-selftest'
import { AgyGateHost } from '../AgyGateHost'
import { writeAgyHookScript } from '../agy-gate'
import type { RunFn, RunResult } from '../../harness/detect/run'

const WIN32 = process.platform === 'win32'
const ALLOW = '{"decision":"allow"}'

describe('the Windows entries, as text (every host)', () => {
  it('chooses the entry by platform; POSIX keeps its sh command byte for byte', () => {
    expect(agyHookCommand('linux')).toBe(AGY_HOOK_COMMAND)
    expect(agyHookCommand('darwin')).toBe(AGY_HOOK_COMMAND)
    expect(agyHookCommand('win32')).toBe(AGY_HOOK_COMMAND_WIN32)
    expect(AGY_HOOK_COMMAND).toMatch(/^if \[ -n "\$CLAUDEUI_AGY_HOOK_V2" \]; then out=\$\(/)
    expect(agyHooksEntry('win32')).toEqual({
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: AGY_HOOK_COMMAND_WIN32, timeout: AGY_HOOK_TIMEOUT_S }]
        }
      ]
    })
    expect(agyHooksEntry('linux')).not.toEqual(agyHooksEntry('win32'))
    const recorder = (command: string, timeout: number) => {
      const handler = { type: 'command', command, timeout }
      return { PostToolUse: [{ matcher: '*', hooks: [handler] }], Stop: [handler] }
    }
    expect(agyRecordEntry('win32')).toEqual(recorder(AGY_REC_COMMAND_WIN32, 10))
    expect(agyRecordEntry('linux')).toEqual(recorder(AGY_REC_COMMAND, 3))
  })

  it('ships exactly the reviewed command strings', () => {
    const deny = AGY_NO_ANSWER_DENY
    expect(AGY_HOOK_COMMAND_WIN32).toBe(
      '(if defined CLAUDEUI_AGY_HOOK_V2 (set "ELECTRON_RUN_AS_NODE=1" & set "NODE_OPTIONS=" & ' +
        `"%CLAUDEUI_AGY_NODE%" "%CLAUDEUI_AGY_HOOK_V2%" || echo ${deny}) else (echo ${ALLOW})) & exit /b 0`
    )
    expect(AGY_REC_COMMAND_WIN32).toBe(
      '(if defined CLAUDEUI_AGY_REC (set "ELECTRON_RUN_AS_NODE=1" & set "NODE_OPTIONS=" & ' +
        '"%CLAUDEUI_AGY_NODE%" "%CLAUDEUI_AGY_REC%" >nul 2>&1)) & exit /b 0'
    )
  })

  it('the deny text holds no cmd metacharacter (it sits unquoted in a cmd block)', () => {
    const { decision, reason } = JSON.parse(AGY_NO_ANSWER_DENY) as Record<string, string>
    expect(decision).toBe('deny')
    expect(reason).not.toMatch(/[()&|<>^%!"]/)
  })

  it('outside the switch-on branch only cmd built-ins run, and exit /b 0 ends every branch', () => {
    // `(if defined X (<switch on>) else (<switch off>)) & exit /b 0`
    const decision =
      /^\(if defined (\w+) \((.+)\) else \((echo \{"decision":"allow"\})\)\) & exit \/b 0$/.exec(
        AGY_HOOK_COMMAND_WIN32
      )
    expect(decision).not.toBeNull()
    expect(decision![1]).toBe(AGY_HOOK_ENV.hook)
    expect(decision![2]).toContain(`"%${AGY_HOOK_ENV.node}%"`)
    const record = /^\(if defined (\w+) \((.+)\)\) & exit \/b 0$/.exec(AGY_REC_COMMAND_WIN32)
    expect(record).not.toBeNull()
    expect(record![1]).toBe(AGY_HOOK_ENV.recorder)
    // What is left once the switch-on branch is cut out names no executable.
    for (const outside of [
      AGY_HOOK_COMMAND_WIN32.replace(decision![2], ''),
      AGY_REC_COMMAND_WIN32.replace(record![2], '')
    ]) {
      const words = outside.match(/[A-Za-z_][\w.]*/g) ?? []
      const builtins = new Set(['if', 'defined', 'else', 'echo', 'exit', 'b', 'decision', 'allow'])
      expect(words.filter((w) => !builtins.has(w) && !/^CLAUDEUI_AGY_/.test(w))).toEqual([])
    }
    // The switch-on branch ends in the runtime only; the recorder's is silenced.
    expect(record![2]).toMatch(/ >nul 2>&1$/)
  })
})

/** The environment of a hook as agy runs it, minus ClaudeUI's own variables. */
function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^CLAUDEUI_/i.test(key)) env[key] = value
  }
  // A `--require` of a module that does not exist: it kills any Node that inherits it.
  return { ...env, NODE_OPTIONS: '--require nonexistent-module-claudeui', ...extra }
}

/** Run `command` as agy does: `cmd /s /c "<command>"` as one verbatim command line. */
function runEntry(
  command: string,
  extra: Record<string, string>,
  stdin: string | Buffer = '{"x":1}'
): Promise<{ stdout: string; code: number | null }> {
  const cmd = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, ['/s', '/c', `"${command}"`], {
      env: hookEnv(extra),
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.resume()
    child.on('error', reject)
    child.on('close', (code) => resolve({ stdout, code }))
    // A hook that never reads its payload may exit first.
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
  })
}

describe.runIf(WIN32 && /node(\.exe)?$/i.test(process.execPath))(
  'the entries in a real cmd.exe',
  () => {
    let root: string
    let dir: string
    let hookScript: string
    let ok: string
    let envdump: string
    let noisy: string
    const node = process.execPath
    const write = (name: string, body: string): string => {
      const file = path.join(dir, name)
      writeFileSync(file, body)
      return file
    }

    beforeAll(() => {
      root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy cmd & 100% (x) é ')))
      dir = path.join(root, 'scripts & (more) 50%')
      mkdirSync(dir)
      hookScript = writeAgyHookScript(path.join(root, 'hook'))
      ok = write(
        'ok.cjs',
        "process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({decision:'force_ask',reason:'a (b) & c % d'}),()=>process.exit(0))})"
      )
      write('crash.cjs', "throw new Error('boom')")
      envdump = write(
        'env.cjs',
        "process.stdout.write(JSON.stringify({decision:'allow',reason:String(process.env.ELECTRON_RUN_AS_NODE)+'/'+String(process.env.NODE_OPTIONS)}))"
      )
      noisy = write('noisy.cjs', "process.stdout.write('NOISE');process.exit(3)")
    })
    afterAll(() => rmSync(root, { recursive: true, force: true }))

    const on = (script: string, runtime = node) => ({
      [AGY_HOOK_ENV.hook]: script,
      [AGY_HOOK_ENV.node]: runtime
    })
    const DENY = AGY_NO_ANSWER_DENY

    it('decision, switch off: allow, exit 0, with a 5 MB payload nobody reads', async () => {
      const cmd = AGY_HOOK_COMMAND_WIN32
      expect(await runEntry(cmd, {})).toEqual({ stdout: `${ALLOW}\r\n`, code: 0 })
      expect(await runEntry(cmd, {}, Buffer.alloc(5_000_000, 'x'))).toEqual({
        stdout: `${ALLOW}\r\n`,
        code: 0
      })
    })

    it('decision, switch on: the script’s answer verbatim, exit 0', async () => {
      const out = await runEntry(AGY_HOOK_COMMAND_WIN32, on(ok))
      expect(out.code).toBe(0)
      expect(JSON.parse(out.stdout)).toEqual({ decision: 'force_ask', reason: 'a (b) & c % d' })
      expect(out.stdout.trim()).toBe(out.stdout.replace(/\r\n$/, ''))
    })

    it('decision: ELECTRON_RUN_AS_NODE is set and NODE_OPTIONS cleared for the runtime only', async () => {
      const out = await runEntry(AGY_HOOK_COMMAND_WIN32, on(envdump))
      expect(out.code).toBe(0)
      expect(JSON.parse(out.stdout)).toEqual({ decision: 'allow', reason: '1/undefined' })
    })

    it.each([
      ['a crashing script', () => on(path.join(dir, 'crash.cjs'))],
      ['a missing script', () => on(path.join(dir, 'missing.cjs'))],
      ['a missing runtime', () => on(ok, path.join(dir, 'no node.exe'))],
      ['an unset runtime variable', () => ({ [AGY_HOOK_ENV.hook]: ok })]
    ])(
      'decision: %s prints the deny and exits 0 (a failing hook would fail open)',
      async (_n, env) => {
        const out = await runEntry(AGY_HOOK_COMMAND_WIN32, env())
        expect(out.code).toBe(0)
        expect(out.stdout.replace(/\r\n$/, '')).toBe(DENY)
      }
    )

    it('decision: the real script, through the real gate host, prints bare JSON', async () => {
      const decide = vi.fn((_payload: unknown) => ({
        decision: 'force_ask',
        reason: 'ask (me) & "wait" 100%'
      }))
      const host = new AgyGateHost(decide)
      try {
        const { url, token } = await host.start()
        const payload = {
          conversationId: 'c1',
          rootConversationId: 'c1',
          hookEventName: 'PreToolUse',
          toolCall: {
            id: 'call_1',
            name: 'write_file',
            args: { Path: 'C:\\w\\a.txt', Content: 'x' }
          }
        }
        const out = await runEntry(
          AGY_HOOK_COMMAND_WIN32,
          { ...on(hookScript), [AGY_HOOK_ENV.url]: url, [AGY_HOOK_ENV.token]: token },
          JSON.stringify(payload)
        )
        expect(out.code).toBe(0)
        expect(out.stdout).toBe('{"decision":"force_ask","reason":"ask (me) & \\"wait\\" 100%"}')
        expect(decide).toHaveBeenCalledTimes(1)
        expect(JSON.stringify(decide.mock.calls[0])).not.toContain('"Content"')
        // No gate address: the script's own fail-closed deny, still bare JSON.
        const bare = await runEntry(AGY_HOOK_COMMAND_WIN32, on(hookScript), JSON.stringify(payload))
        expect(bare.code).toBe(0)
        expect(JSON.parse(bare.stdout)).toEqual({
          decision: 'deny',
          reason: 'ClaudeUI permission gate unavailable: no gate address'
        })
      } finally {
        host.dispose()
      }
    })

    it('recorder: silent and exit 0 in every case', async () => {
      const rec = (script: string, runtime = node) => ({
        [AGY_HOOK_ENV.recorder]: script,
        [AGY_HOOK_ENV.node]: runtime
      })
      const silent = { stdout: '', code: 0 }
      const cmd = AGY_REC_COMMAND_WIN32
      expect(await runEntry(cmd, {})).toEqual(silent)
      expect(await runEntry(cmd, rec(noisy))).toEqual(silent)
      expect(await runEntry(cmd, rec(noisy, 'C:\\nope\\node.exe'))).toEqual(silent)
      expect(await runEntry(cmd, { [AGY_HOOK_ENV.recorder]: noisy })).toEqual(silent)
      expect(await runEntry(cmd, rec(path.join(dir, 'missing.cjs')))).toEqual(silent)
    })

    it('recorder: the real script reaches the gate host through the entry', async () => {
      const record = vi.fn()
      const host = new AgyGateHost(() => ({ decision: 'deny' }), undefined, record)
      try {
        const { url, token } = await host.start()
        const script = write('rec-real.cjs', AGY_REC_SOURCE)
        const stop = {
          hookEventName: 'Stop',
          conversationId: 'child',
          rootConversationId: 'root',
          fullyIdle: true
        }
        const out = await runEntry(
          AGY_REC_COMMAND_WIN32,
          {
            [AGY_HOOK_ENV.recorder]: script,
            [AGY_HOOK_ENV.node]: node,
            [AGY_HOOK_ENV.url]: url,
            [AGY_HOOK_ENV.token]: token
          },
          JSON.stringify({ ...stop, toolResponse: 'never forwarded' })
        )
        expect(out).toEqual({ stdout: '', code: 0 })
        await vi.waitFor(() => expect(record).toHaveBeenCalledWith(stop))
      } finally {
        host.dispose()
      }
    })

    it('the self-test passes on the real entry, and on the entry as agy’s spawn environment gives it', async () => {
      resetAgyEntrySelfTestCache()
      expect(
        await runAgyEntrySelfTest({
          command: AGY_HOOK_COMMAND_WIN32,
          script: hookScript,
          runtime: node
        })
      ).toBeUndefined()
      // A broken runtime is caught, not cached as a pass.
      const problem = await runAgyEntrySelfTest({
        command: AGY_HOOK_COMMAND_WIN32,
        script: hookScript,
        runtime: path.join(dir, 'no node.exe')
      })
      expect(problem).toContain('with the switch on')
    })
  }
)

describe('the entry self-test (injected runner)', () => {
  const script = path.win32.join('C:\\Users\\u\\.claude\\ui\\agy-hook\\5', 'claudeui-agy-hook.cjs')
  const runtime = 'C:\\Program Files\\nodejs\\node.exe'
  const command = AGY_HOOK_COMMAND_WIN32
  const input = { command, script, runtime, baseEnv: { SystemRoot: 'D:\\Win', PATH: 'x' } }
  const PAYLOAD_DENY =
    '{"decision":"deny","reason":"ClaudeUI permission gate unavailable: the payload is not JSON"}'
  const ok = (stdout: string, code: number | null = 0): RunResult => ({
    stdout,
    code,
    timedOut: false
  })

  beforeEach(() => resetAgyEntrySelfTestCache())

  function runner(...results: RunResult[]) {
    const run = vi.fn<RunFn>()
    for (const r of results) run.mockResolvedValueOnce(r)
    return run
  }

  it('passes when both runs answer exactly, and runs cmd.exe as agy does', async () => {
    const run = runner(ok(`${ALLOW}\r\n`), ok(PAYLOAD_DENY))
    expect(await runAgyEntrySelfTest(input, run)).toBeUndefined()
    expect(run).toHaveBeenCalledTimes(2)
    const [off, on] = run.mock.calls
    expect(off[0]).toBe('D:\\Win\\System32\\cmd.exe')
    expect(off[1]).toEqual(['/s', '/c', `"${command}"`])
    expect(off[2]).toMatchObject({
      timeoutMs: AGY_ENTRY_SELFTEST_TIMEOUT_MS,
      windowsVerbatimArguments: true,
      cwd: 'C:\\Users\\u\\.claude\\ui\\agy-hook\\5'
    })
    expect(AGY_ENTRY_SELFTEST_TIMEOUT_MS).toBe(10_000)
    // Switch off: no entry switch; switch on: the script and the runtime; never the gate's address.
    expect(off[2].env).toMatchObject({ SystemRoot: 'D:\\Win', [AGY_NO_CWD_IN_PATH_ENV]: '1' })
    expect(Object.keys(off[2].env ?? {})).not.toContain(AGY_HOOK_ENV.hook)
    expect(on[2].env).toMatchObject({
      [AGY_HOOK_ENV.hook]: script,
      [AGY_HOOK_ENV.node]: runtime
    })
    for (const call of [off, on]) {
      expect(call[2].env).not.toHaveProperty(AGY_HOOK_ENV.url)
      expect(call[2].env).not.toHaveProperty(AGY_HOOK_ENV.token)
    }
  })

  it('takes agy’s spawn environment: no ANTIGRAVITY_*, no gate address, one NoDefaultCurrentDirectory…', async () => {
    const run = runner(ok(ALLOW), ok(PAYLOAD_DENY))
    await runAgyEntrySelfTest(
      {
        ...input,
        baseEnv: {
          ...input.baseEnv,
          ANTIGRAVITY_GEMINI_DIR: 'x',
          CLAUDEUI_AGY_GATE_TOKEN: 'secret',
          CLAUDEUI_AGY_HOOK_V2: 'stale',
          nodefaultcurrentdirectoryinexepath: '0'
        }
      },
      run
    )
    for (const [, , options] of run.mock.calls) {
      const keys = Object.keys(options.env ?? {})
      expect(keys.filter((k) => /^ANTIGRAVITY_/.test(k))).toEqual([])
      expect(keys).not.toContain(AGY_HOOK_ENV.token)
      expect(keys.filter((k) => k.toLowerCase() === AGY_NO_CWD_IN_PATH_ENV.toLowerCase())).toEqual([
        AGY_NO_CWD_IN_PATH_ENV
      ])
    }
    expect(Object.keys(run.mock.calls[0][2].env ?? {})).not.toContain(AGY_HOOK_ENV.hook)
  })

  it('falls back to C:\\Windows without SystemRoot', async () => {
    const run = runner(ok(ALLOW), ok(PAYLOAD_DENY))
    await runAgyEntrySelfTest({ ...input, baseEnv: { PATH: 'x' } }, run)
    expect(run.mock.calls[0][0]).toBe('C:\\Windows\\System32\\cmd.exe')
  })

  it.each([
    [
      'a banner before the allow (an AutoRun)',
      [ok(`Banner\r\n${ALLOW}\r\n`)],
      'with the switch off'
    ],
    ['a trailing line after the allow', [ok(`${ALLOW}\r\nmore`)], 'with the switch off'],
    ['nothing printed', [ok('')], 'with the switch off'],
    ['a nonzero exit', [ok(`${ALLOW}\r\n`, 1)], 'with the switch off'],
    [
      'polluted stdout with the switch on',
      [ok(ALLOW), ok(`Banner\r\n${PAYLOAD_DENY}`)],
      'with the switch on'
    ],
    ['a nonzero exit with the switch on', [ok(ALLOW), ok(PAYLOAD_DENY, 9)], 'with the switch on'],
    [
      'a mismatch with the switch on (the runtime did not run the script)',
      [ok(ALLOW), ok(`${ALLOW}\r\n`)],
      'with the switch on'
    ],
    [
      'the generic deny instead of the script’s (the script never ran)',
      [ok(ALLOW), ok(AGY_NO_ANSWER_DENY)],
      'with the switch on'
    ],
    [
      'a cmd.exe that cannot start',
      [{ stdout: '', code: null, timedOut: false, error: 'spawn ENOENT' } satisfies RunResult],
      'could not be started (spawn ENOENT)'
    ]
  ])('refuses %s', async (_name, results, text) => {
    const problem = await runAgyEntrySelfTest(input, runner(...results))
    expect(problem).toContain(text)
    expect(problem).toContain('AutoRun')
  })

  it('names a timeout by what did not answer, without the AutoRun hint', async () => {
    const timedOut = { stdout: '', code: null, timedOut: true } satisfies RunResult
    const off = await runAgyEntrySelfTest(input, runner(timedOut))
    expect(off).toBe('with the switch off: cmd.exe did not answer within 10 s.')
    const on = await runAgyEntrySelfTest(input, runner(ok(ALLOW), timedOut))
    expect(on).toBe(`with the switch on: ${runtime} did not answer within 10 s.`)
  })

  it('names what it saw, truncated', async () => {
    const problem = await runAgyEntrySelfTest(input, runner(ok('Z'.repeat(5000))))
    expect(problem).toContain('"ZZZ')
    expect(problem!.length).toBeLessThan(700)
  })

  it('caches the switch-on pass per runtime, script and command; the switch-off check always runs; a failure is not cached', async () => {
    const first = runner(ok(ALLOW), ok(PAYLOAD_DENY))
    expect(await runAgyEntrySelfTest(input, first)).toBeUndefined()
    // The next start re-runs only the switch-off check.
    const again = runner(ok(ALLOW))
    expect(await runAgyEntrySelfTest(input, again)).toBeUndefined()
    expect(again).toHaveBeenCalledTimes(1)
    expect(again.mock.calls[0][2].env).not.toHaveProperty(AGY_HOOK_ENV.hook)
    // An AutoRun added after the first pass is caught at the next gate start.
    expect(await runAgyEntrySelfTest(input, runner(ok(`Banner\r\n${ALLOW}`)))).toContain(
      'with the switch off'
    )
    // Another runtime is another test.
    const other = runner(ok(ALLOW), ok(PAYLOAD_DENY))
    await runAgyEntrySelfTest({ ...input, runtime: 'C:\\other\\node.exe' }, other)
    expect(other).toHaveBeenCalledTimes(2)
    // A failure is retried on the next start.
    const failing = { ...input, script: `${script}.2` }
    expect(await runAgyEntrySelfTest(failing, runner(ok('x')))).toBeDefined()
    const retry = runner(ok(ALLOW), ok(PAYLOAD_DENY))
    expect(await runAgyEntrySelfTest(failing, retry)).toBeUndefined()
    expect(retry).toHaveBeenCalledTimes(2)
  })
})
