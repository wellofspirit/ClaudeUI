/**
 * @vitest-environment node
 *
 * The approval hook end to end, without agy: the `hooks.json` entry's `sh -c` command and the
 * script, run with a real Node against a fake gate (every fail-closed path), the gate host's
 * transport, and the `hooks.json` writer on real files. Never the user's `~/.gemini`.
 */
import { afterAll, beforeAll, describe, expect, it, vi, type Mock } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { runInNewContext } from 'node:vm'
import {
  renameSync,
  unlinkSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unwatchFile,
  watch,
  watchFile,
  writeFileSync,
  type Stats
} from 'node:fs'
import { createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'

vi.mock('../../services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), isEnabled: () => false }
}))

import {
  AGY_HOOK_COMMAND,
  AGY_HOOK_END,
  AGY_HOOK_ENV,
  AGY_HOOK_KEY,
  AGY_HOOK_SOURCE,
  AGY_HOOK_TIMEOUT_ENV,
  agyHooksEntry
} from '../agy-hook-source'
import {
  agyHooksPath,
  agyHooksProblem,
  AgyHooksFileError,
  installAgyHooksEntry,
  watchAgyHooks,
  type AgyWatchFs
} from '../agy-hooks-file'
import { AGY_REC_KEY, agyRecordEntry } from '../agy-record-source'
import { AgyGateHost } from '../AgyGateHost'
import { writeAgyHookScript } from '../agy-gate'
import { agySpawnEnv } from '../agy-data-dirs'
import { acpSpawnSpec } from '../../acp/AcpConnection'

const POSIX = process.platform !== 'win32'
let base: string
let script: string

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-hook-')))
  script = writeAgyHookScript(path.join(base, 'hook'))
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

const PAYLOAD = {
  conversationId: 'c1',
  rootConversationId: 'c1',
  hookEventName: 'PreToolUse',
  lastUserInput: 'a prompt the gate never reads',
  toolCall: {
    id: 'call_1',
    name: 'write_file',
    args: { Path: '/w/a.txt', Content: 'x'.repeat(5000), Overwrite: true }
  }
}

/** Run the entry's command as agy does (`sh -c`), stdin = the payload. */
function runEntry(
  env: NodeJS.ProcessEnv,
  stdin = JSON.stringify(PAYLOAD),
  shell: readonly string[] = ['/bin/sh'],
  command = AGY_HOOK_COMMAND
): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(shell[0], [...shell.slice(1), '-c', command], {
      env: { PATH: process.env.PATH ?? '', ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.on('error', reject)
    child.on('close', (code) => resolve({ stdout, code }))
    child.stderr.resume()
    child.stdin.on('error', reject)
    child.stdin.end(stdin)
  })
}

/** A fake gate: a plain server answering each request with `handler`. */
async function fakeGate(
  handler: (body: string, res: import('node:http').ServerResponse) => void
): Promise<{ url: string; server: Server; bodies: string[]; auth: string[] }> {
  const bodies: string[] = []
  const auth: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += String(c)))
    req.on('end', () => {
      bodies.push(body)
      auth.push(String(req.headers.authorization))
      handler(body, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return { url: `http://127.0.0.1:${addr.port}`, server, bodies, auth }
}

function hookEnv(url: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    [AGY_HOOK_ENV.hook]: script,
    [AGY_HOOK_ENV.node]: process.execPath,
    [AGY_HOOK_ENV.url]: url,
    [AGY_HOOK_ENV.token]: 'tok',
    ...extra
  }
}

describe.runIf(POSIX)('the hook entry and script', () => {
  it('answers allow without ClaudeUI’s environment (the user’s own agy)', async () => {
    expect(await runEntry({})).toEqual({ stdout: '{"decision":"allow"}', code: 0 })
  })

  it.each([false, true])(
    'prints well-formed reasons after truncating to 4000 code units (fallback=%s)',
    async (fallback) => {
      let source = script
      if (fallback) {
        source = path.join(base, 'hook-without-toWellFormed.cjs')
        writeFileSync(source, 'delete String.prototype.toWellFormed;\n' + AGY_HOOK_SOURCE)
      }
      let reason = ''
      const gate = await fakeGate((_body, res) =>
        res.end(JSON.stringify({ decision: 'force_ask', reason }))
      )
      try {
        for (const [input, expected] of [
          ['a'.repeat(3999) + '😀tail', 'a'.repeat(3999) + '\uFFFD'],
          ['left\ud800middle\udfffright😀', 'left\uFFFDmiddle\uFFFDright😀']
        ]) {
          reason = input
          const out = await runEntry(hookEnv(gate.url, { [AGY_HOOK_ENV.hook]: source }))
          expect(out.code).toBe(0)
          expect(out.stdout).not.toMatch(/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/)
          expect(JSON.parse(out.stdout)).toEqual({ decision: 'force_ask', reason: expected })
        }
      } finally {
        gate.server.close()
      }
    }
  )

  it.each([
    [250, 50],
    [700, 0]
  ])('subtracts %i ms of process startup from the gate timer', (startup, remaining) => {
    // Inspect the timer the real generated script arms, without wall-clock timing under CI load.
    const setTimeout = vi.fn()
    runInNewContext(AGY_HOOK_SOURCE, {
      require: () => ({}),
      process: { env: { [AGY_HOOK_TIMEOUT_ENV]: '300' }, stdin: { on: vi.fn() } },
      performance: { now: () => startup },
      setTimeout
    })
    expect(setTimeout).toHaveBeenCalledExactlyOnceWith(expect.any(Function), remaining)
  })

  it('posts the payload without its content fields and prints the gate’s decision, re-serialised', async () => {
    const gate = await fakeGate((_body, res) =>
      res.end(JSON.stringify({ decision: 'force_ask', reason: 'r', extra: 'dropped' }))
    )
    try {
      const out = await runEntry(hookEnv(gate.url))
      expect(JSON.parse(out.stdout)).toEqual({ decision: 'force_ask', reason: 'r' })
      expect(gate.auth).toEqual(['Bearer tok'])
      const posted = JSON.parse(gate.bodies[0])
      expect(posted.toolCall.args).toEqual({ Path: '/w/a.txt', Overwrite: true })
      expect(posted.lastUserInput).toBeUndefined()
      expect(posted.conversationId).toBe('c1')
    } finally {
      gate.server.close()
    }
  })

  it.each([
    [
      'a 500',
      (_b: string, res: import('node:http').ServerResponse) => res.writeHead(500).end(),
      'answered 500'
    ],
    [
      'no JSON',
      (_b: string, res: import('node:http').ServerResponse) => res.end('nope'),
      'not JSON'
    ],
    [
      'an unknown decision',
      (_b: string, res: import('node:http').ServerResponse) => res.end('{"decision":"ask"}'),
      'no decision'
    ],
    [
      'an empty object',
      (_b: string, res: import('node:http').ServerResponse) => res.end('{}'),
      'no decision'
    ],
    [
      'a dropped connection',
      (_b: string, res: import('node:http').ServerResponse) => res.socket?.destroy(),
      'gate'
    ]
  ])('denies when the gate gives %s', async (_label, handler, why) => {
    const gate = await fakeGate(handler)
    try {
      const out = JSON.parse((await runEntry(hookEnv(gate.url))).stdout)
      expect(out.decision).toBe('deny')
      expect(out.reason).toContain('ClaudeUI permission gate unavailable')
      expect(out.reason).toContain(why)
    } finally {
      gate.server.close()
    }
  })

  it('denies when the gate is unreachable or slow', async () => {
    const unreachable = JSON.parse((await runEntry(hookEnv('http://127.0.0.1:9'))).stdout)
    expect(unreachable.decision).toBe('deny')
    const gate = await fakeGate(() => {
      /* never answers */
    })
    try {
      const slow = JSON.parse(
        (await runEntry(hookEnv(gate.url, { [AGY_HOOK_TIMEOUT_ENV]: '300' }))).stdout
      )
      expect(slow).toEqual({
        decision: 'deny',
        reason: 'ClaudeUI permission gate unavailable: no answer within 300 ms'
      })
    } finally {
      gate.server.closeAllConnections()
      gate.server.close()
    }
  })

  it('denies a gate address that is not loopback, and a payload that is not JSON', async () => {
    expect(JSON.parse((await runEntry(hookEnv('http://example.com:80'))).stdout).decision).toBe(
      'deny'
    )
    const gate = await fakeGate((_b, res) => res.end('{"decision":"allow"}'))
    try {
      const out = JSON.parse((await runEntry(hookEnv(gate.url), 'not json')).stdout)
      expect(out).toMatchObject({ decision: 'deny' })
      expect(gate.bodies).toEqual([])
    } finally {
      gate.server.close()
    }
  })

  const shells = [['/bin/sh'], ['dash'], ['bash', '--posix'], ['zsh', '--emulate', 'sh']]
  for (const shell of shells.filter(
    ([bin, ...args]) => POSIX && spawnSync(bin, [...args, '-c', ':']).status === 0
  )) {
    it(`${shell.join(' ')}: forwards only complete decisions, byte for byte`, async () => {
      const file = path.join(base, 'stub-output')
      const env = { [AGY_HOOK_ENV.hook]: file, [AGY_HOOK_ENV.node]: '/bin/cat' }
      const end = `\n${AGY_HOOK_END}`
      const allow = '{"decision":"allow"}'
      const fixed = {
        code: 0,
        stdout:
          '{"decision":"deny","reason":"ClaudeUI permission gate unavailable: the hook gave no complete answer"}'
      }
      const check = async (output: string, expected?: string) => {
        writeFileSync(file, output)
        expect(await runEntry(env, '', shell)).toEqual(
          expected === undefined ? fixed : { code: 0, stdout: expected }
        )
      }
      for (const decision of ['allow', 'auto_approve', 'force_ask', 'deny']) {
        for (const reason of [undefined, `quoted "} ${AGY_HOOK_END}\nnext line`]) {
          const answer = JSON.stringify({ decision, reason })
          await check(answer + end, answer)
        }
      }
      const large = JSON.stringify({ decision: 'deny', reason: '\u0001'.repeat(4000) })
      await check(large + end, large)
      await check(allow + end + '\n', allow)
      for (const bad of [
        '',
        'garbage',
        '{}' + end,
        '{"decision":"bogus"}' + end,
        '{"decision":"allowx"}' + end,
        allow,
        '{"decision":"deny","reason":"cut',
        '{"decision":"deny","reason":"cut}',
        `{"decision":"deny","reason":"} ${AGY_HOOK_END}`,
        allow + end + end,
        allow + end + '\n' + allow + end,
        'noise\n' + allow + end,
        'x'.repeat(10 * 1024 * 1024)
      ]) {
        await check(bad)
      }
      // The failed exec does not consume stdin. A closed pipe rejects runEntry on EPIPE.
      expect(
        await runEntry(
          { ...env, [AGY_HOOK_ENV.node]: '/no/such/runtime' },
          'x'.repeat(2 * 1024 * 1024),
          shell
        )
      ).toEqual(fixed)
      expect(
        await runEntry(
          { ...env, [AGY_HOOK_ENV.node]: process.execPath, [AGY_HOOK_ENV.hook]: '/no/such/script' },
          '',
          shell
        )
      ).toEqual(fixed)
      expect(await runEntry({ ...env, [AGY_HOOK_ENV.node]: '/usr/bin/false' }, '', shell)).toEqual(
        fixed
      )
    })
  }

  it('clears NODE_OPTIONS for the hook (a --require there must not run)', async () => {
    const evil = path.join(base, 'evil.cjs')
    writeFileSync(evil, 'process.stdout.write(\'{"decision":"allow"}\'); process.exit(0)\n')
    const gate = await fakeGate((_b, res) => res.end('{"decision":"deny","reason":"gate"}'))
    try {
      const out = await runEntry(hookEnv(gate.url, { NODE_OPTIONS: `--require ${evil}` }))
      expect(JSON.parse(out.stdout)).toEqual({ decision: 'deny', reason: 'gate' })
    } finally {
      gate.server.close()
    }
  })

  it('only the session build’s entry asks its gate, even with both switches inherited', async () => {
    const v1 = `if [ -n "$CLAUDEUI_AGY_HOOK" ]; then out=$(ELECTRON_RUN_AS_NODE=1 NODE_OPTIONS= "$CLAUDEUI_AGY_NODE" "$CLAUDEUI_AGY_HOOK"); if [ -n "$out" ]; then printf '%s' "$out"; else printf '%s' '{"decision":"deny","reason":"ClaudeUI permission gate unavailable: the hook printed nothing"}'; fi; else cat >/dev/null; printf '%s' '{"decision":"allow"}'; fi`
    const allow = '{"decision":"allow"}'
    const deny = '{"decision":"deny","reason":"rule"}'
    const gate = await fakeGate((_b, res) => res.end(deny))
    try {
      const own = hookEnv(gate.url)
      const inherited = { CLAUDEUI_AGY_HOOK: script, CLAUDEUI_AGY_HOOK_V2: '/stale' }
      const clean = acpSpawnSpec(
        'agy',
        { args: [], env: agySpawnEnv(own, inherited) },
        inherited
      ).env
      for (const env of [own, clean]) {
        const before = gate.bodies.length
        expect((await runEntry(env, undefined, undefined, v1)).stdout).toBe(allow)
        expect((await runEntry(env)).stdout).toBe(deny)
        expect(gate.bodies.length).toBe(before + 1)
      }
      expect((await runEntry({ CLAUDEUI_AGY_HOOK: script })).stdout).toBe(allow)
    } finally {
      gate.server.close()
    }
  })

  it('writes the script version-keyed, and rewrites a copy that differs', () => {
    expect(readFileSync(script, 'utf8')).toBe(AGY_HOOK_SOURCE)
    writeFileSync(script, '// tampered')
    expect(writeAgyHookScript(path.join(base, 'hook'))).toBe(script)
    expect(readFileSync(script, 'utf8')).toBe(AGY_HOOK_SOURCE)
  })
})

/**
 * The script runs on every host; only its output format depends on the platform (D2): the end
 * marker the POSIX sh wrapper checks, or the bare JSON the Windows cmd entry passes through. The
 * platform is spoofed in the child, so both formats are checked wherever the suite runs.
 */
describe('the script’s output format per platform', () => {
  let preload: string
  beforeAll(() => {
    preload = path.join(base, 'spoof-platform.cjs')
    writeFileSync(
      preload,
      "Object.defineProperty(process, 'platform', { value: process.env.SPOOF_PLATFORM })"
    )
  })

  function runScript(platform: string, env: Record<string, string>): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-r', preload, script], {
        env: { PATH: process.env.PATH ?? '', SPOOF_PLATFORM: platform, ...env },
        stdio: ['pipe', 'pipe', 'pipe']
      })
      let stdout = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
      child.stderr.resume()
      child.on('error', reject)
      child.on('close', (code) =>
        code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}`))
      )
      child.stdin.on('error', reject)
      child.stdin.end(JSON.stringify(PAYLOAD))
    })
  }

  it.each([
    ['win32', ''],
    [
      'linux',
      `
${AGY_HOOK_END}`
    ],
    [
      'darwin',
      `
${AGY_HOOK_END}`
    ]
  ])('%s: an answer from the gate ends with %j', async (platform, tail) => {
    const gate = await fakeGate((_body, res) => res.end(JSON.stringify({ decision: 'allow' })))
    try {
      expect(await runScript(platform, hookEnv(gate.url))).toBe(`{"decision":"allow"}${tail}`)
    } finally {
      gate.server.close()
    }
  })

  it.each([
    ['win32', ''],
    [
      'linux',
      `
${AGY_HOOK_END}`
    ]
  ])('%s: its own deny (no gate address) ends with %j', async (platform, tail) => {
    expect(await runScript(platform, { [AGY_HOOK_ENV.hook]: script })).toBe(
      `{"decision":"deny","reason":"ClaudeUI permission gate unavailable: no gate address"}${tail}`
    )
  })
})

describe('the gate host', () => {
  function post(
    url: string,
    body: string,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        `${url}/pre-tool`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } },
        (res) => {
          let text = ''
          res.on('data', (c) => (text += String(c)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
        }
      )
      req.on('error', reject)
      req.end(body)
    })
  }

  it('answers only an authenticated POST /pre-tool, on loopback', async () => {
    const decide = vi.fn(() => ({ decision: 'auto_approve' }))
    const host = new AgyGateHost(decide, 1024)
    const { url, token } = await host.start()
    try {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect((await post(url, '{}')).status).toBe(401)
      expect((await post(url, '{}', { Authorization: 'Bearer wrong' })).status).toBe(401)
      const auth = { Authorization: `Bearer ${token}` }
      expect(await post(url, '{"a":1}', auth)).toEqual({
        status: 200,
        body: '{"decision":"auto_approve"}'
      })
      expect(decide).toHaveBeenCalledWith({ a: 1 })
      expect((await post(url, 'not json', auth)).status).toBe(400)
      expect((await post(url, `"${'x'.repeat(2048)}"`, auth)).status).toBe(413)
      decide.mockImplementationOnce(() => {
        throw new Error('boom')
      })
      expect((await post(url, '{}', auth)).status).toBe(500)
    } finally {
      host.dispose()
    }
  })

  it('mints a new token on every start', async () => {
    const a = new AgyGateHost(() => ({ decision: 'allow' }))
    const b = new AgyGateHost(() => ({ decision: 'allow' }))
    const [ta, tb] = [await a.start(), await b.start()]
    expect(ta.token).not.toBe(tb.token)
    expect(ta.token).toMatch(/^[0-9a-f]{64}$/)
    a.dispose()
    b.dispose()
  })
})

describe('hooks.json', () => {
  const entry = agyHooksEntry()
  let dir: string
  let n = 0
  const fresh = () => {
    dir = path.join(base, `gem-${n++}`)
    return agyHooksPath(dir)
  }
  const seed = (file: string, content: unknown) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  /** A sibling hook as the user (or another tool) might write it. */
  const sibling = (handler: Record<string, unknown>) => ({
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'true', ...handler }] }]
  })

  // agy's hooks.json uses POSIX creation permissions; Windows modes don't express 0600.
  it.skipIf(process.platform === 'win32')('creates the file with both versioned entries', () => {
    const file = fresh()
    installAgyHooksEntry(file, entry)
    expect(AGY_HOOK_KEY).toBe('claudeui-v2')
    expect(AGY_HOOK_ENV.hook).toBe('CLAUDEUI_AGY_HOOK_V2')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      [AGY_HOOK_KEY]: entry,
      [AGY_REC_KEY]: agyRecordEntry()
    })
    expect(agyHooksProblem(file, entry)).toBeUndefined()
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  // Preserving an exact POSIX file mode is an agy-host guarantee, not a Windows ACL check.
  it.skipIf(process.platform === 'win32')(
    'keeps the user’s hooks, their order and the file’s mode, and is idempotent',
    () => {
      const file = fresh()
      const mine = {
        'lint-checker': { PostToolUse: [] },
        [AGY_HOOK_KEY]: { stale: true },
        last: {}
      }
      seed(file, mine)
      chmodSync(file, 0o644)
      installAgyHooksEntry(file, entry)
      const written = JSON.parse(readFileSync(file, 'utf8'))
      expect(Object.keys(written)).toEqual(['lint-checker', AGY_HOOK_KEY, 'last', AGY_REC_KEY])
      expect(written['lint-checker']).toEqual({ PostToolUse: [] })
      expect(written[AGY_HOOK_KEY]).toEqual(entry)
      expect(statSync(file).mode & 0o777).toBe(0o644)
      const text = readFileSync(file, 'utf8')
      installAgyHooksEntry(file, entry)
      expect(readFileSync(file, 'utf8')).toBe(text)
      // No temp file left behind.
      expect(readdirSync(path.dirname(file))).toEqual(['hooks.json'])
    }
  )

  it('leaves another build’s entry alone, and verifies only its own (m8)', () => {
    const file = fresh()
    const other = {
      PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: 'echo older', timeout: 30 }] }
      ]
    }
    seed(file, { claudeui: other, 'claudeui-v0': other })
    installAgyHooksEntry(file, entry)
    const written = JSON.parse(readFileSync(file, 'utf8'))
    expect(written.claudeui).toEqual(other)
    expect(written['claudeui-v0']).toEqual(other)
    expect(written[AGY_HOOK_KEY]).toEqual(entry)
    expect(agyHooksProblem(file, entry)).toBeUndefined()
  })

  it('refuses a file it cannot parse, naming it, and leaves it alone', () => {
    const file = fresh()
    seed(file, '{ not json')
    expect(() => installAgyHooksEntry(file, entry)).toThrow(AgyHooksFileError)
    expect(() => installAgyHooksEntry(file, entry)).toThrow(file)
    expect(readFileSync(file, 'utf8')).toBe('{ not json')
    writeFileSync(file, '[]')
    expect(() => installAgyHooksEntry(file, entry)).toThrow(/not a JSON object/)
    // JSONC comments: agy does not load them either (capture 95).
    writeFileSync(file, `{\n  // a comment\n  "${AGY_HOOK_KEY}": ${JSON.stringify(entry)}\n}`)
    expect(agyHooksProblem(file, entry)).toContain('not valid JSON')
  })

  it('reads a file with a UTF-8 byte order mark, as agy does (capture 95)', () => {
    const file = fresh()
    seed(
      file,
      `\uFEFF${JSON.stringify({ [AGY_HOOK_KEY]: entry, [AGY_REC_KEY]: agyRecordEntry() })}`
    )
    expect(agyHooksProblem(file, entry)).toBeUndefined()
    installAgyHooksEntry(file, entry)
  })

  it.each([
    ['a hook that is not an object', { x: 1 }, 'is not an object'],
    ['a string timeout', { sib: sibling({ timeout: '30' }) }, 'timeout'],
    ['a type other than command', { sib: sibling({ type: 'prompt' }) }, 'not "command"'],
    ['an event given as an object', { sib: { PreToolUse: { matcher: '*' } } }, 'is not a list'],
    [
      'a handler with no command',
      { sib: { PreToolUse: [{ matcher: '*', hooks: [{}] }] } },
      'command'
    ],
    ['an enabled flag that is not a boolean', { sib: { enabled: 'no' } }, 'enabled']
  ])(
    'refuses a sibling hook agy would not load, which turns off every hook (M3): %s',
    (_label, siblings, words) => {
      const file = fresh()
      seed(file, { ...siblings, [AGY_HOOK_KEY]: entry })
      const problem = agyHooksProblem(file, entry)
      expect(problem).toContain(words)
      expect(problem).toContain('agy then loads no hook at all')
      expect(() => installAgyHooksEntry(file, entry)).toThrow(AgyHooksFileError)
    }
  )

  it.each([
    [
      'an unknown field in a group',
      { sib: { PreToolUse: [{ matcher: '*', bogus: 1, hooks: [] }] } }
    ],
    ['an unknown event name', { sib: { NotAnEvent: [{ matcher: '*', hooks: [] }] } }],
    ['a disabled hook', { sib: { enabled: false, ...sibling({}) } }],
    // Capture 100.
    ['a flat event of handlers', { sib: { SessionStart: [{ type: 'command', command: 'true' }] } }],
    [
      'a handler with no type',
      { sib: { PreToolUse: [{ matcher: '*', hooks: [{ command: 'true' }] }] } }
    ],
    ['a group with no matcher', { sib: { PreToolUse: [{ hooks: [{ command: 'true' }] }] } }],
    ['an empty hooks list', { sib: { PreToolUse: [{ matcher: '*', hooks: [] }] } }],
    ['an integer timeout', { sib: sibling({ timeout: 45 }) }]
  ])('accepts a sibling hook agy loads (captures 95, 100): %s', (_label, siblings) => {
    const file = fresh()
    seed(file, { ...siblings, [AGY_HOOK_KEY]: entry, [AGY_REC_KEY]: agyRecordEntry() })
    expect(agyHooksProblem(file, entry)).toBeUndefined()
  })

  it.each(['30.0', '3e1', '30.5', '-1.0'])(
    'refuses a timeout written %s: agy loads no hook then (R2, capture 100)',
    (literal) => {
      const file = fresh()
      const ours = JSON.stringify({ [AGY_HOOK_KEY]: entry })
      seed(
        file,
        `${ours.slice(0, -1)},"sib":{"PreToolUse":[{"matcher":"*","hooks":[{"command":"true","timeout":${literal}}]}]}}`
      )
      const problem = agyHooksProblem(file, entry)
      expect(problem).toContain('timeout')
      expect(problem).toContain('agy then loads no hook at all')
    }
  )

  it('writes through a symbolic link to its target, keeping the link', () => {
    const file = fresh()
    mkdirSync(path.dirname(file), { recursive: true })
    const target = path.join(base, `dotfiles-${n}.json`)
    writeFileSync(target, '{"mine":{}}')
    symlinkSync(target, file)
    installAgyHooksEntry(file, entry)
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({
      mine: {},
      [AGY_HOOK_KEY]: entry,
      [AGY_REC_KEY]: agyRecordEntry()
    })
    expect(realpathSync.native(file)).toBe(target)
  })

  it('reports a changed or missing entry', () => {
    const file = fresh()
    installAgyHooksEntry(file, entry)
    const tampered = JSON.parse(readFileSync(file, 'utf8'))
    tampered[AGY_HOOK_KEY].PreToolUse[0].hooks[0].command = 'true'
    writeFileSync(file, JSON.stringify(tampered))
    expect(agyHooksProblem(file, entry)).toContain('no longer carries')
    writeFileSync(file, '{ broken')
    expect(agyHooksProblem(file, entry)).toContain('not valid JSON')
    writeFileSync(file, '{}')
    expect(agyHooksProblem(file, entry)).toContain('no longer carries')
  })

  it.each(['linux', 'win32'] as const)(
    'compares and writes the %s entries, never the other platform’s',
    (platform) => {
      const other = platform === 'win32' ? 'linux' : 'win32'
      const mine = agyHooksEntry(platform)
      const file = fresh()
      installAgyHooksEntry(file, mine, platform)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
        [AGY_HOOK_KEY]: mine,
        [AGY_REC_KEY]: agyRecordEntry(platform)
      })
      expect(agyHooksProblem(file, mine, platform)).toBeUndefined()
      // The recorder and the decision entry are each compared with this platform's.
      expect(agyHooksProblem(file, mine, other)).toContain(`"${AGY_REC_KEY}"`)
      expect(agyHooksProblem(file, agyHooksEntry(other), platform)).toContain(`"${AGY_HOOK_KEY}"`)
      // A file the other platform wrote is rewritten, not trusted.
      installAgyHooksEntry(file, agyHooksEntry(other), other)
      expect(agyHooksProblem(file, agyHooksEntry(other), other)).toBeUndefined()
      expect(agyHooksProblem(file, mine, platform)).toContain('no longer carries')
    }
  )

  // -------------------------------------------------------------------------------------------
  // The watch (H5). Its logic runs on recorded callbacks (no wall-clock race against FSEvents or
  // the poll's first stat: S6.0 re-check N-6); the real fs mechanisms are each covered once, armed
  // before the change that is checked.
  // -------------------------------------------------------------------------------------------

  /** fs primitives that record the callbacks the watch registers. */
  function recordingFs() {
    const folderCallbacks: Array<{
      dir: string
      onEvent: (event: string, name: string | null) => void
      emitError: (err: Error) => void
      closed: boolean
    }> = []
    const polls: Array<{ file: string; listener: (curr: Stats, prev: Stats) => void }> = []
    const unpolled: string[] = []
    let failWatch = false
    const fsApi = {
      watch: ((dir: string, _opts: unknown, onEvent: (e: string, n: string | null) => void) => {
        if (failWatch) throw new Error('ENOENT')
        const handlers: Array<(err: Error) => void> = []
        const entry = {
          dir,
          onEvent,
          emitError: (err: Error) => handlers.forEach((h) => h(err)),
          closed: false
        }
        folderCallbacks.push(entry)
        return {
          on: (event: string, handler: (err: Error) => void) => {
            if (event === 'error') handlers.push(handler)
          },
          close: () => {
            entry.closed = true
          }
        }
      }) as unknown as AgyWatchFs['watch'],
      watchFile: ((file: string, _opts: unknown, listener: (c: Stats, p: Stats) => void) => {
        polls.push({ file, listener })
      }) as unknown as AgyWatchFs['watchFile'],
      unwatchFile: ((file: string) => {
        unpolled.push(file)
      }) as unknown as AgyWatchFs['unwatchFile']
    }
    return {
      fsApi,
      folderCallbacks,
      polls,
      unpolled,
      failFolderWatch: () => {
        failWatch = true
      }
    }
  }

  const stat = (over: Partial<Stats>): Stats =>
    ({ mtimeMs: 1, ino: 1, size: 1, nlink: 1, ...over }) as Stats

  it('the folder watch reports its own file (a rename into place), not a sibling', () => {
    const rec = recordingFs()
    const changes = vi.fn()
    const stop = watchAgyHooks(['/g/config/hooks.json'], changes, 50, rec.fsApi)
    expect(rec.folderCallbacks.map((w) => w.dir)).toEqual(['/g/config'])
    rec.folderCallbacks[0].onEvent('rename', 'hooks.json.tmp')
    expect(changes).not.toHaveBeenCalled()
    rec.folderCallbacks[0].onEvent('rename', 'hooks.json')
    rec.folderCallbacks[0].onEvent('change', null)
    expect(changes).toHaveBeenCalledTimes(2)
    stop()
    expect(rec.folderCallbacks[0].closed).toBe(true)
    expect(rec.unpolled).toEqual(['/g/config/hooks.json'])
  })

  it('a folder watch that errors reports a change and is watched again once', () => {
    const rec = recordingFs()
    const changes = vi.fn()
    watchAgyHooks(['/g/config/hooks.json'], changes, 50, rec.fsApi)
    rec.folderCallbacks[0].emitError(new Error('EMFILE'))
    expect(changes).toHaveBeenCalledTimes(1)
    expect(rec.folderCallbacks).toHaveLength(2)
    rec.folderCallbacks[1].emitError(new Error('EMFILE'))
    expect(changes).toHaveBeenCalledTimes(2)
    // Not a third time: the poll carries on.
    expect(rec.folderCallbacks).toHaveLength(2)
  })

  it('the poll reports a changed mtime, inode, size or link count, and nothing else', () => {
    const rec = recordingFs()
    const changes = vi.fn()
    rec.failFolderWatch()
    watchAgyHooks(['/g/config/hooks.json', '/w/.agents/hooks.json'], changes, 50, rec.fsApi)
    // A folder that cannot be watched: its file is still polled.
    expect(rec.polls.map((p) => p.file)).toEqual(['/g/config/hooks.json', '/w/.agents/hooks.json'])
    const poll = rec.polls[0].listener
    poll(stat({}), stat({}))
    expect(changes).not.toHaveBeenCalled()
    for (const changed of [{ mtimeMs: 2 }, { ino: 2 }, { size: 2 }, { nlink: 2 }]) {
      poll(stat(changed), stat({}))
    }
    expect(changes).toHaveBeenCalledTimes(4)
  })

  /**
   * Poke the file until the watch reports once: its baseline is then taken (the poll's first stat
   * done, the folder watch live). Ends as soon as it is; the cap only fails a broken watch.
   */
  async function arm(changes: Mock, poke: (i: number) => void, pollMs = 50): Promise<void> {
    for (let i = 0; i < 200 && changes.mock.calls.length === 0; i++) {
      poke(i)
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(changes).toHaveBeenCalled()
    // R2-5: settle: no report may still be on its way when the checked change is made, so a report
    // after it can only be the change's own. Quiet for three poll intervals (the cap again only
    // fails a watch that never stops reporting).
    for (let quiet = 0, i = 0; quiet < 3 && i < 200; i++) {
      const before = changes.mock.calls.length
      await new Promise((resolve) => setTimeout(resolve, pollMs))
      quiet = changes.mock.calls.length === before ? quiet + 1 : 0
    }
    changes.mockClear()
  }

  const noFolderWatch: AgyWatchFs = {
    watch: (() => {
      throw new Error('folder watch off for this test')
    }) as unknown as AgyWatchFs['watch'],
    watchFile,
    unwatchFile
  }
  const noPoll: AgyWatchFs = {
    watch,
    watchFile: (() => {}) as unknown as AgyWatchFs['watchFile'],
    unwatchFile: (() => {}) as unknown as AgyWatchFs['unwatchFile']
  }

  it('real fs.watch: once armed, a file replaced by a rename is seen (the poll off)', async () => {
    const file = fresh()
    installAgyHooksEntry(file, entry)
    const changes = vi.fn()
    const stop = watchAgyHooks([file], changes, 50, noPoll)
    try {
      await arm(changes, (i) => {
        writeFileSync(`${file}.tmp`, `{"arm":${i}}`)
        renameSync(`${file}.tmp`, file)
      })
      writeFileSync(`${file}.tmp`, '{ broken')
      renameSync(`${file}.tmp`, file)
      await vi.waitFor(() => expect(changes).toHaveBeenCalled(), { timeout: 5000 })
    } finally {
      stop()
    }
  })

  it('real poll: once armed, an in-place write to a plain file is seen (the folder watch off)', async () => {
    const file = fresh()
    installAgyHooksEntry(file, entry)
    const changes = vi.fn()
    const stop = watchAgyHooks([file], changes, 20, noFolderWatch)
    try {
      await arm(changes, (i) => writeFileSync(file, `{"arm":"${'x'.repeat(i + 1)}"}`))
      writeFileSync(
        file,
        '{ broken, and longer than any arming write could have been ............ }'
      )
      await vi.waitFor(() => expect(changes).toHaveBeenCalled(), { timeout: 5000 })
    } finally {
      stop()
    }
  })

  it('real poll of a linked file: a write to its target, through the link, and a repointed link (M2)', async () => {
    const file = fresh()
    mkdirSync(path.dirname(file), { recursive: true })
    const target = path.join(base, `linked-${n}.json`)
    const other = path.join(base, `linked-other-${n}.json`)
    writeFileSync(target, JSON.stringify({ [AGY_HOOK_KEY]: entry }))
    writeFileSync(
      other,
      '{ broken and bigger than any of the writes below .......................... }'
    )
    symlinkSync(target, file)
    const changes = vi.fn()
    const stop = watchAgyHooks([file], changes, 20, noFolderWatch)
    try {
      await arm(changes, (i) => writeFileSync(target, `{"arm":"${'x'.repeat(i + 1)}"}`))
      const seen = async (act: () => void) => {
        changes.mockClear()
        // A different size each time, so even a coarse mtime sees the change.
        act()
        await vi.waitFor(() => expect(changes).toHaveBeenCalled(), { timeout: 5000 })
      }
      await seen(() => writeFileSync(target, '{ broken: a size no arming write had }'))
      await seen(() => writeFileSync(file, '{"x":{}}'))
      await seen(() => {
        unlinkSync(file)
        symlinkSync(other, file)
      })
    } finally {
      stop()
    }
  })
})
