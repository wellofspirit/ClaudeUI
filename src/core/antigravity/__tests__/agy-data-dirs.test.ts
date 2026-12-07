/**
 * @vitest-environment node
 *
 * `agyDataDirs()`: the one data-folder snapshot every agy spawn takes, and the `ANTIGRAVITY_*`
 * environment rule (design review m4). Pure path arithmetic: no folder is created or read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import { homedir } from 'node:os'
import { AGY_HOOK_ENV, AGY_NO_CWD_IN_PATH_ENV } from '../agy-hook-source'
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
    const env = agySpawnEnv({ [AGY_HOOK_ENV.hook]: '/hook.cjs' }, inherited, 'linux')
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
    expect(withoutAgyEnv(base, 'linux')).toEqual({ PATH: '/bin', NOT_ANTIGRAVITY_X: 'kept' })
  })

  it('matches the names by case on Windows, whose environment ignores it, and only there', () => {
    const inherited = {
      PATH: 'x',
      antigravity_gemini_dir: 'g',
      Antigravity_App_Data_Dir: 'a',
      claudeui_agy_hook: '/old',
      ClaudeUI_Agy_Hook_V1: '/old1'
    }
    expect(agySpawnEnv({}, inherited, 'win32')).toEqual({
      antigravity_gemini_dir: undefined,
      Antigravity_App_Data_Dir: undefined,
      claudeui_agy_hook: undefined,
      ClaudeUI_Agy_Hook_V1: undefined,
      [AGY_NO_CWD_IN_PATH_ENV]: '1'
    })
    expect(withoutAgyEnv(inherited, 'win32')).toEqual({
      PATH: 'x',
      claudeui_agy_hook: '/old',
      ClaudeUI_Agy_Hook_V1: '/old1',
      [AGY_NO_CWD_IN_PATH_ENV]: '1'
    })
    expect(agySpawnEnv({}, inherited, 'linux')).toEqual({})
    expect(withoutAgyEnv(inherited, 'linux')).toEqual(inherited)
  })
})

describe('NoDefaultCurrentDirectoryInExePath (a cmd.bat in the workspace defeated the hook)', () => {
  const own = { [AGY_HOOK_ENV.hook]: '/hook.cjs' }

  it('every agy spawn environment carries it on Windows, and none does elsewhere', () => {
    expect(agySpawnEnv(own, { PATH: 'x' }, 'win32')).toEqual({
      ...own,
      [AGY_NO_CWD_IN_PATH_ENV]: '1'
    })
    expect(withoutAgyEnv({ PATH: 'x' }, 'win32')).toEqual({
      PATH: 'x',
      [AGY_NO_CWD_IN_PATH_ENV]: '1'
    })
    for (const platform of ['linux', 'darwin'] as const) {
      expect(agySpawnEnv(own, { PATH: 'x' }, platform)).toEqual(own)
      expect(withoutAgyEnv({ PATH: 'x' }, platform)).toEqual({ PATH: 'x' })
    }
  })

  it('wins over an inherited value, whatever its case, in the environment the process gets', () => {
    const inherited = { PATH: 'x', nodefaultcurrentdirectoryinexepath: '0' }
    const env = agySpawnEnv(own, inherited, 'win32')
    const spawned = acpSpawnSpec(
      { command: 'agy', args: [] },
      { args: ['acp'], env },
      inherited
    ).env
    expect(Object.keys(spawned).filter((k) => /^nodefaultcurrent/i.test(k))).toEqual([
      AGY_NO_CWD_IN_PATH_ENV
    ])
    expect(spawned[AGY_NO_CWD_IN_PATH_ENV]).toBe('1')
    const complete = withoutAgyEnv({ ...inherited, [AGY_NO_CWD_IN_PATH_ENV]: '0' }, 'win32')
    expect(Object.keys(complete).filter((k) => /^nodefaultcurrent/i.test(k))).toEqual([
      AGY_NO_CWD_IN_PATH_ENV
    ])
    expect(complete[AGY_NO_CWD_IN_PATH_ENV]).toBe('1')
  })
})
