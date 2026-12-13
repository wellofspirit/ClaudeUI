/**
 * Harness sources and resolution (ADR-082). A harness is the program ClaudeUI
 * runs for an engine: Claude Code, opencode, pi.
 *
 * Main owns the selection file (`~/.claude/ui/harnesses.json`,
 * `src/core/harness/selection-store.ts`) and the resolver
 * (`src/core/harness/resolve.ts`); these are the shapes both share with the
 * renderer.
 */

export const HARNESS_IDS = ['claude', 'opencode', 'pi', 'antigravity'] as const

export type HarnessId = (typeof HARNESS_IDS)[number]

export function isHarnessId(value: unknown): value is HarnessId {
  return typeof value === 'string' && (HARNESS_IDS as readonly string[]).includes(value)
}

/**
 * Where the user wants a harness to come from: ClaudeUI's copy or a System
 * install. Claude Code's old `bundled` (before ADR-127) reads as the default.
 */
export type HarnessSourceChoice = 'managed' | 'system'

export interface HarnessSelection {
  source: HarnessSourceChoice
  /**
   * For `managed`: `tested` (this release's manifest version, the default),
   * `latest` (the newest installed version) or one exact version.
   */
  version?: 'latest' | 'tested' | (string & {})
}

/**
 * Whether main installs harness updates itself (`auto`) or the sidebar's
 * update button asks first (`ask`, the default). ADR-082 §6.
 */
export type HarnessUpdateMode = 'auto' | 'ask'

/** `~/.claude/ui/harnesses.json`. Unknown keys are preserved on save. */
export interface HarnessesConfig {
  selections?: Partial<Record<HarnessId, HarnessSelection>>
  /** Install updates: Automatically (`auto`) or Ask me (`ask`, the default). */
  updates?: HarnessUpdateMode
  /**
   * The one-time upgrade sheet (ADR-082 §8) was answered, by Install or Not
   * now, or silently because nothing needed offering. Absent until then.
   */
  upgradePrompt?: 'answered'
  /**
   * One skipped update version per harness ("Skip <version>" in the Updates
   * panel): that version is not offered, a newer one is. Absent until a skip.
   */
  skippedUpdates?: Partial<Record<HarnessId, string>>
}

/** Where a resolved harness actually came from. */
export type HarnessResolvedSource = 'env' | 'managed' | 'system'

/**
 * How to start a harness: the process to spawn, the arguments that go before
 * the site's own, and environment entries laid over the site's environment.
 * A native executable is `{ command: path, args: [] }`; a Node-script install
 * (pi from npm, ADR-082 §2) is `{ command: node, args: [cli.js] }`, so node is
 * the harness process itself. Compose argv only with `withLaunch`
 * (`src/core/harness/launch.ts`).
 */
export interface HarnessLaunch {
  command: string
  args: readonly string[]
  /** Never `PATH`: `withLaunch` drops it. Directories go in `pathPrepend`. */
  env?: Readonly<Record<string, string>>
  /**
   * Directories put in front of the spawn site's own `PATH` (pi.dev's
   * `pi-node`). Prepended at spawn time, so a PATH captured at detection never
   * replaces the site's.
   */
  pathPrepend?: readonly string[]
}

export interface ResolvedHarness {
  id: HarnessId
  /** The executable (claude: bun-claude), or null when none was found. */
  path: string | null
  /** How to spawn it; null exactly when `path` is null. */
  launch: HarnessLaunch | null
  /** The executable's directory: the payload root (pi's assets live here). */
  dir: string | null
  source: HarnessResolvedSource
  /** The version when a `version.json` / `install.json` states it, else null. */
  version: string | null
  /**
   * What to show the user, and what they could run themselves, when it is not
   * `path`: a System install's PATH hit or shim (`pi.cmd`, `~/.local/bin/pi`)
   * rather than the `cli.js` node runs. Unset means `path`.
   */
  displayPath?: string
  /** Why `path` is null, or why a fallback was taken. User-readable. */
  reason?: string
}

/**
 * `install.json` in `~/.claude/ui/harnesses/<id>/<version>/`. The download
 * pipeline writes it last, so a directory without a valid one is not an install.
 */
export interface HarnessInstallRecord {
  id: HarnessId
  version: string
  platform: string
  arch: string
  installedAt: string
  /** `reviewed`: checked against a digest in this repo. `publisher`: only against the publisher's own hash. */
  verified: 'reviewed' | 'publisher'
}

/** `src/shared/harness-manifests/<id>.json`: what this ClaudeUI release tested. */
export interface HarnessManifest {
  id: HarnessId
  /** The version this release pins and tests ("Tested" in the UI). */
  tested: string
  /** The oldest version ClaudeUI accepts from a system install. */
  floor: string
  /**
   * The first version ClaudeUI refuses (exclusive upper bound): the next major,
   * whose config or protocol may be incompatible (opencode 2.x). Versions in
   * `[floor, ceiling)` other than `tested` are accepted as untested.
   */
  ceiling: string
  /** Download coordinates and reviewed digests, keyed `<platform>-<arch>`. */
  platforms: Record<string, Record<string, unknown>>
}

// ── System detection (ADR-082 §3) ─────────────────────────────────────────────

/** How a detected system install got onto the machine, read from where it lives. */
export type HarnessInstallKind =
  | 'npm'
  | 'pnpm'
  | 'bun'
  | 'native-installer'
  | 'homebrew'
  | 'scoop'
  | 'winget'
  | 'pi-managed'
  | 'path'

/**
 * A detected install's label. The first four are `classifyVersion`'s
 * (`src/core/harness/version-gate.ts`); `unsupported` means ClaudeUI cannot
 * run it at all (a script launcher, a version-manager shim, pi without a
 * suitable Node); `failed` means its
 * `--version` probe errored, timed out or printed something unrecognisable.
 */
export type DetectedVerdict =
  'tested' | 'untested' | 'too-old' | 'incompatible' | 'unsupported' | 'failed'

/**
 * The node that runs a Node-script install (pi): a node found on disk, or
 * Electron itself with `ELECTRON_RUN_AS_NODE=1` (`kind: 'electron'`).
 */
export type DetectedNode = { path: string; version: string } | { kind: 'electron'; version: string }

export interface DetectedInstall {
  id: HarnessId
  /** What the user would recognise: the PATH hit or shim, else the install's own path. */
  displayPath: string
  /** The file that runs: the native executable, or for pi the `cli.js` node runs. */
  realPath: string
  /** How to spawn it; null when it is `unsupported` (or could not be resolved to a launch). */
  launch: HarnessLaunch | null
  installKind: HarnessInstallKind
  /** What `--version` printed, parsed; null when the probe did not run or failed. */
  version: string | null
  verdict: DetectedVerdict
  /** Why it is not tested/untested, or a note on it. User-readable. */
  reason?: string
  /** `realPath`'s size and mtime at detection, so a cached result can be checked with one stat. */
  fingerprint: { path: string; size: number; mtimeMs: number }
  /** pi only: the node that runs `cli.js`. */
  node?: DetectedNode
  /**
   * pi with a node on disk: that node's fingerprint at detection. The resolver
   * trusts the install only while both fingerprints hold.
   */
  nodeFingerprint?: { path: string; size: number; mtimeMs: number }
}

export interface HarnessDetection {
  id: HarnessId
  /** ISO timestamp. */
  detectedAt: string
  installs: DetectedInstall[]
}

// ── Managed installs (ADR-082 §4) ─────────────────────────────────────────────

/** Where an install is: `resolving` covers waiting for a free slot and reading upstream metadata. */
export type HarnessInstallPhase =
  | 'resolving'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'patching'
  | 'checking'
  | 'done'
  | 'failed'

/** One install's state, as `onInstallProgress` reports it (at most four updates a second). */
export interface HarnessInstallProgress {
  id: HarnessId
  /** The exact version being installed (`latest` / `tested` already resolved). */
  version: string
  phase: HarnessInstallPhase
  /** Bytes downloaded so far across the install's files. */
  receivedBytes?: number
  /** The download's expected size, when the server states it. */
  totalBytes?: number
  /** `failed` only: why. User-readable. */
  reason?: string
  /**
   * `failed` only, absent for a cancellation: when it failed (ISO). Names this
   * failure, so a client can put it away without the next `harness:state`
   * bringing it back, while a retry that fails again shows again.
   */
  failedAt?: string
  /**
   * `done` only: something the user should know about the finished install
   * (Claude Code: why its voice patch was skipped, ADR-127). User-readable.
   */
  notice?: string
}

/**
 * An install's outcome. Discriminated by `status`, never `ok`: the preload and
 * web transports treat any object with an `ok` key as their own envelope.
 */
export type HarnessInstallResult =
  | {
      status: 'installed'
      id: HarnessId
      version: string
      verified: HarnessInstallRecord['verified']
      /** As {@link HarnessInstallProgress.notice}. */
      notice?: string
    }
  | {
      status: 'failed'
      id: HarnessId
      version: string
      reason: string
      /** As {@link HarnessInstallProgress.failedAt}: an install that ran and failed. */
      failedAt?: string
    }

// ── The Installed page's API (ADR-082 arc 2, S4: `src/core/ipc/harness-commands.ts`) ──
//
// Every result below is discriminated by `status` or `kind`, never `ok`: the
// preload and web transports treat any object with an `ok` key as their own
// envelope and would hand the caller `.data` (undefined) instead.

/** Where a detection is: the background scheduler's own status. */
export interface HarnessDetectionStatus {
  running: boolean
  /** ISO time the last run finished. */
  lastRunAt?: string
}

/** The node a detected Node-script install (pi) would run on, for display. */
export type HarnessNodeSummary =
  { kind: 'node'; path: string; version: string } | { kind: 'electron'; version: string }

/**
 * One detected System install, for display only: never its launch, its
 * environment or its fingerprint. `verdict` is re-labelled against this
 * build's manifest, so it can differ from what detection wrote.
 */
export interface HarnessSystemInstallView {
  displayPath: string
  version: string | null
  verdict: DetectedVerdict
  reason?: string
  installKind: HarnessInstallKind
  node?: HarnessNodeSummary
}

/** What a System selection of the harness would run right now. */
export type HarnessSystemChoice =
  { kind: 'ok'; displayPath: string; version: string } | { kind: 'fallback'; reason: string }

export interface HarnessSystemView {
  /** When the cached detection ran (ISO), or null when it never has. */
  detectedAt: string | null
  installs: HarnessSystemInstallView[]
  choice: HarnessSystemChoice
}

/** One version in ClaudeUI's managed store. */
export interface HarnessManagedVersionView {
  version: string
  verified: HarnessInstallRecord['verified']
  installedAt: string
  /** ISO time the resolver last picked it; absent when it never has. */
  lastUsed?: string
}

/** The resolver's current answer, without its launch. */
export interface HarnessResolvedView {
  source: HarnessResolvedSource
  version: string | null
  path: string | null
  /** A System install's PATH hit or shim, when it is not `path`. */
  displayPath?: string
  /** Why `path` is null, or why a fallback was taken. */
  reason?: string
  /** `harnessAvailable`: can a session start on it. */
  available: boolean
  /**
   * `harnessRevision`: changes exactly when the binary does — what main
   * drops a model catalog on, and what the renderer reloads models on. Absent
   * from a host older than it.
   */
  revision?: string
}

export interface HarnessStateEntry {
  id: HarnessId
  manifest: Pick<HarnessManifest, 'tested' | 'floor' | 'ceiling'>
  /** The saved selection, or the default. */
  selection: HarnessSelection
  resolved: HarnessResolvedView
  system: HarnessSystemView
  /** Installed versions, newest first. */
  managed: HarnessManagedVersionView[]
  /** ClaudeUI can install its own copy on this host: the manifest has a release for it. */
  installable: boolean
  /**
   * Claude Code only (ADR-127): the resolved copy's voice patch, from the
   * `version.json` beside it. `patches` lists `dictate` when cloud voice works;
   * `patchSkipped` says why it does not (a ClaudeUI copy whose patch was
   * skipped), and `patchRetryable` whether installing that version again could
   * apply it (the row's Reinstall). All absent for a System install, which has
   * no `version.json`.
   */
  patches?: string[]
  patchSkipped?: string
  patchRetryable?: boolean
}

// ── The one-time upgrade sheet (ADR-082 §8; `src/core/harness/upgrade-prompt.ts`) ──

/** A harness the sheet offers, with how many of this profile's sessions ran on it. */
export interface HarnessUpgradeCandidate {
  id: HarnessId
  sessions: number
}

/**
 * `harness:state`'s `upgradePrompt`. `pending` once the boot detection has
 * finished, while the prompt is unanswered and there is something to offer.
 */
export interface HarnessUpgradePromptView {
  pending: boolean
  candidates: HarnessUpgradeCandidate[]
}

// ── Updates (ADR-082 §6; `src/core/harness/install/updater.ts`) ──────────────

/**
 * A ClaudeUI-managed harness on Latest or Tested whose choice names a version
 * newer than the newest one in the store. `from` is that newest installed
 * version; `to` is what the choice names now.
 */
export interface HarnessUpdate {
  id: HarnessId
  from: string
  to: string
  choice: 'latest' | 'tested'
}

/** One update's outcome in the updater's current (or last) run. */
export interface HarnessUpdateResult {
  id: HarnessId
  from: string
  to: string
  status: 'installed' | 'failed'
  /** `failed` only: why. User-readable. */
  reason?: string
}

export interface HarnessUpdaterStatus {
  /** An update run (Update all, or an automatic one) is installing. */
  running: boolean
  /** ISO time upstream was last asked for new versions. */
  lastCheckedAt?: string
  /**
   * ISO time the current or last update run started: the run's identity, so a
   * client can tell a new run's results (and failures it dismissed) from an
   * old one's.
   */
  lastRunAt?: string
  /**
   * The current or last run's outcomes, in order. A failure whose version has
   * since been installed some other way is dropped.
   */
  results: HarnessUpdateResult[]
}

/** `harness:state`'s `updates`, computed from main's memory: no network. */
export interface HarnessUpdatesView {
  mode: HarnessUpdateMode
  /** What an update run would install now (a skipped version is not offered). */
  available: HarnessUpdate[]
  status: HarnessUpdaterStatus
  /** The version skipped per harness (`harness:skip-update`); absent from an older host. */
  skipped?: Partial<Record<HarnessId, string>>
}

/** `harness:state`. Filesystem reads only: no probes, no network. */
export interface HarnessStateSnapshot {
  harnesses: Record<HarnessId, HarnessStateEntry>
  detection: HarnessDetectionStatus
  /**
   * Every install in flight, with its latest progress, then the last failure
   * of each (harness, version) that no install has retried since (`failed`,
   * with `failedAt`).
   */
  installs: HarnessInstallProgress[]
  /** The update setting, what counts as an update now, and the updater's state. */
  updates: HarnessUpdatesView
  /** The one-time upgrade sheet: whether to show it, and what it offers. */
  upgradePrompt: HarnessUpgradePromptView
}

/** `harness:versions`: what upstream has released (cached for an hour). */
export type HarnessVersionsResult =
  | { status: 'ok'; id: HarnessId; latest: string | null; available: string[] }
  | { status: 'unsupported'; id: HarnessId; reason: string }

/** `harness:install-cancel`. */
export interface HarnessInstallCancelResult {
  status: 'cancelled' | 'not-running'
  id: HarnessId
  version: string
}
