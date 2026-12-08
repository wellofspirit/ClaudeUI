/** @vitest-environment node */
import { describe, expect, it } from 'vitest'
import { runCapture } from '../run'

const script = "process.stdout.write('out'); process.stderr.write('why'); process.exit(3)"

describe('runCapture', () => {
  it('discards stderr by default and keeps it with captureStderr', async () => {
    const plain = await runCapture(process.execPath, ['-e', script], { timeoutMs: 10_000 })
    expect(plain).toEqual({ stdout: 'out', code: 3, timedOut: false })
    const kept = await runCapture(process.execPath, ['-e', script], {
      timeoutMs: 10_000,
      captureStderr: true
    })
    expect(kept).toEqual({ stdout: 'out', stderr: 'why', code: 3, timedOut: false })
  })
})
