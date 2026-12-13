/**
 * Claude Code's boot install (ADR-127): Claude Code is no longer bundled, so
 * at core boot (both hosts) ClaudeUI fetches the copy the selection asks for
 * when it is missing: a fresh profile gets the Tested version, and an app
 * update that moved the Tested pin gets the new pin while the resolver's
 * bridge (`resolve.ts`) runs the newest installed one meanwhile.
 *
 * Once per boot, in the background, without waiting for detection. Only for a
 * managed selection with no `CLAUDEUI_CLAUDE_CLI` override, on a host
 * ClaudeUI can install Claude Code on. It overrides the update mode's "Ask
 * me" for that one version: without it nothing runs Claude. A failure is the
 * installer's `failed` progress, which the installer keeps (`failedInstalls`)
 * until an install retries it: it can fail before any window listens, and the
 * Installed row still shows why, with its Retry. A no-op under
 * `CLAUDEUI_DISABLE_HARNESS_DETECTION=1` (test runs), as the updater is.
 *
 * It never fetches the same thing again and again: a copy counts only when it
 * is a valid install (its executable is there: an antivirus that quarantined
 * it is repaired), a version the user skipped in the update UI is left alone
 * while another one runs, and a version that cannot run on this computer is
 * recorded (`<store>/claude/.boot-cannot-run`) and not downloaded at every
 * boot after; an install from the Installed page still tries it.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { HarnessInstallResult, HarnessSelection } from '../../../shared/harness-types'
import { logger } from '../../services/logger'
import { DISABLE_DETECTION_ENV } from '../detect/scheduler'
import { harnessInstallable } from '../installable'
import { harnessManifest } from '../manifests'
import { harnessEnvVar } from '../resolve'
import { harnessSelection, harnessSkippedUpdates } from '../selection-store'
import { harnessStoreRoot, installedVersions } from '../store'
import { withinRange } from '../version-gate'
import { installHarness } from './installer'
import { isValidInstall } from './store-writer'

export interface ClaudeBootInstallDeps {
  env?: NodeJS.ProcessEnv
  selection?: () => HarnessSelection
  installable?: () => boolean
  /** Valid installed versions, newest first. */
  installed?: () => string[]
  install?: (version: string) => Promise<HarnessInstallResult>
  /** The version the user skipped in the update UI, if any. */
  skipped?: () => string | undefined
  /** The version an earlier boot found cannot run here, if any. */
  cannotRun?: () => string | null
  recordCannotRun?: (version: string) => void
}

function cannotRunFile(): string {
  return path.join(harnessStoreRoot(), 'claude', '.boot-cannot-run')
}

function readCannotRun(): string | null {
  try {
    return fs.readFileSync(cannotRunFile(), 'utf8').trim() || null
  } catch {
    return null
  }
}

function writeCannotRun(version: string): void {
  try {
    fs.mkdirSync(path.dirname(cannotRunFile()), { recursive: true })
    fs.writeFileSync(cannotRunFile(), `${version}\n`)
  } catch (err) {
    logger.warn('harness', `could not record ${version} as not runnable: ${(err as Error).message}`)
  }
}

/** The installer's answer for an official binary that exits during start-up (`ClaudeCannotRunError`). */
const CANNOT_RUN = /cannot run on this computer/

/**
 * What the boot install would fetch: `tested`, `latest` or an exact version,
 * or null when nothing is missing or it is not ClaudeUI's to install. Pure but
 * for the deps.
 */
export function claudeBootInstallTarget(deps: ClaudeBootInstallDeps = {}): string | null {
  const env = deps.env ?? process.env
  if (env[harnessEnvVar('claude')]) return null
  const selection = (deps.selection ?? (() => harnessSelection('claude')))()
  if (selection.source !== 'managed') return null
  if (!(deps.installable ?? (() => harnessInstallable('claude')))()) return null
  const installed = (
    deps.installed ?? (() => installedVersions('claude').filter((v) => isValidInstall('claude', v)))
  )()
  const manifest = harnessManifest('claude')
  const choice = selection.version ?? 'tested'
  const runsMeanwhile = installed.some((v) => withinRange(manifest, v))
  if (choice === 'latest') return runsMeanwhile ? null : 'latest'
  const version = choice === 'tested' ? manifest.tested : choice
  if (installed.includes(version)) return null
  if ((deps.cannotRun ?? readCannotRun)() === version) return null
  // Skipped in the update UI: left alone while the bridge runs another version.
  if (runsMeanwhile && (deps.skipped ?? (() => harnessSkippedUpdates().claude))() === version) {
    return null
  }
  return version
}

let started = false

/**
 * Start the boot install when something is missing. Returns the install (for
 * tests), or null when there was nothing to do. Never rejects.
 */
export function startClaudeBootInstall(
  deps: ClaudeBootInstallDeps = {}
): Promise<HarnessInstallResult> | null {
  const env = deps.env ?? process.env
  if (env[DISABLE_DETECTION_ENV] === '1') {
    logger.info('harness', `Claude Code boot install disabled (${DISABLE_DETECTION_ENV})`)
    return null
  }
  if (started) return null
  started = true
  const target = claudeBootInstallTarget(deps)
  if (target === null) return null
  logger.info('harness', `Claude Code ${target} is not installed: installing it at boot`)
  const install = deps.install ?? ((version: string) => installHarness('claude', version))
  return install(target).then(
    (result) => {
      if (result.status === 'failed') {
        logger.warn('harness', `Claude Code boot install failed: ${result.reason}`)
        if (CANNOT_RUN.test(result.reason)) (deps.recordCannotRun ?? writeCannotRun)(target)
      }
      return result
    },
    (err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err)
      logger.warn('harness', `Claude Code boot install failed: ${reason}`)
      return { status: 'failed', id: 'claude', version: target, reason }
    }
  )
}

/** Tests only: allow another boot install in this process. */
export function resetClaudeBootInstallForTests(): void {
  started = false
}
