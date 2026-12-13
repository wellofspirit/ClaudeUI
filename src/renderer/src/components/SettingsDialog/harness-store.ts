/**
 * The harness manager's client state (ADR-082 arc 2): one store per client,
 * shared by every surface that shows harnesses (the Installed page's rows and
 * its progress pill, and the sidebar's Updates panel), so they read one
 * snapshot and one install list instead of each subscribing and re-reading on
 * its own.
 *
 * The sidebar's Updates button and the app-level upgrade sheet (S7b) keep the store
 * subscribed for as long as the app is mounted, so what describes one visit to
 * the Installed page (its errors, the upstream versions it fetched, a
 * detection error) is reset when the page closes (`useHarnessPageVisit`), not
 * only when the last subscriber leaves.
 *
 * ## Where the truth is
 *
 * `harness:state` is the truth. `harness:changed` is only a nudge: the store
 * re-reads, debounced, because one detection fires one event per harness.
 * `harness:install-progress` moves the progress pill between reads, and each
 * re-read reconciles the install list with the snapshot's `installs`: the
 * event ring replays on reconnect, so an in-flight entry the snapshot does not
 * list is dropped. A finished one stays, as `done`, until the read that shows
 * it installed (`finishInstall`).
 *
 * The snapshot also lists the host's last failure of each version until an
 * install retries it (`failedAt` names it), so a failure this client never saw
 * happen (the boot install, before any window) shows too. A failure stays
 * until the user dismisses it, on this client only (`dismissedFailures`), or
 * the host lists it no more; one the host never kept (an invoke error, a
 * refusal) stays until dismissed or retried.
 *
 * ## Remote clients
 *
 * Every write needs `admin` (ADR-082 §7). A refusal latches `denied`, which the
 * page shows as one read-only line rather than an error per click. The web
 * transport gives up on an invoke after 30 s; an install or a detection that
 * outlives that is still running on the host, so a timeout is not a failure:
 * the events and the next read carry on.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { onSyncEvent } from '../../../../core/shared/sync/client-registry'
import { onNudge } from '../../lib/on-nudge'
import type {
  HarnessId,
  HarnessInstallProgress,
  HarnessSelection,
  HarnessStateSnapshot,
  HarnessUpdateMode,
  HarnessVersionsResult
} from '../../../../shared/harness-types'
import { HARNESS_IDS } from '../../../../shared/harness-types'
import { ipcErrorMessage, isInvokeTimeout, isPermissionDenied } from '../../utils/ipc-error'
import {
  engineRunsIn,
  harnessReadiness,
  harnessRunIdentity,
  installKey,
  installNeeded,
  type EngineRuns,
  type HarnessReadiness
} from './harness-view'

/** One host failure (`HarnessInstallProgress.failedAt`), or null for anything else. */
function failureToken(p: HarnessInstallProgress): string | null {
  return p.phase === 'failed' && p.failedAt ? `${installKey(p)}@${p.failedAt}` : null
}

/** `harness:changed` arrives once per harness a detection touched; one read answers them all. */
export const CHANGED_DEBOUNCE_MS = 150
/** How often to re-read while the snapshot says a detection is running. */
export const DETECTION_POLL_MS = 2000

export type HarnessVersionsState =
  HarnessVersionsResult | { status: 'loading' | 'error'; id: HarnessId; reason?: string }

export interface HarnessStoreState {
  snapshot: HarnessStateSnapshot | null
  /** The last `harness:state` read failed. */
  loadError: string | null
  /** Installs in flight, then failures not yet dismissed. */
  installs: HarnessInstallProgress[]
  /** This client's `detectHarnesses` is in flight. */
  detectPending: boolean
  detectError: string | null
  versions: Partial<Record<HarnessId, HarnessVersionsState>>
  /** A selection or install write failed, per harness. */
  errors: Partial<Record<HarnessId, string>>
  /** A write was refused for want of `admin`. */
  denied: boolean
  /** This client's Check now is in flight. */
  checkPending: boolean
  /** Check now or the update-mode save failed. */
  updateError: string | null
  /** Update failures this client dismissed (`updateResultKey`). */
  dismissedUpdates: readonly string[]
  /**
   * The upgrade sheet is closed for this run of this client: answered here,
   * put away with Escape (it returns next launch), or refused for want of
   * `admin` (it is not for this connection).
   */
  upgradeClosed: boolean
  /**
   * Installs this client saw finish since the footer button's check last
   * faded (S7b): the button's `done` state and the panel's installed rows.
   */
  completedInstalls: readonly { id: HarnessId; version: string }[]
}

const INITIAL: HarnessStoreState = {
  snapshot: null,
  loadError: null,
  installs: [],
  detectPending: false,
  detectError: null,
  versions: {},
  errors: {},
  denied: false,
  checkPending: false,
  updateError: null,
  dismissedUpdates: [],
  upgradeClosed: false,
  completedInstalls: []
}

/** What describes one visit to the Installed page; reset when it closes. */
const VISIT_RESET: Pick<
  HarnessStoreState,
  'detectPending' | 'detectError' | 'versions' | 'errors' | 'denied'
> = {
  detectPending: false,
  detectError: null,
  versions: {},
  errors: {},
  denied: false
}

/** Is a detection running, by this client's request or the host's own schedule? */
export function detectionRunning(state: HarnessStoreState): boolean {
  return state.detectPending || state.snapshot?.detection.running === true
}

class HarnessStore {
  private state: HarnessStoreState = INITIAL
  private readonly listeners = new Set<() => void>()
  private retained = 0
  private visits = 0
  private offEvents: (() => void) | null = null
  private readSeq = 0
  private changedTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Installs this client cancelled: their `failed` answer is the cancellation,
   * not an error. Cleared when the same version is asked for again.
   */
  private readonly cancelled = new Set<string>()
  /**
   * Installs this client asked for whose invoke has not answered: listed even
   * before the host's first progress report, so a read landing in between
   * cannot blink them out of the pill.
   */
  private readonly requested = new Set<string>()
  /**
   * Host failures this client dismissed (`failureToken`): the snapshot keeps
   * listing them until a retry, so the dismissal must outlive the next read.
   * A retry that fails again has a new token and shows.
   */
  private readonly dismissedFailures = new Set<string>()
  /**
   * What each harness ran as in the last snapshot (`harnessRunIdentity`), or
   * null before the first. Kept across subscribers coming and going, so a
   * change while nobody watched is still one on the next read.
   */
  private ran: Map<HarnessId, string> | null = null
  /** Told which harnesses now run as a different binary (`followRunChanges`). */
  private runFollower: ((changed: HarnessId[]) => void) | null = null

  getState = (): HarnessStoreState => this.state

  /**
   * Be told, once per snapshot, which harnesses now run as a different binary
   * than the snapshot before: an install, an uninstall, an update, a selection
   * moved between versions, a System install upgraded in place. The first
   * snapshot is no change, and neither is a re-read that moved nothing (a
   * detection run). One follower: the session store, which reloads models
   * (ADR-082 §8). Here rather than in a component, so it holds with no composer
   * mounted — Settings open over an empty window.
   */
  followRunChanges = (follower: ((changed: HarnessId[]) => void) | null): void => {
    this.runFollower = follower
  }

  /** `useSyncExternalStore`'s subscribe: the first subscriber starts the feed. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    this.retain()
    return () => {
      this.listeners.delete(listener)
      this.release()
    }
  }

  private set(patch: Partial<HarnessStoreState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
    if (patch.snapshot) this.noticeRunChanges(patch.snapshot)
  }

  private noticeRunChanges(snapshot: HarnessStateSnapshot): void {
    const before = this.ran
    const now = new Map(HARNESS_IDS.map((id) => [id, harnessRunIdentity(snapshot, id)] as const))
    this.ran = now
    if (!before) return
    const changed = HARNESS_IDS.filter((id) => before.get(id) !== now.get(id))
    if (changed.length > 0) this.runFollower?.(changed)
  }

  private retain(): void {
    this.retained++
    if (this.retained > 1) return
    // One timer (`scheduleRefresh`); an answered sync re-reads too, a full one replays no event.
    const offChanged = onNudge('harness:changed', () => this.scheduleRefresh(), 0)
    const offProgress = onSyncEvent('harness:install-progress', (p) => this.onProgress(p))
    this.offEvents = () => {
      offChanged()
      offProgress()
    }
    void this.refresh()
  }

  private release(): void {
    this.retained--
    if (this.retained > 0) return
    this.offEvents?.()
    this.offEvents = null
    this.clearTimers()
    // A read in flight must not land on a store nobody watches.
    this.readSeq++
    // The snapshot and the install list stay as a cache for the next mount,
    // which re-reads (and reconciles) anyway. What described this visit goes.
    this.state = { ...this.state, ...VISIT_RESET }
  }

  /**
   * The Installed page opened; the returned function closes it. When the last
   * visit closes, what described it goes, even though the sidebar button keeps
   * the store subscribed.
   */
  beginVisit = (): (() => void) => {
    this.visits++
    let open = true
    return () => {
      if (!open) return
      open = false
      this.visits--
      if (this.visits === 0) this.set(VISIT_RESET)
    }
  }

  private clearTimers(): void {
    if (this.changedTimer) clearTimeout(this.changedTimer)
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.changedTimer = null
    this.pollTimer = null
  }

  private scheduleRefresh(): void {
    if (this.retained === 0) return
    if (this.changedTimer) clearTimeout(this.changedTimer)
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null
      void this.refresh()
    }, CHANGED_DEBOUNCE_MS)
  }

  /** Re-read `harness:state`; only the newest read may land. */
  refresh = async (): Promise<void> => {
    const seq = ++this.readSeq
    try {
      const snapshot = await window.api.harnessState()
      if (seq !== this.readSeq) return
      this.applySnapshot(snapshot)
    } catch (error) {
      if (seq !== this.readSeq) return
      // A finished install waits for a read (`finishInstall`); without one it must not stay "Installed".
      this.set({
        loadError: ipcErrorMessage(error),
        installs: this.state.installs.filter((p) => p.phase !== 'done')
      })
    }
  }

  private isDismissed(p: HarnessInstallProgress): boolean {
    const token = failureToken(p)
    return token !== null && this.dismissedFailures.has(token)
  }

  private applySnapshot(snapshot: HarnessStateSnapshot): void {
    const local = new Map(this.state.installs.map((p) => [installKey(p), p]))
    const listedNow = snapshot.installs
      .filter((p) => !this.cancelled.has(installKey(p)) && !this.isDismissed(p))
      .map((p) => {
        // An event newer than the read keeps its bytes; the snapshot decides membership.
        const key = installKey(p)
        const mine = local.get(key)
        if (!mine || mine.phase === 'failed') return p
        // A failure the host lists beats a stale in-flight entry (a client that
        // slept through it gets no more events), unless this client has just
        // asked again and the read predates the retry.
        if (p.phase === 'failed' && !this.requested.has(key)) return p
        return mine
      })
    const listed = new Set(listedNow.map(installKey))
    // Local entries the snapshot does not list: an install this client asked
    // for whose first report is still out, or a failure the host never kept. A
    // host failure (`failedAt`) it no longer lists was retried: it goes.
    const failures = this.state.installs.filter(
      (p) =>
        !listed.has(installKey(p)) &&
        ((p.phase === 'failed' && !p.failedAt) || this.requested.has(installKey(p)))
    )
    this.set({ snapshot, loadError: null, installs: [...listedNow, ...failures] })
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.pollTimer = null
    if (snapshot.detection.running && this.retained > 0) {
      this.pollTimer = setTimeout(() => {
        this.pollTimer = null
        void this.refresh()
      }, DETECTION_POLL_MS)
    }
  }

  private upsertInstall(progress: HarnessInstallProgress): void {
    const key = installKey(progress)
    const rest = this.state.installs.filter((p) => installKey(p) !== key)
    const at = this.state.installs.findIndex((p) => installKey(p) === key)
    const installs = [...rest]
    installs.splice(at < 0 ? installs.length : at, 0, { ...progress })
    this.set({ installs })
  }

  private removeInstall(key: string): void {
    if (!this.state.installs.some((p) => installKey(p) === key)) return
    this.set({ installs: this.state.installs.filter((p) => installKey(p) !== key) })
  }

  /**
   * An install finished: it stays listed, as `done`, until the read that
   * shows the version installed (the host invalidates before it reports
   * `done`, so a read sent now sees both). Removing it first left the row on
   * the old snapshot, "<version> is not installed", until that read landed.
   * `applySnapshot` drops it: the host lists it neither in flight nor failed.
   */
  private finishInstall(key: string): void {
    const at = this.state.installs.find((p) => installKey(p) === key)
    if (at && at.phase !== 'done') {
      this.upsertInstall({ id: at.id, version: at.version, phase: 'done' })
    }
    this.refreshNow()
  }

  /** Re-read now, not after the debounce; a read already out is overtaken (`readSeq`). */
  private refreshNow(): void {
    if (this.changedTimer) clearTimeout(this.changedTimer)
    this.changedTimer = null
    void this.refresh()
  }

  private onProgress(progress: HarnessInstallProgress): void {
    const key = installKey(progress)
    if (this.cancelled.has(key)) {
      // Reports still in the pipe when the abort landed, or the abort's own
      // `failed`: the user already let this one go.
      if (progress.phase === 'done') this.scheduleRefresh()
      return
    }
    if (progress.phase === 'done') {
      // Only one this client saw in flight: a replayed `done` for an install
      // long finished is not news.
      if (!this.state.installs.some((p) => installKey(p) === key)) {
        this.scheduleRefresh()
        return
      }
      this.completed(progress)
      this.finishInstall(key)
      return
    }
    if (progress.phase === 'failed') {
      // Replayed from the event ring after this client put it away.
      if (this.isDismissed(progress)) return
      this.upsertInstall(progress)
      // The host keeps it: a read sent before it failed, landing now, would
      // put the install back in flight with nothing left to correct it.
      if (progress.failedAt) this.refreshNow()
      return
    }
    this.upsertInstall(progress)
    // Not in the last read: a new install (another device's), or a replayed
    // stale one. The next read tells them apart.
    if (!this.state.snapshot?.installs.some((p) => installKey(p) === key)) this.scheduleRefresh()
  }

  private setError(id: HarnessId, error: string | undefined): void {
    const errors = { ...this.state.errors }
    if (error === undefined) delete errors[id]
    else errors[id] = error
    this.set({ errors })
  }

  /**
   * Save a harness's source (and ClaudeUI version). The row moves at once and
   * reverts on a refusal. Resolves whether the save went through.
   */
  setSelection = async (id: HarnessId, selection: HarnessSelection): Promise<boolean> => {
    const snapshot = this.state.snapshot
    const before = snapshot?.harnesses[id]
    if (snapshot && before) {
      const optimistic = {
        ...before,
        selection: { ...selection, version: selection.version ?? before.selection.version }
      }
      if (optimistic.selection.version === undefined) delete optimistic.selection.version
      this.set({
        snapshot: { ...snapshot, harnesses: { ...snapshot.harnesses, [id]: optimistic } }
      })
    }
    this.setError(id, undefined)
    try {
      const entry = await window.api.setHarnessSelection(id, selection)
      const current = this.state.snapshot
      if (current) {
        this.set({ snapshot: { ...current, harnesses: { ...current.harnesses, [id]: entry } } })
      }
      return true
    } catch (error) {
      const current = this.state.snapshot
      if (current && before) {
        this.set({ snapshot: { ...current, harnesses: { ...current.harnesses, [id]: before } } })
      }
      this.writeFailed(id, error)
      return false
    }
  }

  /**
   * Install `version` (exact, or `latest`). An exact version shows in the pill
   * at once; `latest` shows when its first progress event names the version.
   * `reinstall` installs again over a valid copy (Claude Code's skipped voice patch).
   */
  install = async (
    id: HarnessId,
    version: string,
    opts: { reinstall?: boolean } = {}
  ): Promise<void> => {
    const exact = version !== 'latest' && version !== 'tested'
    if (exact) {
      const key = installKey({ id, version })
      this.cancelled.delete(key)
      const existing = this.state.installs.find((p) => installKey(p) === key)
      if (!existing || existing.phase === 'failed') {
        this.upsertInstall({ id, version, phase: 'resolving' })
      }
    }
    this.setError(id, undefined)
    const pendingKey = exact ? installKey({ id, version }) : null
    if (pendingKey) this.requested.add(pendingKey)
    try {
      const result = opts.reinstall
        ? await window.api.installHarness(id, version, { reinstall: true })
        : await window.api.installHarness(id, version)
      const key = installKey(result)
      if (result.status === 'installed') {
        this.completed(result)
        this.finishInstall(key)
      } else if (this.cancelled.has(key)) {
        this.removeInstall(key)
      } else {
        const failure: HarnessInstallProgress = {
          id,
          version: result.version,
          phase: 'failed',
          reason: result.reason,
          ...(result.failedAt ? { failedAt: result.failedAt } : {})
        }
        // Dismissed already, from its event that arrived first.
        if (!this.isDismissed(failure)) this.upsertInstall(failure)
      }
    } catch (error) {
      if (isInvokeTimeout(error)) {
        // Still running on the host: the events and the next read carry it.
        this.scheduleRefresh()
        return
      }
      if (pendingKey) this.removeInstall(pendingKey)
      this.writeFailed(id, error)
    } finally {
      if (pendingKey) this.requested.delete(pendingKey)
    }
  }

  cancel = async (id: HarnessId, version: string): Promise<void> => {
    const key = installKey({ id, version })
    // Finished, waiting for its re-read (`finishInstall`): nothing to cancel,
    // and marking it would hide this version's later failures on this client.
    if (this.state.installs.some((p) => installKey(p) === key && p.phase === 'done')) return
    this.cancelled.add(key)
    this.removeInstall(key)
    try {
      const answer = await window.api.cancelHarnessInstall(id, version)
      // No request of any client holds it (ClaudeUI's own boot install), or it
      // ended meanwhile: it is not cancelled, so its outcome must still show.
      if (answer.status === 'not-running') this.cancelled.delete(key)
    } catch (error) {
      // Refused (no `admin`) or failed: the install is still running.
      if (!isInvokeTimeout(error)) {
        this.cancelled.delete(key)
        this.writeFailed(id, error)
      }
    } finally {
      this.scheduleRefresh()
    }
  }

  private completed(install: { id: HarnessId; version: string }): void {
    const key = installKey(install)
    if (this.state.completedInstalls.some((c) => installKey(c) === key)) return
    this.set({
      completedInstalls: [
        ...this.state.completedInstalls,
        { id: install.id, version: install.version }
      ]
    })
  }

  /** The footer button's check faded (or its panel closed after): forget what finished. */
  clearCompletedInstalls = (): void => {
    if (this.state.completedInstalls.length > 0) this.set({ completedInstalls: [] })
  }

  dismiss = (id: HarnessId, version: string): void => {
    const key = installKey({ id, version })
    const entry = this.state.installs.find((p) => installKey(p) === key)
    const token = entry ? failureToken(entry) : null
    if (token) this.dismissedFailures.add(token)
    this.removeInstall(key)
  }

  detect = async (): Promise<void> => {
    this.set({ detectPending: true, detectError: null })
    try {
      await window.api.detectHarnesses()
    } catch (error) {
      if (isPermissionDenied(error)) this.set({ denied: true })
      // A timeout is a detection still running: the snapshot's `running` and
      // the poll carry it from here.
      else if (!isInvokeTimeout(error)) this.set({ detectError: ipcErrorMessage(error) })
    } finally {
      this.set({ detectPending: false })
      void this.refresh()
    }
  }

  /** Upstream's releases for a version dropdown; fetched once per visit, not per render. */
  loadVersions = async (id: HarnessId): Promise<void> => {
    const current = this.state.versions[id]
    if (current && current.status !== 'error') return
    this.set({ versions: { ...this.state.versions, [id]: { status: 'loading', id } } })
    let next: HarnessVersionsState
    try {
      next = await window.api.harnessVersions(id)
    } catch (error) {
      next = { status: 'error', id, reason: ipcErrorMessage(error) }
    }
    this.set({ versions: { ...this.state.versions, [id]: next } })
  }

  /** "Check now": the host asks upstream for new versions. */
  checkUpdates = async (): Promise<void> => {
    this.set({ checkPending: true, updateError: null })
    try {
      await window.api.checkHarnessUpdates()
    } catch (error) {
      this.updateFailed(error)
    } finally {
      this.set({ checkPending: false })
      void this.refresh()
    }
  }

  /** "Skip <version>" (the Updates panel): the host stops offering that version of `id`. */
  skipUpdate = async (id: HarnessId, version: string): Promise<void> => {
    this.set({ updateError: null })
    try {
      const view = await window.api.skipHarnessUpdate(id, version)
      const snapshot = this.state.snapshot
      if (snapshot) this.set({ snapshot: { ...snapshot, updates: view } })
    } catch (error) {
      this.updateFailed(error)
    }
  }

  /** Install updates: Automatically | Ask me. Moves at once, reverts on a refusal. */
  setUpdateMode = async (mode: HarnessUpdateMode): Promise<void> => {
    const before = this.state.snapshot?.updates.mode
    const patchMode = (next: HarnessUpdateMode): void => {
      const snapshot = this.state.snapshot
      if (snapshot)
        this.set({ snapshot: { ...snapshot, updates: { ...snapshot.updates, mode: next } } })
    }
    patchMode(mode)
    this.set({ updateError: null })
    try {
      const view = await window.api.setHarnessUpdateMode(mode)
      const snapshot = this.state.snapshot
      if (snapshot) this.set({ snapshot: { ...snapshot, updates: view } })
    } catch (error) {
      if (before) patchMode(before)
      this.updateFailed(error)
    }
  }

  /**
   * The upgrade sheet's two buttons (ADR-082 §8): start an install of each
   * checked harness (the version its selection names, `installNeeded`), then
   * record the answer, so the sheet never comes back. "Not now" is an empty
   * list. The sheet closes at once; progress continues in the install pill and
   * the composer banner. A refusal (no `admin`) hides it for this client
   * without answering: it is not for this connection.
   */
  answerUpgradePrompt = async (install: readonly HarnessId[]): Promise<void> => {
    this.set({ upgradeClosed: true })
    const snapshot = this.state.snapshot
    for (const id of install) {
      const entry = snapshot?.harnesses[id]
      const need = entry ? installNeeded(entry) : null
      if (need) void this.install(id, need.request)
    }
    try {
      await window.api.answerHarnessUpgradePrompt()
    } catch (error) {
      if (!isPermissionDenied(error) && !isInvokeTimeout(error)) {
        this.set({ loadError: ipcErrorMessage(error) })
      }
    } finally {
      this.scheduleRefresh()
    }
  }

  /**
   * "Use ClaudeUI's copy" for a System selection that cannot run: switch the
   * harness to ClaudeUI's Tested copy, then install it when the store lacks it.
   */
  useManagedCopy = async (id: HarnessId): Promise<void> => {
    const saved = await this.setSelection(id, { source: 'managed', version: 'tested' })
    if (!saved) return
    const entry = this.state.snapshot?.harnesses[id]
    const need = entry ? installNeeded(entry) : null
    if (need && entry?.installable) await this.install(id, need.request)
  }

  /** Escape: put the sheet away for this run without answering; it returns next launch. */
  closeUpgradeSheet = (): void => {
    if (!this.state.upgradeClosed) this.set({ upgradeClosed: true })
  }

  /** Whether `id` can run, as the last snapshot says (`harnessReadiness`). */
  readiness = (id: HarnessId): HarnessReadiness => harnessReadiness(this.state.snapshot, id)

  /** Put an update failure away (this client only); a retry that fails again shows again. */
  dismissUpdate = (key: string): void => {
    if (this.state.dismissedUpdates.includes(key)) return
    this.set({ dismissedUpdates: [...this.state.dismissedUpdates, key] })
  }

  private updateFailed(error: unknown): void {
    if (isPermissionDenied(error)) this.set({ denied: true })
    else if (!isInvokeTimeout(error)) this.set({ updateError: ipcErrorMessage(error) })
  }

  private writeFailed(id: HarnessId, error: unknown): void {
    if (isPermissionDenied(error)) this.set({ denied: true })
    else this.setError(id, ipcErrorMessage(error))
  }

  /** Test seam: a fresh store between tests. */
  resetForTests(): void {
    this.offEvents?.()
    this.offEvents = null
    this.clearTimers()
    this.listeners.clear()
    this.retained = 0
    this.visits = 0
    this.readSeq++
    this.cancelled.clear()
    this.requested.clear()
    this.dismissedFailures.clear()
    this.ran = null
    this.state = INITIAL
  }
}

export const harnessStore = new HarnessStore()

/** The store's state; the first mounted user starts the feed, the last one stops it. */
export function useHarnessStore(): HarnessStoreState {
  return useSyncExternalStore(harnessStore.subscribe, harnessStore.getState)
}

/** Mark a mounted Installed page as a visit (`HarnessStore.beginVisit`). */
export function useHarnessPageVisit(): void {
  useEffect(() => harnessStore.beginVisit(), [])
}

/** `engineRunsIn` for the live snapshot: which engines' Settings parts show (ADR-082 §8). */
export function useEngineRuns(): EngineRuns {
  const snapshot = useSyncExternalStore(
    harnessStore.subscribe,
    () => harnessStore.getState().snapshot
  )
  return useMemo(() => engineRunsIn(snapshot), [snapshot])
}

/** `harnessReadiness` for one harness, live. Subscribes the store (and so starts its feed). */
export function useHarnessReadiness(id: HarnessId): HarnessReadiness {
  const snapshot = useSyncExternalStore(
    harnessStore.subscribe,
    () => harnessStore.getState().snapshot
  )
  return harnessReadiness(snapshot, id)
}
