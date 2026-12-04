/**
 * Which executable runs for each harness (ADR-082). The one place that answers
 * it; `sdk/locate`, `pi/pi-locate`, `antigravity/agy-locate` and
 * `OpencodeServerManager` delegate here.
 *
 * A harness ClaudeUI does not run on this host at all (Antigravity on
 * Windows, `host-support.ts`) resolves to nothing with that reason, whatever
 * the override or the selection says. Otherwise, in order, per harness:
 *
 *   1. `CLAUDEUI_<ID>_CLI` (CLAUDE, OPENCODE, PI, ANTIGRAVITY): a development
 *      override. Resolved against the cwd, it must name a regular file; any
 *      other value warns once and falls through.
 *   2. The selection in `~/.claude/ui/harnesses.json` (`selection-store.ts`):
 *      - `managed` (opencode, pi, Antigravity): the selected version (`tested`
 *        = the manifest's, `latest` = the newest installed, or an exact one)
 *        from the store (`store.ts`).
 *      - `system`: the best install in the detection cache
 *        (`./system-source.ts`), used only while its files are unchanged and
 *        its cached launch matches them; a stale or missing cache asks the
 *        background scheduler (`./detect/scheduler.ts`) for a re-detection.
 *        Detection itself never runs here.
 *      - `bundled` (Claude Code): the vendored copy.
 *   3. Claude Code only: the vendored copy, whatever the selection, with the
 *      reason the selection could not be honoured:
 *        dev / claudeui-server   <appPath>/vendor/claude-cli/
 *        packaged                <Resources>/claude-cli/            (extraResources)
 *                                <app.asar.unpacked>/vendor/claude-cli/  (fallback)
 *
 * opencode, pi and Antigravity are not bundled (ADR-082 §8): a selection
 * that cannot be honoured (the version is not in the store, no usable System
 * install) resolves to `path: null` with the reason. A vendored or packaged copy is
 * never looked for, even when an old checkout still has one on disk.
 *
 * Nothing is ever looked up on PATH here. A harness found nowhere resolves to
 * `path: null` with a reason; this module never throws.
 *
 * Each resolution carries its `launch` (`./launch.ts`): how to spawn it. A
 * native executable is `{ command: path, args: [] }`; a System pi from npm or
 * pi.dev is `<node> <cli.js>`, and its `path` is that script. ClaudeUI's own
 * copy may carry environment of its own (`MANAGED_LAUNCH_ENV`).
 *
 * Caching: one resolution per harness, reused until `invalidateHarness` (an
 * install, a selection change or a finished detection) or until that harness's env override changes
 * (a string compare, no filesystem work). Callers on hot paths, such as
 * `ClaudeSession.capabilities`, therefore do no filesystem work after the
 * first call. The accepted staleness: a binary deleted or replaced behind a
 * cached resolution is not noticed until the next invalidation; the spawn then
 * fails with the missing-file error, which names the path.
 *
 * Electron-free, like everything in core; `getAppPath()` is the host seam.
 */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  HarnessId,
  HarnessLaunch,
  HarnessSelection,
  ResolvedHarness
} from '../../shared/harness-types'
import { HARNESS_IDS, isHarnessId } from '../../shared/harness-types'
import { getAppPath, hostIsPackaged } from '../host'
import { logger } from '../services/logger'
import { loadDetectionCache } from './detect/detection-cache'
import { currentElectron } from './detect/node-choice'
import { nativeLaunch } from './launch'
import { harnessManifest } from './manifests'
import { harnessHostRefusal } from './host-support'
import { harnessSelection } from './selection-store'
import { installDir, installedVersions, markVersionUsed, readInstallRecord } from './store'
import { resolveSystemInstall } from './system-source'
import { withinRange } from './version-gate'

const LABELS: Record<HarnessId, string> = {
  claude: 'Claude Code',
  opencode: 'opencode',
  pi: 'pi',
  antigravity: 'Antigravity'
}

/**
 * The executable in a payload directory (ClaudeUI's store, or the vendored
 * Claude Code). Antigravity's release archive names it `antigravity`; a System
 * install runs as `agy` (`detect/candidates.ts`).
 */
const EXECUTABLES: Record<HarnessId, string> = {
  claude: 'bun-claude',
  opencode: 'opencode',
  pi: 'pi',
  antigravity: 'antigravity'
}

/**
 * Environment ClaudeUI's own copy of a harness always runs with, at every
 * spawn site (`withLaunch`). Antigravity: its self-updater off
 * (`AGY_CLI_DISABLE_AUTO_UPDATE`, any non-empty value), so the verified,
 * pinned copy in the store is never replaced behind ClaudeUI's back; updates
 * go through the installer (ADR-082 §6). A System install is the user's and
 * keeps its own update policy.
 */
const MANAGED_LAUNCH_ENV: Partial<Record<HarnessId, Readonly<Record<string, string>>>> = {
  antigravity: { AGY_CLI_DISABLE_AUTO_UPDATE: '1' }
}

function exe(base: string): string {
  return process.platform === 'win32' ? `${base}.exe` : base
}

/** The env var that overrides harness `id`, e.g. `CLAUDEUI_OPENCODE_CLI`. */
export function harnessEnvVar(id: HarnessId): string {
  return `CLAUDEUI_${id.toUpperCase()}_CLI`
}

// ── Filesystem probes ─────────────────────────────────────────────────────────

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * The executable inside a payload directory (a managed version directory, or
 * for Claude Code the vendored `claude-cli`), or null. pi's release archive
 * may be flat (`<dir>/pi`) or nested (`<dir>/pi/pi`).
 */
export function payloadExecutable(id: HarnessId, root: string): string | null {
  const name = exe(EXECUTABLES[id])
  const candidates = [path.join(root, name)]
  // pi's release archive may nest its payload in a `pi/` directory.
  if (id === 'pi') candidates.push(path.join(root, 'pi', name))
  return candidates.find(isFile) ?? null
}

/** Why `p` is not a usable file, for a log line: the stat error code, or what it is instead. */
function statProblem(p: string): string {
  try {
    return fs.statSync(p).isFile() ? 'is a file' : 'not a file'
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? String(err)
  }
}

function readVersionField(file: string): string | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'))
    const version = (parsed as { version?: unknown } | null)?.version
    return typeof version === 'string' && version !== '' ? version : null
  } catch {
    return null
  }
}

// ── Bundled (Claude Code only) ───────────────────────────────────────────────

/**
 * The `app.asar` path when `appPath` is inside a packaged app, else null. Matches
 * `app.asar` as a whole path segment, whether it is the last one (Electron's
 * `getAppPath()`) or an inner one, and never a directory merely named like it.
 */
function asarPath(appPath: string): string | null {
  const m = /[\\/]app\.asar(?=[\\/]|$)/.exec(appPath)
  return m ? appPath.slice(0, m.index + m[0].length) : null
}

/**
 * The vendored Claude Code payload directories, in probe order. No filesystem
 * access. Only Claude Code is bundled (ADR-082 §8).
 */
function bundledClaudeRoots(): string[] {
  const dirName = 'claude-cli'
  const appPath = getAppPath()
  const asar = asarPath(appPath)
  if (!asar) return [path.join(appPath, 'vendor', dirName)]
  return [path.join(path.dirname(asar), dirName), path.join(`${asar}.unpacked`, 'vendor', dirName)]
}

/**
 * The version of the bundled Claude Code (its `version.json`), whatever the
 * selection, or null when there is no bundled copy or it states none. For the
 * Installed page's "Bundled" label; a few filesystem reads, never cached.
 */
export function bundledClaudeVersion(): string | null {
  for (const root of bundledClaudeRoots()) {
    if (payloadExecutable('claude', root)) return readVersionField(path.join(root, 'version.json'))
  }
  return null
}

/**
 * Where the bundled `bun-claude` would be, whether or not it exists: the
 * primary vendored candidate. For callers that must name a path even when
 * nothing was found, so the spawn error names it.
 */
export function bundledClaudePath(): string {
  return path.join(bundledClaudeRoots()[0], exe(EXECUTABLES.claude))
}

// ── Resolution ────────────────────────────────────────────────────────────────

interface CacheEntry {
  /** The env override's raw value at resolution time. */
  env: string | undefined
  /**
   * `getAppPath()` at resolution time: the bundled Claude Code lives under it.
   * A resolution made before the host wires its paths (a module-level caller
   * runs before `src/main/index.ts` reaches `setHostPaths`) looked under
   * `process.cwd()` instead, and must not outlive the wiring.
   */
  appPath: string
  resolved: ResolvedHarness
}

const cache = new Map<HarnessId, CacheEntry>()
const listeners = new Set<(id: HarnessId) => void>()
/** Override values already warned about, so each warns once per process. */
const warnedOverrides = new Set<string>()

function freezeLaunch(launch: HarnessLaunch): HarnessLaunch {
  return Object.freeze({
    ...launch,
    args: Object.freeze([...launch.args]),
    ...(launch.env ? { env: Object.freeze({ ...launch.env }) } : {}),
    ...(launch.pathPrepend ? { pathPrepend: Object.freeze([...launch.pathPrepend]) } : {})
  })
}

// ── Background re-detection hook ──────────────────────────────────────────────

let detectionRequester: ((id: HarnessId) => void) | null = null

/**
 * Who to ask for a background re-detection when a System selection finds the
 * cache missing or stale. The scheduler (`./detect/scheduler.ts`) registers
 * itself when the app starts it; unset (unit tests, scripts), nothing is asked.
 * A hook rather than an import: the scheduler imports this module.
 */
export function setDetectionRequester(fn: ((id: HarnessId) => void) | null): void {
  detectionRequester = fn
}

function requestRedetection(id: HarnessId): void {
  try {
    detectionRequester?.(id)
  } catch (err) {
    logger.warn('harness', `re-detection request failed for ${id}`, err)
  }
}

function envOverride(id: HarnessId, raw: string | undefined): string | null {
  if (!raw) return null
  const bin = path.resolve(raw)
  if (isFile(bin)) return bin
  if (!warnedOverrides.has(bin)) {
    warnedOverrides.add(bin)
    // The app log, so a mistyped override is visible where users look.
    logger.warn(
      'harness',
      `${harnessEnvVar(id)}=${raw} is not a file; using ClaudeUI's ${LABELS[id]} instead`
    )
  }
  return null
}

function realDir(bin: string): string {
  try {
    // A symlinked binary (a system install's shim) keeps its companions beside
    // the target, not beside the link.
    return path.dirname(fs.realpathSync(bin))
  } catch {
    return path.dirname(bin)
  }
}

function managedVersion(
  id: HarnessId,
  choice: string | undefined
): { version: string } | { reason: string } {
  const label = LABELS[id]
  if (choice === 'latest') {
    // The newest installed version THIS build can run: the store is shared by
    // every ClaudeUI build, so it can hold a version past this one's ceiling
    // (another build's next major) that this adapter cannot drive.
    const manifest = harnessManifest(id)
    const newest = installedVersions(id).find((v) => withinRange(manifest, v))
    return newest
      ? { version: newest }
      : {
          reason: `No version of ${label} from ${manifest.floor} up to, not including, ${manifest.ceiling} is installed`
        }
  }
  const version = !choice || choice === 'tested' ? harnessManifest(id).tested : choice
  return readInstallRecord(id, version)
    ? { version }
    : { reason: `${label} ${version} is not installed` }
}

type Resolution = { resolved: ResolvedHarness } | { reason: string }

/** The selected version from ClaudeUI's store, or why it cannot run. */
function resolveManaged(id: HarnessId, choice: string | undefined): Resolution {
  const picked = managedVersion(id, choice)
  if (!('version' in picked)) return picked
  const bin = payloadExecutable(id, installDir(id, picked.version))
  if (!bin)
    return { reason: `${LABELS[id]} ${picked.version} in ClaudeUI's store has no executable` }
  // Retention (`install/gc.ts`): once per resolution, never per spawn.
  markVersionUsed(id, picked.version)
  const env = MANAGED_LAUNCH_ENV[id]
  return {
    resolved: {
      id,
      path: bin,
      launch: { ...nativeLaunch(bin), ...(env ? { env } : {}) },
      dir: path.dirname(bin),
      source: 'managed',
      version: picked.version
    }
  }
}

/** The best System install from the detection cache, or why it cannot run. */
function resolveSystem(id: HarnessId): Resolution {
  const system = resolveSystemInstall(id, loadDetectionCache()[id], {
    electron: currentElectron()
  })
  if (system.kind === 'ok') {
    return {
      resolved: {
        id,
        path: system.path,
        launch: system.launch,
        dir: path.dirname(system.path),
        source: 'system',
        version: system.version,
        displayPath: system.install.displayPath
      }
    }
  }
  if (system.redetect) requestRedetection(id)
  return { reason: system.reason }
}

/** Claude Code: the selection, else the bundled copy with the reason. */
function resolveClaude(selection: HarnessSelection): ResolvedHarness {
  let reason: string | undefined
  if (selection.source === 'managed') {
    reason = 'Claude Code has no ClaudeUI-managed copy'
  } else if (selection.source === 'system') {
    const system = resolveSystem('claude')
    if ('resolved' in system) return system.resolved
    reason = system.reason
  }
  for (const root of bundledClaudeRoots()) {
    const bin = payloadExecutable('claude', root)
    if (bin) {
      return {
        id: 'claude',
        path: bin,
        launch: nativeLaunch(bin),
        dir: path.dirname(bin),
        source: 'bundled',
        version: readVersionField(path.join(root, 'version.json')),
        ...(reason ? { reason } : {})
      }
    }
  }
  const missing = 'Claude Code was not found in this ClaudeUI build'
  // `isFile` reads any stat failure as "absent", and this answer is cached until
  // the next invalidation, so say what each probe actually hit: a transient
  // sharing violation (EBUSY/EPERM) reads very differently from ENOENT.
  logger.warn(
    'harness',
    `bundled Claude Code not found: ${bundledClaudeRoots()
      .map((root) => {
        const bin = path.join(root, exe(EXECUTABLES.claude))
        return `${bin} (${statProblem(bin)})`
      })
      .join('; ')}`
  )
  return {
    id: 'claude',
    path: null,
    launch: null,
    dir: null,
    source: 'bundled',
    version: null,
    reason: reason ? `${reason}, and ${missing}` : missing
  }
}

function resolveUncached(id: HarnessId, rawEnv: string | undefined): ResolvedHarness {
  const refusal = harnessHostRefusal(id)
  if (refusal !== null) {
    const source = harnessSelection(id).source === 'system' ? 'system' : 'managed'
    return { id, path: null, launch: null, dir: null, source, version: null, reason: refusal }
  }
  const override = envOverride(id, rawEnv)
  if (override) {
    const dir = realDir(override)
    return {
      id,
      path: override,
      launch: nativeLaunch(override),
      dir,
      source: 'env',
      version: readVersionField(path.join(dir, 'version.json'))
    }
  }

  const selection = harnessSelection(id)
  if (id === 'claude') return resolveClaude(selection)

  // opencode, pi and Antigravity are not bundled (ADR-082 §8): the
  // selection or nothing. A `bundled` selection (never offered for them)
  // reads as the default, Tested.
  const source = selection.source === 'system' ? 'system' : 'managed'
  const result =
    source === 'system'
      ? resolveSystem(id)
      : resolveManaged(id, selection.source === 'managed' ? selection.version : undefined)
  if ('resolved' in result) return result.resolved
  return { id, path: null, launch: null, dir: null, source, version: null, reason: result.reason }
}

function entry(id: HarnessId): CacheEntry {
  const env = process.env[harnessEnvVar(id)] || undefined
  const appPath = getAppPath()
  const hit = cache.get(id)
  if (hit && hit.env === env && hit.appPath === appPath) return hit
  const raw = resolveUncached(id, env)
  const resolved = Object.freeze({ ...raw, launch: raw.launch && freezeLaunch(raw.launch) })
  const next: CacheEntry = { env, appPath, resolved }
  cache.set(id, next)
  return next
}

/** The executable ClaudeUI runs for `id`. Never throws. */
export function resolveHarness(id: HarnessId): ResolvedHarness {
  return entry(id).resolved
}

/**
 * How to spawn `id`, or null when it was not found. Every harness spawn site
 * composes its argv from this with `withLaunch` (`./launch.ts`).
 */
export function harnessLaunch(id: HarnessId): HarnessLaunch | null {
  return entry(id).resolved.launch
}

/** Can `id` run? */
export function harnessAvailable(id: HarnessId): boolean {
  return entry(id).resolved.path !== null
}

/**
 * Which binary `id` runs as, as one opaque token: two equal tokens mean the
 * same binary, so the same model catalog. Folds in where it resolved from, its
 * path and stated version, whether it can run, and the file's size and mtime —
 * a System install upgraded in place keeps its path and may state no version.
 *
 * The ONE definition of "the harness changed" for model catalogs: main drops
 * an engine's discovery caches when it moves (`catalog-invalidation.ts`), and
 * `harness:state` carries it (`resolved.revision`) so the renderer reloads
 * models on exactly the same changes. It leaves as a truncated hash: the path,
 * size and mtime it folds stay in main, like detection's fingerprints.
 */
export function harnessRevision(id: HarnessId): string {
  const resolved = resolveHarness(id)
  let stamp = ''
  if (resolved.path !== null) {
    try {
      const stat = fs.statSync(resolved.path)
      stamp = `${stat.size}:${stat.mtimeMs}`
    } catch {
      stamp = 'unreadable'
    }
  }
  const identity = [
    resolved.source,
    resolved.path ?? '',
    resolved.version ?? '',
    harnessAvailable(id) ? 'runs' : 'stopped',
    stamp
  ].join('\0')
  return createHash('sha256').update(identity).digest('hex').slice(0, 16)
}

/**
 * May ClaudeUI write into `id`'s own files — shared API keys, provider blocks,
 * the ChatGPT feed, default models, and removals of any of them? Only while it
 * runs (ADR-082 §8, "As built (S7d)"): a harness that is not installed is not
 * written into, and gets the current state when it arrives. ClaudeUI's own
 * records (the vault, the definitions, `engines/*.json`) are saved either way.
 */
export function harnessWritable(id: HarnessId): boolean {
  return harnessAvailable(id)
}

/** The development script that installs ClaudeUI's copy (Claude Code: vendors it). */
const ENSURE_SCRIPTS: Record<HarnessId, string> = {
  claude: 'ensure-cli',
  opencode: 'ensure-opencode',
  pi: 'ensure-pi',
  antigravity: 'ensure-antigravity'
}

/**
 * Why `id` cannot run, for an error the user reads: the resolver's reason (the
 * ClaudeUI version is not installed, no usable System install, or no bundled
 * Claude Code). A development tree adds the script that installs ClaudeUI's
 * copy (Claude Code: vendors it), unless the selection is System or the
 * harness does not run on this host at all; a packaged app never does.
 */
export function harnessUnavailableMessage(id: HarnessId): string {
  const e = entry(id)
  const label = LABELS[id]
  if (e.resolved.path === null) {
    const reason = e.resolved.reason ?? `${label} was not found`
    // The script installs ClaudeUI's own copy, which a System choice would not
    // run, and which a host that does not run the harness could not use.
    if (hostIsPackaged() || e.resolved.source === 'system' || harnessHostRefusal(id) !== null) {
      return reason
    }
    return `${reason} (development: run \`bun run ${ENSURE_SCRIPTS[id]}\` to ${
      id === 'claude' ? 'vendor' : 'install'
    } it)`
  }
  return `${label} is not available`
}

/**
 * `engine:is-installed` for an engine id off the wire (desktop IPC and remote):
 * an unknown id is simply not installed.
 */
export function engineInstalled(engineId: unknown): boolean {
  return isHarnessId(engineId) && harnessAvailable(engineId)
}

/**
 * Drop the cached resolution of `id` (every harness when omitted) and notify
 * listeners. Call after an install, an uninstall or a selection change.
 */
export function invalidateHarness(id?: HarnessId): void {
  const ids = id ? [id] : [...HARNESS_IDS]
  for (const each of ids) cache.delete(each)
  for (const each of ids) {
    for (const fn of listeners) {
      try {
        fn(each)
      } catch (err) {
        logger.warn('harness', `change listener failed for ${each}`, err)
      }
    }
  }
}

/** Subscribe to `invalidateHarness`. Returns the unsubscribe function. */
export function onHarnessChanged(fn: (id: HarnessId) => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
