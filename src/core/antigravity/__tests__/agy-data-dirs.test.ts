/**
 * @vitest-environment node
 *
 * `agyDataDirs()`: the one data-folder snapshot every agy spawn takes, and the `ANTIGRAVITY_*`
 * environment rule (design review m4). Pure path arithmetic: no folder is created or read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import { homedir } from 'node:os'
import { AGY_HOOK_ENV } from '../agy-hook-source'
import { AgyGateError } from '../agy-gate'
import {
  AGY_GEMINI_DIR_ENV,
  agyDataDirs,
  agySpawnEnv,
  sameAgyDataDirs,
  withoutAgyEnv
} from '../agy-data-dirs'
import { acpSpawnSpec } from '../../acp/AcpConnection'

afterEach(() => vi.unstubAllEnvs())

describe('agyDataDirs', () => {
  it('under the override: the folder ClaudeUI chose, with --gemini-dir', () => {
    const geminiDir = path.resolve('/x/gem')
    const appDir = path.join(geminiDir, 'antigravity-cli')
    const dirs = agyDataDirs(geminiDir)
    expect(dirs).toEqual({
      geminiDir,
      passGeminiDir: true,
      appDir,
      brainDir: path.join(appDir, 'brain'),
      conversationsDir: path.join(appDir, 'conversations'),
      geminiDirArgs: ['--gemini-dir', geminiDir]
    })
  })

  it('without it: agy’s own ~/.gemini and no flag', () => {
    const dirs = agyDataDirs(undefined)
    expect(dirs.geminiDir).toBe(path.join(homedir(), '.gemini'))
    expect(dirs.passGeminiDir).toBe(false)
    expect(dirs.geminiDirArgs).toEqual([])
    expect(dirs.brainDir).toBe(path.join(homedir(), '.gemini', 'antigravity-cli', 'brain'))
  })

  it('reads CLAUDEUI_AGY_GEMINI_DIR by default', () => {
    expect(AGY_GEMINI_DIR_ENV).toBe('CLAUDEUI_AGY_GEMINI_DIR')
    const dir = path.resolve('/from/env')
    vi.stubEnv(AGY_GEMINI_DIR_ENV, dir)
    expect(agyDataDirs().geminiDir).toBe(dir)
    expect(agyDataDirs().passGeminiDir).toBe(true)
  })

  it('refuses a relative override', () => {
    expect(() => agyDataDirs('rel/gem')).toThrow(AgyGateError)
  })

  it('compares two snapshots by folder and flag', () => {
    expect(sameAgyDataDirs(agyDataDirs('/a'), agyDataDirs('/a'))).toBe(true)
    expect(sameAgyDataDirs(agyDataDirs('/a'), agyDataDirs('/b'))).toBe(false)
    const home = path.join(homedir(), '.gemini')
    expect(sameAgyDataDirs(agyDataDirs(home), agyDataDirs(undefined))).toBe(false)
  })
})

describe('the ANTIGRAVITY_* rule (m4)', () => {
  const base = {
    PATH: '/bin',
    ANTIGRAVITY_GEMINI_DIR: '/elsewhere',
    ANTIGRAVITY_APP_DATA_DIR: 'x',
    ANTIGRAVITY_CONVERSATION_ID: 'c',
    NOT_ANTIGRAVITY_X: 'kept'
  }

  it('agySpawnEnv unsets every ANTIGRAVITY_* key of the base, and the spawn removes them', () => {
    const inherited = {
      ...base,
      CLAUDEUI_AGY_HOOK: '/old',
      CLAUDEUI_AGY_HOOK_V1: '/old1',
      CLAUDEUI_AGY_HOOK_V2: '/stale',
      CLAUDEUI_AGY_HOOK_V3: '/future'
    }
    const env = agySpawnEnv({ [AGY_HOOK_ENV.hook]: '/hook.cjs' }, inherited)
    expect(env).toEqual({
      [AGY_HOOK_ENV.hook]: '/hook.cjs',
      CLAUDEUI_AGY_HOOK: undefined,
      CLAUDEUI_AGY_HOOK_V1: undefined,
      CLAUDEUI_AGY_HOOK_V3: undefined,
      ANTIGRAVITY_GEMINI_DIR: undefined,
      ANTIGRAVITY_APP_DATA_DIR: undefined,
      ANTIGRAVITY_CONVERSATION_ID: undefined
    })
    const composed = acpSpawnSpec(
      { command: '/agy', args: [], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
      { args: ['acp'], env },
      inherited
    ).env
    expect(Object.keys(composed).filter((k) => k.startsWith('ANTIGRAVITY_'))).toEqual([])
    expect(composed).toEqual({
      PATH: '/bin',
      NOT_ANTIGRAVITY_X: 'kept',
      [AGY_HOOK_ENV.hook]: '/hook.cjs',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
    })
  })

  it('withoutAgyEnv drops them from a complete environment', () => {
    expect(withoutAgyEnv(base)).toEqual({ PATH: '/bin', NOT_ANTIGRAVITY_X: 'kept' })
  })
})
