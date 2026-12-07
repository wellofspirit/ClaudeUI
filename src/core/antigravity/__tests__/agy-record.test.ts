/** @vitest-environment node */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { AGY_RECORD_MAX_BODY_BYTES, AgyGateHost } from '../AgyGateHost'
import {
  AGY_REC_COMMAND,
  AGY_REC_KEY,
  AGY_REC_SOURCE,
  AGY_REC_VERSION,
  agyRecordEntry
} from '../agy-record-source'
import { AGY_HOOK_ENV } from '../agy-hook-source'

it('pins each published recorder version to immutable entry and script contents', () => {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  expect({ [AGY_REC_VERSION]: hash(AGY_REC_SOURCE) }).toEqual({
    '2': '1ad4ba2e600181a2950a5aabb058b16b275528537d1ef126820f6cc4a782e873'
  })
  expect({ [AGY_REC_KEY]: hash(JSON.stringify(agyRecordEntry('linux'))) }).toEqual({
    'claudeui-rec-v1': '276c9953e8c8c250259d1b5744aface580b004397c653adefb9ac90d8deb1f26'
  })
})

it('drops an oversized recorder body without changing the pre-tool route budget', async () => {
  const record = vi.fn(),
    decide = vi.fn(() => ({ decision: 'deny' }))
  const host = new AgyGateHost(decide, undefined, record)
  try {
    const { url, token } = await host.start()
    const post = (route: string, bytes: number) =>
      fetch(`${url}${route}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify('x'.repeat(bytes - 2))
      })
    expect(AGY_RECORD_MAX_BODY_BYTES).toBe(256 * 1024)
    expect((await post('/record', AGY_RECORD_MAX_BODY_BYTES)).status).toBe(204)
    expect((await post('/record', AGY_RECORD_MAX_BODY_BYTES + 1)).status).toBe(413)
    expect(record).toHaveBeenCalledTimes(1)
    expect(decide).not.toHaveBeenCalled()
    expect((await post('/pre-tool', AGY_RECORD_MAX_BODY_BYTES + 1)).status).toBe(200)
    expect(decide).toHaveBeenCalledTimes(1)
  } finally {
    host.dispose()
  }
})

const stop = {
  hookEventName: 'Stop',
  conversationId: 'child',
  rootConversationId: 'root',
  fullyIdle: true
}
function run(
  env: Record<string, string>,
  input = JSON.stringify({ ...stop, toolResponse: 'never forward' })
) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', AGY_REC_COMMAND], {
      env: { PATH: process.env.PATH, ...env },
      stdio: 'pipe'
    })
    let out = '',
      err = ''
    child.stdout.on('data', (s) => (out += s))
    child.stderr.on('data', (s) => (err += s))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out, err }))
    child.stdin.end(input)
  })
}
it.runIf(process.platform !== 'win32')(
  'record-only hook has a short timeout, silent success and failure, and clears NODE_OPTIONS before exec',
  async () => {
    const handler = { type: 'command', command: AGY_REC_COMMAND, timeout: 3 }
    expect(agyRecordEntry()).toEqual({
      PostToolUse: [{ matcher: '*', hooks: [handler] }],
      Stop: [handler]
    })
    const dir = mkdtempSync(path.join(tmpdir(), 'agy-rec-'))
    const record = vi.fn(),
      decide = vi.fn(() => ({ decision: 'deny' }))
    const host = new AgyGateHost(decide, undefined, record)
    try {
      const { url, token } = await host.start()
      const script = path.join(dir, 'rec.cjs')
      writeFileSync(script, AGY_REC_SOURCE)
      const env = {
        [AGY_HOOK_ENV.node]: process.execPath,
        [AGY_HOOK_ENV.recorder]: script,
        [AGY_HOOK_ENV.url]: url,
        [AGY_HOOK_ENV.token]: token,
        NODE_OPTIONS: '--require=/nonexistent/module.cjs'
      }
      const silent = { out: '', err: '', code: 0 }
      expect(await run(env)).toEqual(silent)
      expect(record).toHaveBeenCalledWith(stop)
      for (const malformed of [
        '{bad',
        'null',
        JSON.stringify({ ...stop, rootConversationId: {} }),
        JSON.stringify({ ...stop, hookEventName: 'PreToolUse' })
      ])
        expect(await run(env, malformed)).toEqual(silent)
      expect(decide).not.toHaveBeenCalled()
      for (const e of [
        {},
        { ...env, [AGY_HOOK_ENV.token]: 'wrong' },
        { ...env, [AGY_HOOK_ENV.url]: 'http://127.0.0.1:1' },
        { ...env, [AGY_HOOK_ENV.node]: '/missing-node' }
      ])
        expect(await run(e)).toEqual(silent)
      expect(record).toHaveBeenCalledTimes(1)
      writeFileSync(
        script,
        `console.log('{"decision":"continue","overwriteResult":"oops"}');process.exit(7)`
      )
      expect(await run(env)).toEqual(silent)
    } finally {
      host.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  }
)
