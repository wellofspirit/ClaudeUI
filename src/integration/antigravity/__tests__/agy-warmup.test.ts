import { existsSync, readdirSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AcpConnection } from '../../../core/acp/AcpConnection'
import warmup from '../agy-warmup'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

it('does not spawn without opt-in or without the selected binary', async () => {
  const spawn = vi.spyOn(AcpConnection, 'spawn').mockRejectedValue(Error('unexpected spawn'))
  vi.stubEnv('AGY_INTEGRATION_TESTS', undefined)
  vi.stubEnv('CLAUDEUI_ANTIGRAVITY_CLI', process.execPath)
  await warmup()
  vi.stubEnv('AGY_INTEGRATION_TESTS', '1')
  vi.stubEnv('CLAUDEUI_ANTIGRAVITY_CLI', join(process.execPath, 'not-an-executable'))
  await warmup()
  expect(spawn).not.toHaveBeenCalled()
})

it('warns and removes the workspace if agy cannot spawn, without aborting other suites', async () => {
  vi.stubEnv('AGY_INTEGRATION_TESTS', '1')
  vi.stubEnv('CLAUDEUI_ANTIGRAVITY_CLI', process.execPath)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const spawn = vi.spyOn(AcpConnection, 'spawn').mockRejectedValue(Error('cannot start'))
  await expect(warmup()).resolves.toBeUndefined()
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    '[agy warm-up] failed: spawning agy; the agy suites may fail'
  )
  expect(existsSync(spawn.mock.calls[0][1].cwd!)).toBe(false)
})

it.each([true, false])(
  'awaits real exit before cleanup, including on session/new failure (success=%s)',
  async (success) => {
    vi.stubEnv('AGY_INTEGRATION_TESTS', '1')
    vi.stubEnv('CLAUDEUI_ANTIGRAVITY_CLI', process.execPath)
    vi.stubEnv('ANTIGRAVITY_GEMINI_DIR', 'must-not-be-inherited')
    const parentHome = process.env.HOME
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const calls: string[] = []
    let newParams: unknown
    let dir = ''
    let exit!: () => void
    const exited = new Promise<void>((resolve) => {
      exit = resolve
    })
    const dispose = vi.fn(() => {
      calls.push('dispose')
    })
    const spawn = vi.spyOn(AcpConnection, 'spawn').mockImplementation(async (launch, opts) => {
      expect(launch).toMatchObject({
        command: process.execPath,
        env: { HOME: userInfo().homedir, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
      })
      dir = opts.cwd!
      expect(dirname(dir)).toBe(tmpdir())
      expect(readdirSync(dir)).toEqual([])
      expect(opts.args).toEqual(['acp', '--disable-telemetry', '--gemini-dir', dir])
      expect(opts.env).toHaveProperty('ANTIGRAVITY_GEMINI_DIR', undefined)
      return {
        request: async (method: string, params: unknown) => {
          calls.push(method)
          if (method === 'initialize') return { protocolVersion: 1 }
          newParams = params
          if (!success) throw Error('backend unavailable')
          return { sessionId: 'test-session' }
        },
        dispose,
        exited
      } as unknown as AcpConnection
    })
    let done = false
    const result = warmup().finally(() => {
      done = true
    })
    try {
      await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
      expect(spawn).toHaveBeenCalledOnce()
      expect(calls).toEqual(['initialize', 'session/new', 'dispose'])
      expect(newParams).toEqual({ cwd: dir, mcpServers: [] })
      expect(warn).not.toHaveBeenCalled()
      expect(done).toBe(false)
      expect(existsSync(dir)).toBe(true)
      expect(process.env.HOME).toBe(parentHome)
    } finally {
      exit()
    }
    await expect(result).resolves.toBeUndefined()
    expect(existsSync(dir)).toBe(false)
    if (success) expect(warn).not.toHaveBeenCalled()
    else
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[agy warm-up] failed: ACP session/new; the agy suites may fail'
      )
  }
)
