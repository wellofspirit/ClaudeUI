/**
 * The Installed page's reading of a `HarnessStateEntry` (ADR-082 §2): what a
 * row says and offers, as pure functions of the snapshot, so the rules are
 * tested without rendering and the sidebar's Updates panel can reuse them.
 */
import type {
  DetectedVerdict,
  HarnessId,
  HarnessInstallProgress,
  HarnessSourceChoice,
  HarnessStateEntry,
  HarnessStateSnapshot,
  HarnessUpdateMode,
  HarnessUpdatesView,
  HarnessVersionsResult
} from '../../../../shared/harness-types'
import { HARNESS_IDS } from '../../../../shared/harness-types'
import { compareVersions } from '../../../../shared/version-compare'

export const HARNESS_LABEL: Record<HarnessId, string> = {
  claude: 'Claude Code',
  opencode: 'opencode',
  pi: 'pi',
  antigravity: 'Antigravity'
}

/** The row's left segment: every harness comes from ClaudeUI's store (ADR-082, ADR-127). */
export function leftSource(_id: HarnessId): Exclude<HarnessSourceChoice, 'system'> {
  return 'managed'
}

export function leftLabel(_id: HarnessId): string {
  return 'ClaudeUI'
}

/** Claude Code, opencode and pi choose a version; Antigravity's copy is locked to the tested one. */
export function hasVersionChoice(id: HarnessId): boolean {
  return id === 'claude' || id === 'opencode' || id === 'pi'
}

/** `harness:install-progress` / `installs` key: one install per harness and exact version. */
export function installKey(p: { id: HarnessId; version: string }): string {
  return `${p.id}@${p.version}`
}

/** Upstream's newest release, when `harness:versions` answered. */
export function upstreamLatest(versions: HarnessVersionsResult | undefined): string | null {
  return versions?.status === 'ok' ? versions.latest : null
}

export function isInstalled(entry: HarnessStateEntry, version: string): boolean {
  return entry.managed.some((m) => m.version === version)
}

/** The ClaudeUI choice, kept while System is selected (`tested` when none was saved). */
export function managedChoice(entry: HarnessStateEntry): string {
  return entry.selection.version ?? 'tested'
}

/**
 * The exact version the ClaudeUI choice names: Tested is the manifest's, Latest
 * the newest installed one (what the resolver runs), else upstream's newest.
 */
export function choiceVersion(
  entry: HarnessStateEntry,
  choice: string,
  versions?: HarnessVersionsResult
): string | null {
  if (choice === 'tested') return entry.manifest.tested
  if (choice === 'latest') return entry.managed[0]?.version ?? upstreamLatest(versions)
  return choice
}

/**
 * The selection names a ClaudeUI version that is not in the store: nothing
 * runs (the resolver answers no path) and the row offers to install it. `request` is what to
 * pass `installHarness` (an exact version when one is known, so its progress
 * matches; `latest` otherwise).
 */
export function missingManagedVersion(
  entry: HarnessStateEntry,
  versions?: HarnessVersionsResult
): { request: string; version: string | null } | null {
  if (entry.selection.source !== 'managed') return null
  const choice = managedChoice(entry)
  if (choice === 'latest') {
    if (entry.managed.length > 0) return null
    const latest = upstreamLatest(versions)
    return { request: latest ?? 'latest', version: latest }
  }
  const version = choiceVersion(entry, choice, versions)
  if (!version || isInstalled(entry, version)) return null
  return { request: version, version }
}

/** What the version dropdown's trigger reads for a ClaudeUI choice. */
export function choiceLabel(
  entry: HarnessStateEntry,
  choice: string,
  versions?: HarnessVersionsResult
): string {
  const version = choiceVersion(entry, choice, versions)
  if (choice === 'tested') return `Tested · ${version}`
  if (choice === 'latest') return version ? `Latest · ${version}` : 'Latest'
  return choice
}

/**
 * Every exact version the dropdown offers: upstream's releases and the store's
 * installs (an install can be older than upstream's list reaches), newest first,
 * in semver order (a release above its pre-releases).
 */
export function exactVersions(
  entry: HarnessStateEntry,
  versions?: HarnessVersionsResult
): string[] {
  const all = new Set<string>(entry.managed.map((m) => m.version))
  if (versions?.status === 'ok') for (const v of versions.available) all.add(v)
  const choice = managedChoice(entry)
  if (choice !== 'tested' && choice !== 'latest') all.add(choice)
  return [...all].sort((a, b) => compareVersions(b, a))
}

/**
 * The selected ClaudeUI version is missing: the row's one actionable state
 * ("1.18.33 is not installed · Install"). No harness is bundled (ADR-082
 * §8, ADR-127), so nothing runs in its place but Claude Code's Tested-pin
 * bridge (the line names it); an environment override
 * runs instead and says so, and offers no install. Neither does a harness
 * ClaudeUI cannot install on this host (`installable`: Antigravity on
 * Windows): its install could only fail.
 */
export function installNeeded(
  entry: HarnessStateEntry,
  versions?: HarnessVersionsResult
): { request: string; version: string | null } | null {
  if (entry.resolved.source === 'env' || !entry.installable) return null
  return missingManagedVersion(entry, versions)
}

/** The row's one description line (mockup design 1: `uiNote` or `sysNote`, for the active side only). */
export interface HarnessRowLine {
  /** Which case the line describes; the page's tests and verifiers read it as `data-state`. */
  state: 'running' | 'not-installed' | 'unavailable'
  text: string
  tone: 'normal' | 'warning' | 'danger'
  /** The running binary's full path (and the resolver's reason), for a tooltip. */
  title?: string
}

/**
 * The version Claude Code's Tested-pin bridge (ADR-127) runs while the
 * selected one is missing, or null. The row says it whatever the install of
 * the missing version is doing: none yet, in flight, or failed.
 */
export function runsMeanwhile(
  entry: HarnessStateEntry,
  versions?: HarnessVersionsResult
): string | null {
  const r = entry.resolved
  return installNeeded(entry, versions) && r.path !== null && r.version ? r.version : null
}

function runningTitle(entry: HarnessStateEntry): string | undefined {
  const r = entry.resolved
  const parts: string[] = []
  if (r.path) {
    parts.push(
      r.displayPath && r.displayPath !== r.path
        ? `Runs ${r.displayPath} (${r.path})`
        : `Runs ${r.path}`
    )
  }
  if (r.reason) parts.push(r.reason)
  return parts.length > 0 ? parts.join('\n') : undefined
}

export function rowLine(
  entry: HarnessStateEntry,
  versions?: HarnessVersionsResult
): HarnessRowLine {
  const r = entry.resolved
  const id = entry.id
  const title = runningTitle(entry)
  const unavailable = (): HarnessRowLine => ({
    state: 'unavailable',
    text: r.reason ?? `${HARNESS_LABEL[id]} was not found`,
    tone: 'danger',
    title
  })
  const withVersion = (prefix: string): string => (r.version ? `${prefix} · ${r.version}` : prefix)

  if (r.source === 'env' && r.path !== null)
    return { state: 'running', text: withVersion('Environment override'), tone: 'normal', title }
  // Checked before `unavailable`: with nothing bundled, a missing ClaudeUI
  // version is the usual reason nothing runs, and it has an action. Claude
  // Code's Tested-pin bridge (ADR-127) runs an older copy meanwhile: say which.
  const need = installNeeded(entry, versions)
  if (need) {
    const meanwhile = runsMeanwhile(entry, versions)
    const bridge = meanwhile ? ` · running ${meanwhile}` : ''
    return {
      state: 'not-installed',
      text: `${need.version ?? 'Latest'} is not installed${bridge}`,
      tone: 'warning',
      title
    }
  }
  if (r.path === null) return unavailable()

  if (entry.selection.source === 'system') {
    const tested = entry.manifest.tested
    const where = r.displayPath ?? r.path
    const how =
      r.version === null
        ? 'version unknown'
        : r.version === tested
          ? `${r.version}, the version ClaudeUI tested`
          : `${r.version}, ${compareVersions(r.version, tested) > 0 ? 'newer' : 'older'} than the ${tested} ClaudeUI tested`
    const note = id === 'claude' ? ' · runs unmodified: on-device voice' : ''
    return { state: 'running', text: `${where} · ${how}${note}`, tone: 'normal', title }
  }

  if (id === 'claude') {
    // ADR-127: which voice runs; a skipped patch says so, and why in the title.
    const skipped = entry.patchSkipped
    const voice = entry.patches?.includes('dictate')
      ? 'cloud voice'
      : skipped
        ? 'on-device voice (voice patch skipped)'
        : 'on-device voice'
    return {
      state: 'running',
      text: `${withVersion("ClaudeUI's copy")} · ${voice}`,
      tone: skipped ? 'warning' : 'normal',
      title: skipped ? [title, skipped].filter(Boolean).join('\n') : title
    }
  }
  return { state: 'running', text: withVersion("ClaudeUI's copy"), tone: 'normal', title }
}

/**
 * Why the System segment is off, for its tooltip: nothing found, or the
 * resolver's reason when installs were found but none is usable. Undefined
 * when System is usable.
 */
export function systemOffReason(entry: HarnessStateEntry): string | undefined {
  if (entry.system.choice.kind === 'ok') return undefined
  if (entry.system.installs.length === 0) {
    return entry.system.detectedAt === null
      ? 'Not looked for yet: Detect again searches this computer'
      : `No ${HARNESS_LABEL[entry.id]} found on this computer`
  }
  return entry.system.choice.reason
}

/** The running System install's label: tested when it is this release's pin. */
export function systemVerdict(entry: HarnessStateEntry): 'tested' | 'untested' | null {
  if (entry.resolved.source !== 'system' || !entry.resolved.version) return null
  return entry.resolved.version === entry.manifest.tested ? 'tested' : 'untested'
}

export const VERDICT_LABEL: Record<DetectedVerdict, string> = {
  tested: 'tested',
  untested: 'untested',
  'too-old': 'too old',
  incompatible: 'incompatible',
  unsupported: 'unsupported',
  failed: 'failed'
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const PHASE_LABEL: Record<HarnessInstallProgress['phase'], string> = {
  resolving: 'Preparing',
  downloading: 'Downloading',
  verifying: 'Verifying',
  extracting: 'Extracting',
  patching: 'Patching',
  checking: 'Checking',
  done: 'Installed',
  failed: 'Failed'
}

/** 0–100 while a download states its size, 100 once done; null otherwise. */
export function progressPercent(p: HarnessInstallProgress): number | null {
  if (p.phase === 'done') return 100
  if (p.phase !== 'downloading' || !p.totalBytes || p.receivedBytes === undefined) return null
  return Math.max(0, Math.min(100, Math.round((p.receivedBytes / p.totalBytes) * 100)))
}

/** "Downloading 12.3 MB of 40.0 MB", "Verifying", "Failed: <reason>". */
export function progressText(p: HarnessInstallProgress): string {
  if (p.phase === 'failed') return p.reason ? `Failed: ${p.reason}` : 'Failed'
  if (p.phase === 'downloading' && p.receivedBytes !== undefined) {
    return p.totalBytes
      ? `Downloading ${formatBytes(p.receivedBytes)} of ${formatBytes(p.totalBytes)}`
      : `Downloading ${formatBytes(p.receivedBytes)}`
  }
  return PHASE_LABEL[p.phase]
}

// ── Updates (ADR-082 §6): the Updates panel's harness rows, the row warning ──

/**
 * A failure's key for dismissing it: one harness, one version, one run
 * (`lastRunAt` names the run), so a retry that fails again shows again.
 */
export function updateResultKey(
  result: { id: HarnessId; to: string },
  runAt: string | undefined
): string {
  return `${result.id}@${result.to}@${runAt ?? ''}`
}

/**
 * Is this install part of the update flow: an available update, or one the
 * current or last update run tried? The update panel shows those as update
 * rows (`from → to`); every other install gets an install row.
 */
export function isUpdateInstall(
  updates: HarnessUpdatesView,
  install: { id: HarnessId; version: string }
): boolean {
  const same = (id: HarnessId, to: string): boolean => id === install.id && to === install.version
  return (
    updates.available.some((u) => same(u.id, u.to)) ||
    updates.status.results.some((r) => same(r.id, r.to))
  )
}

/**
 * Installs outside the update flow (ADR-082 §8, S7b): the upgrade sheet's,
 * the composer banner's, a Settings link's or the Installed page's.
 */
export function otherInstalls<T extends { id: HarnessId; version: string }>(
  updates: HarnessUpdatesView | undefined,
  installs: readonly T[]
): T[] {
  return updates ? installs.filter((p) => !isUpdateInstall(updates, p)) : [...installs]
}

/** One install outside the update flow, in the update panel (S7b). */
export interface InstallPanelRow {
  id: HarnessId
  version: string
  state: 'installing' | 'installed' | 'failed'
  /** `installing`: the install's latest progress. */
  progress?: HarnessInstallProgress
  /** `failed`: why. */
  reason?: string
}

/**
 * The panel's install rows, in harness order: each install outside the update
 * flow that is in flight or failed (until dismissed), then each one this
 * client saw finish since the check last faded (`completed`).
 */
export function installPanelRows(
  updates: HarnessUpdatesView | undefined,
  installs: readonly HarnessInstallProgress[],
  completed: readonly { id: HarnessId; version: string }[]
): InstallPanelRow[] {
  const rows: InstallPanelRow[] = []
  const listed = new Set<string>()
  for (const p of otherInstalls(updates, installs)) {
    listed.add(installKey(p))
    rows.push(
      p.phase === 'failed'
        ? { id: p.id, version: p.version, state: 'failed', reason: p.reason ?? 'unknown error' }
        : { id: p.id, version: p.version, state: 'installing', progress: p }
    )
  }
  for (const c of otherInstalls(updates, completed)) {
    if (listed.has(installKey(c))) continue
    listed.add(installKey(c))
    rows.push({ id: c.id, version: c.version, state: 'installed' })
  }
  const order = (id: HarnessId): number => HARNESS_IDS.indexOf(id)
  return rows.sort((a, b) => order(a.id) - order(b.id))
}

/**
 * Latest combined with Automatically installs untested releases unattended
 * (ADR-082 §6): allowed, with a warning on the row.
 */
export function autoLatestWarning(entry: HarnessStateEntry, mode: HarnessUpdateMode): boolean {
  return (
    mode === 'auto' &&
    hasVersionChoice(entry.id) &&
    entry.selection.source === 'managed' &&
    entry.selection.version === 'latest'
  )
}

// ── Offering a harness that does not run (ADR-082 §8, S7b) ──
//
// The composer banner, the harness picker, `createNewSession` and the Settings
// install links read one answer, so they cannot disagree about whether a
// harness is there.

/**
 * - `ready`: something runs for it (the resolver's `available`);
 * - `missing`: ClaudeUI's copy is selected and not installed, and ClaudeUI can
 *   install it here: offer Install;
 * - `system-unusable`: a System selection that cannot run, and ClaudeUI could
 *   install its own copy: offer "Use ClaudeUI's copy";
 * - `unavailable-here`: nothing runs and ClaudeUI cannot install it on this
 *   host (or an environment override names something that cannot run): say
 *   why, offer nothing;
 * - `unknown`: the snapshot has not loaded; every caller behaves as before
 *   S7b, so a slow first read never flashes "not installed".
 */
export type HarnessReadiness =
  'ready' | 'missing' | 'system-unusable' | 'unavailable-here' | 'unknown'

export function harnessReadiness(
  snapshot: HarnessStateSnapshot | null | undefined,
  id: HarnessId
): HarnessReadiness {
  const entry = snapshot?.harnesses[id]
  if (!entry) return 'unknown'
  if (entry.resolved.available) return 'ready'
  // An override runs instead of any selection, so installing changes nothing.
  if (!entry.installable || entry.resolved.source === 'env') return 'unavailable-here'
  return entry.selection.source === 'system' ? 'system-unusable' : 'missing'
}

/**
 * Which binary `id` runs as, per the snapshot: whether it runs, and main's
 * `resolved.revision` — the token main drops that engine's model catalog on
 * (`core/harness/catalog-invalidation.ts`), so the renderer reloads models on
 * exactly the same changes, a System install upgraded in place included. A
 * host older than `revision` gets its source, path and version instead.
 * Equal strings mean nothing a model catalog depends on moved.
 */
export function harnessRunIdentity(
  snapshot: HarnessStateSnapshot | null | undefined,
  id: HarnessId
): string {
  const resolved = snapshot?.harnesses[id]?.resolved
  const binary =
    resolved?.revision ??
    [resolved?.source ?? '', resolved?.path ?? '', resolved?.version ?? ''].join('\0')
  return `${harnessReadiness(snapshot, id)}\0${binary}`
}

/** A session on this harness can start (or nothing is known yet, which is today's behaviour). */
export function harnessCanRun(readiness: HarnessReadiness): boolean {
  return readiness === 'ready' || readiness === 'unknown'
}

/**
 * Whether an engine's harness runs, as Settings asks it (ADR-082 §8): a
 * harness page opens, and a harness's parts on shared pages show, only while
 * it does. `unknown` counts as running.
 */
export type EngineRuns = (engine: string) => boolean

/** {@link EngineRuns} for one snapshot. */
export function engineRunsIn(snapshot: HarnessStateSnapshot | null | undefined): EngineRuns {
  return (engine) =>
    !(HARNESS_IDS as readonly string[]).includes(engine) ||
    harnessCanRun(harnessReadiness(snapshot, engine as HarnessId))
}

/** The hover title of a greyed harness page or dispatch target. */
export function notInstalledTitle(id: HarnessId): string {
  return `${HARNESS_LABEL[id]} is not installed · install it from Harnesses › Installed`
}

/**
 * What disconnecting ChatGPT does to the harnesses that run (ADR-082 §8, "As
 * built (S7e)"): ClaudeUI's sign-in goes from each; a sign-in made directly in
 * pi or opencode stays where ChatGPT is switched off for it (with it on, the
 * harness's ChatGPT sign-in is ClaudeUI's). Only harnesses that run are named;
 * `undefined` when none does.
 */
export function chatgptDisconnectText(runs: EngineRuns): string | undefined {
  const users = (['pi', 'opencode'] as const).filter((id) => runs(id))
  if (users.length === 0) return undefined
  const names = (ids: readonly HarnessId[], last: string): string => {
    const labels = ids.map((id) => HARNESS_LABEL[id])
    return labels.length < 2
      ? (labels[0] ?? '')
      : `${labels.slice(0, -1).join(', ')} ${last} ${labels[labels.length - 1]}`
  }
  const removed = `ClaudeUI’s ChatGPT sign-in is removed from ${names(users, 'and')}`
  // Owner ruling 2026-10-01 (ADR-082 resolved question 13): with a harness's
  // ChatGPT switched ON, ClaudeUI owns that harness's sign-in; switched OFF,
  // the harness keeps its own, which a disconnect never touches.
  return `${removed}. Where ChatGPT is switched off for ${names(users, 'or')}, a sign-in made there directly stays.`
}

/** How the harness picker marks a harness: one rule for every harness. */
export function harnessPickerMark(
  readiness: HarnessReadiness
): 'none' | 'not-installed' | 'disabled' {
  if (readiness === 'missing' || readiness === 'system-unusable') return 'not-installed'
  if (readiness === 'unavailable-here') return 'disabled'
  return 'none'
}

export const NOT_AVAILABLE_HERE = 'Not available on this computer'

/** One row of the upgrade sheet: what installing it fetches, and how much it was used. */
export interface UpgradeSheetRow {
  id: HarnessId
  /** The version the install fetches, when it can be named ("latest" otherwise). */
  version: string
  /** What to pass `installHarness` (`installNeeded`'s request). */
  request: string
  sessions: number
}

/** The upgrade sheet's rows: each candidate the host offers that still needs an install. */
export function upgradeSheetRows(
  snapshot: HarnessStateSnapshot | null | undefined
): UpgradeSheetRow[] {
  if (!snapshot?.upgradePrompt.pending) return []
  const rows: UpgradeSheetRow[] = []
  for (const candidate of snapshot.upgradePrompt.candidates) {
    const entry = snapshot.harnesses[candidate.id]
    const need = entry ? installNeeded(entry) : null
    if (!need) continue
    rows.push({
      id: candidate.id,
      version: need.version ?? 'latest',
      request: need.request,
      sessions: candidate.sessions
    })
  }
  return rows
}

/** "14 sessions", "1 session". */
export function sessionCountLabel(n: number): string {
  return `${n} ${n === 1 ? 'session' : 'sessions'}`
}

/**
 * The composer banner (mockup `b51cb3df` C), or null when the harness can run
 * (or is unknown). An install of this harness in flight or failed outranks the
 * offer, so the banner follows the click through to the end.
 */
export type HarnessBannerState =
  | { kind: 'offer'; request: string; version: string | null }
  | { kind: 'installing'; progress: HarnessInstallProgress }
  | { kind: 'failed'; progress: HarnessInstallProgress; request: string }
  | { kind: 'system-unusable'; reason: string }
  | { kind: 'ask-admin' }
  | { kind: 'unavailable-here'; reason: string }

export function harnessBannerState(
  snapshot: HarnessStateSnapshot | null | undefined,
  id: HarnessId,
  installs: readonly HarnessInstallProgress[],
  writable: boolean
): HarnessBannerState | null {
  const readiness = harnessReadiness(snapshot, id)
  if (harnessCanRun(readiness)) return null
  const entry = snapshot!.harnesses[id]
  if (readiness === 'unavailable-here') {
    return {
      kind: 'unavailable-here',
      reason: entry.resolved.reason ?? `${HARNESS_LABEL[id]} is not available on this computer`
    }
  }
  const mine = installs.filter((p) => p.id === id)
  const active = mine.find((p) => p.phase !== 'failed')
  if (active) return { kind: 'installing', progress: active }
  if (!writable) return { kind: 'ask-admin' }
  const failed = mine.find((p) => p.phase === 'failed')
  if (failed) return { kind: 'failed', progress: failed, request: failed.version }
  if (readiness === 'system-unusable') {
    return {
      kind: 'system-unusable',
      reason: entry.resolved.reason ?? `No usable System ${HARNESS_LABEL[id]} found`
    }
  }
  const need = installNeeded(entry)
  if (need) return { kind: 'offer', request: need.request, version: need.version }
  // The selected version is installed yet does not run (a payload missing a
  // file): an install would be
  // "already satisfied" and change nothing, so say why instead of offering it.
  return {
    kind: 'unavailable-here',
    reason: entry.resolved.reason ?? `${HARNESS_LABEL[id]} is installed but cannot run`
  }
}
