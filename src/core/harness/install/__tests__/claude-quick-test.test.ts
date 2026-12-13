/**
 * @vitest-environment node
 *
 * The differential quick test (ADR-127) against stub binaries: small node
 * scripts that play each answer a Claude Code build can give. The real
 * binaries are exercised by the installer in CI (`verify-claude-install`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn as realSpawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { quickTest, quickTestEnv } from '../claude-quick-test'

let tmp: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-test-'))
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

/**
 * A stub "binary": a node script answering control requests per `mode`. It is
 * run as `node <script> <args>` through an injected spawn, which works on
 * every OS (a `.js` cannot be spawned directly on Windows).
 */
function stub(mode: string): string {
  const file = path.join(tmp, `stub-${mode}.js`)
  fs.writeFileSync(
    file,
    `
const mode = ${JSON.stringify(mode)}
const fs = require('node:fs')
fs.writeFileSync(require('node:path').join(process.cwd(), 'cwd-marker'), process.env.HOME || '')
if (mode === 'crash') process.exit(3)
if (mode === 'lockhome') {
  // A directory its owner cannot empty: removing the home fails (POSIX), as a held one does on Windows.
  fs.mkdirSync('locked'); fs.writeFileSync('locked/f', ''); fs.chmodSync('locked', 0o500)
}
let buf = ''
const reply = (id, response) => process.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: id, ...response } }) + '\\n')
process.stdin.on('data', (c) => {
  buf += c
  let nl
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1)
    const m = JSON.parse(line)
    const id = m.request_id, sub = m.request.subtype, op = m.request.op
    if (mode === 'hang') continue
    if (sub === 'initialize') { if (mode === 'noinit') reply(id, { subtype: 'error', error: 'nope' }); else reply(id, { subtype: 'success', response: {} }); continue }
    if (mode === 'hang-after-init') continue
    if (sub !== 'dictate') continue
    if (mode === 'unsupported') { reply(id, { subtype: 'error', error: 'Unsupported control request subtype: dictate', error_code: 'unsupported_request' }); continue }
    if (mode === 'unsupported-no-code') { reply(id, { subtype: 'error', error: 'Unsupported control request subtype: dictate' }); continue }
    if (mode === 'other-error') { reply(id, { subtype: 'error', error: 'dictate is not available on this connection', error_code: 'unavailable_on_connection' }); continue }
    if (op === 'start') { reply(id, { subtype: 'success', response: mode === 'garbage' ? { weird: true } : { status: 'unavailable', reason: 'not_signed_in', text: '' } }); continue }
    if (op === 'cancel') { reply(id, { subtype: 'success', response: mode === 'cancel-not-done' ? { status: 'ok', done: false } : { status: 'ok', text: '', interim: '', done: true } }); continue }
  }
})
`
  )
  return file
}

const viaNode: typeof realSpawn = ((cmd: string, args: readonly string[], options: object) =>
  realSpawn(process.execPath, [cmd, ...args], options)) as typeof realSpawn

const run = (mode: string, timeoutMs = 10_000) =>
  quickTest(stub(mode), { spawn: viaNode, tmpRoot: tmp, timeoutMs, exitWaitMs: 2_000 })

describe('quickTest', () => {
  it('works: a structured start reply and a done cancel', async () => {
    expect(await run('works')).toEqual({ outcome: 'works', detail: 'start answered unavailable' })
  })

  it.each(['unsupported', 'unsupported-no-code'])(
    'unsupported: the gate is closed (%s)',
    async (mode) => {
      expect((await run(mode)).outcome).toBe('unsupported')
    }
  )

  it.each([
    ['other-error', 'dictate start errored'],
    ['garbage', 'dictate start gave no structured reply'],
    ['cancel-not-done', 'dictate cancel gave no done reply']
  ])('broken: %s', async (mode, detail) => {
    expect(await run(mode)).toEqual({ outcome: 'broken', detail })
  })

  it('cannot-run: the binary exits before initialize answers (the same bytes would again)', async () => {
    const r = await run('crash')
    expect(r.outcome).toBe('cannot-run')
    expect(r.transient).toBeUndefined()
  })

  it('cannot-run: initialize fails', async () => {
    expect(await run('noinit')).toEqual({ outcome: 'cannot-run', detail: 'initialize failed' })
  })

  it('times out as cannot-run before initialize, and as broken after it, both transient', async () => {
    expect(await run('hang', 500)).toMatchObject({ outcome: 'cannot-run', transient: true })
    expect(await run('hang-after-init', 500)).toMatchObject({ outcome: 'broken', transient: true })
  })

  it('cannot-run: the executable does not exist', async () => {
    const r = await quickTest(path.join(tmp, 'missing'), { tmpRoot: tmp, timeoutMs: 5_000 })
    expect(r).toMatchObject({ outcome: 'cannot-run', transient: true })
  })

  it('runs in a throwaway home, as its cwd, removed afterwards', async () => {
    await run('works')
    // The stub wrote its marker into its cwd: that directory is gone again.
    const left = fs.readdirSync(tmp).filter((n) => n.startsWith('claudeui-quick-test-'))
    expect(left).toEqual([])
  })

  it('keeps its answer when the temp home cannot be removed (a child still holding it)', async () => {
    try {
      await expect(run('lockhome')).resolves.toMatchObject({ outcome: 'works' })
    } finally {
      // Let afterEach remove what the stub locked.
      for (const home of fs.readdirSync(tmp).filter((n) => n.startsWith('claudeui-quick-test-'))) {
        const locked = path.join(tmp, home, 'locked')
        if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700)
      }
    }
  })

  it('rejects when cancelled', async () => {
    const controller = new AbortController()
    const p = quickTest(stub('hang'), {
      spawn: viaNode,
      tmpRoot: tmp,
      signal: controller.signal,
      exitWaitMs: 2_000
    })
    controller.abort(new Error('stop'))
    await expect(p).rejects.toThrow('stop')
  })
})

describe('quickTestEnv', () => {
  it('points every home at the throwaway dir and keeps the API offline', () => {
    const env = quickTestEnv('/x/home')
    expect(env.HOME).toBe('/x/home')
    expect(env.USERPROFILE).toBe('/x/home')
    expect(env.CLAUDE_CONFIG_DIR).toBe(path.join('/x/home', '.claude'))
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:9')
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('claude-desktop')
    // Not set: `nonessential_traffic` is a dictate refusal reason.
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined()
  })

  it('passes no host variable outside the allowlist', () => {
    process.env.CLAUDEUI_QUICK_TEST_SECRET = 'x'
    process.env.CLAUDE_CODE_GIT_BASH_PATH = 'C:\\Git\\bin\\bash.exe'
    try {
      expect(quickTestEnv('/h').CLAUDEUI_QUICK_TEST_SECRET).toBeUndefined()
      // Windows: Git Bash's location, which real sessions inherit too.
      expect(quickTestEnv('/h').CLAUDE_CODE_GIT_BASH_PATH).toBe('C:\\Git\\bin\\bash.exe')
    } finally {
      delete process.env.CLAUDEUI_QUICK_TEST_SECRET
      delete process.env.CLAUDE_CODE_GIT_BASH_PATH
    }
  })
})
