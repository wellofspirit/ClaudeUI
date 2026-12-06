/**
 * The Antigravity CLI (`agy`) the app spawns: thin delegates to the harness
 * resolver (`../harness/resolve.ts`, ADR-082), which decides for every harness
 * (`CLAUDEUI_ANTIGRAVITY_CLI`, then the harnesses.json selection: ClaudeUI's
 * store or a System install; Antigravity is not bundled, ADR-082 §8).
 *
 * ClaudeUI's copy is the release's single executable,
 * `~/.claude/ui/harnesses/antigravity/<version>/antigravity`, put there by the
 * installer (`../harness/install/`, or `bun run ensure-antigravity` in
 * development); its launch carries `AGY_CLI_DISABLE_AUTO_UPDATE=true`, so agy's
 * self-updater never replaces the verified copy. A System install (`agy` on
 * PATH or `~/.local/bin/agy`) runs as detection found it, under its own update
 * policy. On Windows nothing resolves (`../harness/host-support.ts`).
 *
 * Every spawn composes its argv from the launch with `withLaunch`
 * (`../harness/launch.ts`), so the launch's environment reaches the process.
 */
import type { HarnessLaunch } from '../../shared/harness-types'
import { harnessAvailable, resolveHarness } from '../harness/resolve'

export interface AgyLocation {
  /** How to spawn agy. */
  launch: HarnessLaunch
  /**
   * The version that runs: the store's version, the one detection read for a
   * System install, or null (an environment override states none).
   */
  version: string | null
}

/** How to spawn agy and which version that is, or null when none was found. */
export function locateAgy(): AgyLocation | null {
  const resolved = resolveHarness('antigravity')
  return resolved.launch ? { launch: resolved.launch, version: resolved.version } : null
}

/** Cheap "is agy installed?" check. Never spawns a process. */
export function agyBinaryAvailable(): boolean {
  return harnessAvailable('antigravity')
}
