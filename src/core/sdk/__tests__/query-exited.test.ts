/**
 * @vitest-environment node
 *
 * `QueryHandle.exited` against real child processes: the dispatcher resumes a session only once the
 * process that last ran it is gone, so this must settle on every way a process can go, and not before.
 */
import { describe, it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { query } from '../query'
import type { QueryHandle, SDKMessage } from '../types'

function run(
  command: string,
  args: string[],
  abortController = new AbortController()
): QueryHandle {
  return query({
    prompt: (async function* () {
      /* no prompt */
    })() as AsyncIterable<SDKMessage>,
    options: {
      abortController,
      spawnClaudeCodeProcess: () => spawn(command, args, { stdio: 'pipe' })
    }
  })
}

const settled = (handle: QueryHandle, ms: number): Promise<boolean> =>
  Promise.race([
    handle.exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))
  ])

describe('QueryHandle.exited', () => {
  it('settles when the process is terminated, not when it is only asked to go', async () => {
    const abort = new AbortController()
    // Takes a moment to go after SIGTERM, as cli.js does.
    const script =
      "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300)); console.error('up'); setInterval(() => {}, 1000)"
    const child = spawn(process.execPath, ['-e', script], { stdio: 'pipe' })
    const handle = query({
      prompt: (async function* () {
        /* no prompt */
      })() as AsyncIterable<SDKMessage>,
      options: { abortController: abort, spawnClaudeCodeProcess: () => child }
    })
    await new Promise((resolve) => child.stderr.once('data', resolve))
    abort.abort()
    expect(await settled(handle, 50)).toBe(process.platform === 'win32')
    expect(await settled(handle, 5_000)).toBe(true)
  })

  it('settles when the process ends by itself, and when it never started', async () => {
    expect(await settled(run(process.execPath, ['-e', '']), 5_000)).toBe(true)
    expect(await settled(run('/no/such/binary', []), 5_000)).toBe(true)
  })
})
