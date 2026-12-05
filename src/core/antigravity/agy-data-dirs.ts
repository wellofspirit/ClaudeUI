/**
 * Where agy keeps its data, as one snapshot every agy spawn and every agy file access takes
 * (S6.0): the gemini dir (`CLAUDEUI_AGY_GEMINI_DIR`, else agy's own `~/.gemini`), the
 * `--gemini-dir` arguments that override needs, and the app, brain and conversations folders
 * under it. ClaudeUI never passes `--app-data-dir`, so the app folder is agy's default
 * `antigravity-cli` (protocol findings). One source, so an override can never miss a spawn.
 *
 * Also the environment rule every agy spawn follows (design review m4): agy reads
 * `ANTIGRAVITY_*` variables (`ANTIGRAVITY_GEMINI_DIR`, `ANTIGRAVITY_APP_DATA_DIR`, …) that could
 * point it at a data folder other than the one this snapshot names, so none is inherited.
 */
import path from 'node:path'
import { resolveAgyGeminiDir } from './agy-gate'

/** The environment variable that points every agy process at its own data folder (`--gemini-dir`). */
export const AGY_GEMINI_DIR_ENV = 'CLAUDEUI_AGY_GEMINI_DIR'

/** agy's default app-data folder under the gemini dir. */
export const AGY_APP_DIR_NAME = 'antigravity-cli'

/** agy's own environment variables: never inherited by an agy ClaudeUI starts (m4). */
export const AGY_ENV_PREFIX = 'ANTIGRAVITY_'

/** Every version's PreToolUse entry switch (including the original unversioned entry). */
const AGY_HOOK_SWITCH = /^CLAUDEUI_AGY_HOOK(?:_V\d+)?$/

export interface AgyDataDirs {
  /** The gemini dir, absolute (may be a symbolic link, as a dotfiles `~/.gemini` is). */
  geminiDir: string
  /** ClaudeUI chose the folder: every `agy acp` gets {@link geminiDirArgs}. */
  passGeminiDir: boolean
  /** `<geminiDir>/antigravity-cli`. */
  appDir: string
  /** `<appDir>/brain`: one folder per conversation. */
  brainDir: string
  /** `<appDir>/conversations`: `<id>.db` per conversation. */
  conversationsDir: string
  /** `['--gemini-dir', geminiDir]` when {@link passGeminiDir}, else none. */
  geminiDirArgs: readonly string[]
}

/**
 * The snapshot for `chosen` (default: `CLAUDEUI_AGY_GEMINI_DIR`). Throws `AgyGateError` for a
 * relative choice.
 */
export function agyDataDirs(
  chosen: string | undefined = process.env[AGY_GEMINI_DIR_ENV]
): AgyDataDirs {
  const { geminiDir, passGeminiDir } = resolveAgyGeminiDir(chosen)
  const appDir = path.join(geminiDir, AGY_APP_DIR_NAME)
  return {
    geminiDir,
    passGeminiDir,
    appDir,
    brainDir: path.join(appDir, 'brain'),
    conversationsDir: path.join(appDir, 'conversations'),
    geminiDirArgs: passGeminiDir ? ['--gemini-dir', geminiDir] : []
  }
}

/** The same agy data folder (a process spawned for `a` serves `b`). */
export function sameAgyDataDirs(a: AgyDataDirs, b: AgyDataDirs): boolean {
  return a.geminiDir === b.geminiDir && a.passGeminiDir === b.passGeminiDir
}

/**
 * `env` for an `AcpConnection.spawn` of agy: every `ANTIGRAVITY_*` variable of `base` is set to
 * `undefined`, which the spawn removes (`acpSpawnSpec`). Laid last, so nothing re-adds one.
 */
export function agySpawnEnv(
  env: Readonly<Record<string, string>>,
  base: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const unset: NodeJS.ProcessEnv = {}
  for (const key of Object.keys(base)) {
    if (key.startsWith(AGY_ENV_PREFIX) || (AGY_HOOK_SWITCH.test(key) && !(key in env))) {
      unset[key] = undefined
    }
  }
  return { ...env, ...unset }
}

/**
 * A complete environment without agy's own variables, for a spawn that composes the whole
 * environment itself (`agy conversations clean`).
 */
export function withoutAgyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(AGY_ENV_PREFIX)) out[key] = value
  }
  return out
}
