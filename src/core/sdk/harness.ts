/**
 * What the Claude Code binary we spawn is: its version and which of ClaudeUI's
 * patches it carries (ADR-079, ADR-127).
 *
 * Chat works on any Claude Code binary. A surface that exists only because of a
 * patch (cloud voice through `dictate`) must fall back or go dark when the
 * binary lacks it, rather than offer a control that fails. This module is the
 * one place that answers "does the harness have patch X".
 *
 * Source: `version.json` beside the binary, written by the installer
 * (`harness/install/sources.ts`, `claude-patch.ts`): `version`, `patches`
 * (`['dictate']` when cloud voice works), `patchSkipped` (why it does not) and
 * `patchRetryable` (whether installing the same version again could apply it).
 * A System install ships no version.json, so it reads as version `'unknown'`
 * with no patches, which is what it is to us.
 *
 * Electron-free, like everything in core.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { GATE_MATCHER_REVISION } from '../harness/install/claude-dictate-gate'
import { onHarnessChanged, resolveHarness } from '../harness/resolve'
import { locateBunClaude } from './locate'

export interface HarnessInfo {
  /** Upstream Claude Code version, or `'unknown'`. */
  readonly version: string
  /** Names of the patches the binary carries (`dictate`). */
  readonly patches: ReadonlySet<string>
  /** User-readable: why the installer skipped the patch on this copy. */
  readonly patchSkipped?: string
  /**
   * With `patchSkipped`: installing the same version again could apply the
   * patch. True when version.json says so (`patchRetryable: true`), or when an
   * older matcher than this build's decided the skip (`patchRevision` below
   * `GATE_MATCHER_REVISION`). A version.json written before either field
   * existed reads as not retryable: the common skips repeat (a JavaScript
   * build, a pattern that moved), and a needless Reinstall downloads the whole
   * binary again to the same state.
   */
  readonly patchRetryable?: boolean
}

const UNKNOWN: HarnessInfo = Object.freeze({
  version: 'unknown',
  patches: new Set<string>()
})

/** Parsed version.json per path, re-read when the file's mtime moves. */
const cache = new Map<string, { mtimeMs: number; info: HarnessInfo }>()

function parse(text: string): HarnessInfo {
  let meta: unknown
  try {
    meta = JSON.parse(text)
  } catch {
    return UNKNOWN
  }
  if (meta === null || typeof meta !== 'object') return UNKNOWN
  const { version, patches, patchSkipped, patchRetryable, patchRevision } = meta as {
    version?: unknown
    patches?: unknown
    patchSkipped?: unknown
    patchRetryable?: unknown
    patchRevision?: unknown
  }
  const skipped = typeof patchSkipped === 'string' && patchSkipped !== ''
  const retryable =
    patchRetryable === true ||
    (typeof patchRevision === 'number' && patchRevision < GATE_MATCHER_REVISION)
  return {
    version: typeof version === 'string' && version !== '' ? version : 'unknown',
    patches: new Set(
      Array.isArray(patches) ? patches.filter((p): p is string => typeof p === 'string') : []
    ),
    ...(skipped ? { patchSkipped } : {}),
    ...(skipped && retryable ? { patchRetryable: true } : {})
  }
}

/**
 * Read the `version.json` that sits beside `binaryPath`. A missing or
 * unreadable file, malformed JSON, or a missing field reads as version
 * `'unknown'` and no patches: when in doubt, the harness is unpatched.
 */
export function readHarnessInfo(binaryPath: string): HarnessInfo {
  const versionPath = path.join(path.dirname(binaryPath), 'version.json')
  let mtimeMs: number
  try {
    mtimeMs = fs.statSync(versionPath).mtimeMs
  } catch {
    cache.delete(versionPath)
    return UNKNOWN
  }
  const hit = cache.get(versionPath)
  if (hit && hit.mtimeMs === mtimeMs) return hit.info

  let info: HarnessInfo
  try {
    info = parse(fs.readFileSync(versionPath, 'utf-8'))
  } catch {
    info = UNKNOWN
  }
  cache.set(versionPath, { mtimeMs, info })
  return info
}

/**
 * The spawned binary's info, read once per resolved path. `harnessHasPatch` sits
 * on `ClaudeSession.capabilities`, which runs on every status emit, so it must
 * not stat version.json each time; a harness change (`invalidateHarness`) or a
 * different resolved path re-reads it. A version.json rewritten in place under a
 * running app is not noticed until then, the same staleness the resolver accepts.
 */
let spawned: { path: string; info: HarnessInfo } | null = null
onHarnessChanged((id) => {
  if (id === 'claude') spawned = null
})

function spawnedInfo(): HarnessInfo {
  const binary = locateBunClaude()
  if (spawned?.path !== binary) spawned = { path: binary, info: readHarnessInfo(binary) }
  return spawned.info
}

/** Does the binary the app spawns (`locateBunClaude()`) carry patch `name`? */
export function harnessHasPatch(name: string): boolean {
  return spawnedInfo().patches.has(name)
}

/** The spawned binary's patch state, for the Installed page (`harness:state`). */
export function harnessPatchState(): {
  patches: string[]
  patchSkipped?: string
  patchRetryable?: boolean
} {
  const info = spawnedInfo()
  return {
    patches: [...info.patches],
    ...(info.patchSkipped ? { patchSkipped: info.patchSkipped } : {}),
    ...(info.patchRetryable ? { patchRetryable: true } : {})
  }
}

/**
 * The spawned binary's Claude Code version, or `'unknown'`. The resolution's
 * version wins when it has one (a System install carries what its `--version`
 * printed at detection, ADR-082 §3); otherwise the `version.json` beside the
 * binary. Never spawns anything: this sits on hot paths.
 */
export function getCliVersion(): string {
  return resolveHarness('claude').version ?? spawnedInfo().version
}
