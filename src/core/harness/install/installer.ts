/**
 * The managed harness installer (ADR-082 §4): download, verify, unpack, run
 * `--version`, publish into the store, invalidate the resolver.
 *
 *   installHarness(id, 'tested' | 'latest' | '<x.y.z>', { signal })
 *
 * - `tested` is the manifest's version and is checked against the digests
 *   reviewed into this repo (`verified: 'reviewed'`). Any other version is
 *   checked only against the publisher's hash (`publisher`); on macOS an
 *   Antigravity one must also be signed by Google (`macos-codesign.ts`). A
 *   version outside [floor, ceiling) is refused.
 * - A harness ClaudeUI cannot install on this host (`harnessInstallable`:
 *   Claude Code, a platform with no reviewed release)
 *   is refused before anything is resolved, staged or downloaded.
 * - An already valid install satisfies the request without a download.
 * - One install per (harness, version) at a time: concurrent requests share
 *   it. At most two installs run at once; others wait (`resolving`).
 * - Cancelling: each caller's `signal` detaches that caller (it gets a
 *   `cancelled` result at once). The install itself stops, and its staging
 *   area is removed, when every caller that joined it with a signal has
 *   aborted and none joined without one.
 * - Progress (`onInstallProgress`) is throttled to four updates a second per
 *   install; phase changes are always reported.
 * - Never throws: failures are `{ status: 'failed', reason }`, and nothing of a failed
 *   install is left in the store or in staging.
 * - The last failure of each (harness, version) is kept, with its time
 *   (`failedInstalls`), until a new install of it starts or any install of that
 *   harness succeeds (the user moved on: another version, an update):
 *   `harness:state` lists it, so a client that was not listening (the boot
 *   install fails before any window opens) still shows why and offers Retry. A
 *   cancellation is not kept, nor a refusal before any install ran (the
 *   caller's result carries it).
 */
import type {
  HarnessId,
  HarnessInstallPhase,
  HarnessInstallProgress,
  HarnessInstallResult,
  HarnessLaunch,
  HarnessManifest
} from '../../../shared/harness-types'
import { logger } from '../../services/logger'
import { pickNetFetch } from '../../services/net-fetch'
import { probeVersion, type ProbeResult } from '../detect/probe'
import { harnessInstallable, notInstallableReason } from '../installable'
import { nativeLaunch } from '../launch'
import { harnessManifest } from '../manifests'
import { invalidateHarness } from '../resolve'
import { HARNESS_VERSION_RE } from '../selection-store'
import { compareVersions, readInstallRecord } from '../store'
import { verifyCodeSignature } from './macos-codesign'
import { VerifyError, acquire, isInstallFailure, type AcquireContext } from './sources'
import {
  beginStaging,
  cleanStaleEntries,
  commitStaging,
  discardStaging,
  isValidInstall,
  type Staging
} from './store-writer'
import { latestVersion as upstreamLatest } from './upstream'

export type InstallProgress = HarnessInstallProgress
export type InstallResult = HarnessInstallResult

/** The most one harness's downloads may add up to. */
export const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024
/** Claude Code's one binary is ~330 MB and growing; its manifest states the exact size (ADR-127). */
export const CLAUDE_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024
/** A fresh executable's first run can sit behind an on-access antivirus scan. */
export const INSTALL_PROBE_TIMEOUT_MS = 60_000
const MAX_CONCURRENT = 2
const PROGRESS_INTERVAL_MS = 250

export interface InstallOptions {
  signal?: AbortSignal
  /**
   * Install again over a valid copy of the version (Claude Code's Reinstall,
   * ADR-127: retry a voice patch that was skipped). The old copy is moved
   * aside at commit; a copy in use fails the install with that reason.
   */
  reinstall?: boolean
}

export interface InstallerDeps {
  fetch?: () => Promise<typeof fetch>
  manifest?: (id: HarnessId) => HarnessManifest
  latestVersion?: (id: HarnessId) => Promise<string | null>
  probe?: (id: HarnessId, launch: HarnessLaunch) => Promise<ProbeResult>
  invalidate?: (id: HarnessId) => void
  maxDownloadBytes?: number
  maxConcurrent?: number
  progressIntervalMs?: number
  now?: () => number
  /** Can ClaudeUI install `id` on this host (default: `harnessInstallable`)? */
  installable?: (id: HarnessId) => boolean
  /** The macOS code-signature check (default: `/usr/bin/codesign`, `macos-codesign.ts`). */
  verifyCodeSignature?: AcquireContext['verifyCodeSignature']
  /** Claude Code's quick test and patch step (default: `claude-patch.ts`). */
  patchClaude?: AcquireContext['patchClaude']
}

export interface Installer {
  installHarness(
    id: HarnessId,
    version: 'tested' | 'latest' | (string & {}),
    opts?: InstallOptions
  ): Promise<InstallResult>
  onInstallProgress(fn: (p: InstallProgress) => void): () => void
  activeInstalls(): InstallProgress[]
  /** The last failure of each (harness, version) not attempted since, phase `failed`. */
  failedInstalls(): InstallProgress[]
}

const LABELS: Record<HarnessId, string> = {
  claude: 'Claude Code',
  opencode: 'opencode',
  pi: 'pi',
  antigravity: 'Antigravity'
}

interface Job {
  controller: AbortController
  /** Callers still waiting; a caller without a signal counts forever. */
  interest: number
  promise: Promise<InstallResult>
}

const CANCELLED = 'The install was cancelled'

function cancelled(id: HarnessId, version: string): InstallResult {
  return { status: 'failed', id, version, reason: CANCELLED }
}

export function createInstaller(deps: InstallerDeps = {}): Installer {
  const getFetch = deps.fetch ?? (() => pickNetFetch())
  const manifestOf = deps.manifest ?? harnessManifest
  const latest = deps.latestVersion ?? upstreamLatest
  const probe =
    deps.probe ??
    ((id: HarnessId, launch: HarnessLaunch) =>
      probeVersion(id, launch, { timeoutMs: INSTALL_PROBE_TIMEOUT_MS }))
  const invalidate = deps.invalidate ?? ((id: HarnessId) => invalidateHarness(id))
  const maxDownloadFor = (id: HarnessId): number =>
    deps.maxDownloadBytes ?? (id === 'claude' ? CLAUDE_MAX_DOWNLOAD_BYTES : MAX_DOWNLOAD_BYTES)
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT
  const interval = deps.progressIntervalMs ?? PROGRESS_INTERVAL_MS
  const now = deps.now ?? Date.now
  const installable = deps.installable ?? ((id: HarnessId) => harnessInstallable(id))
  const codesign = deps.verifyCodeSignature ?? verifyCodeSignature

  const jobs = new Map<string, Job>()
  const progress = new Map<string, InstallProgress>()
  /** The last failure per key, until the next attempt (`failedInstalls`). */
  const failures = new Map<string, InstallProgress>()
  const lastEmit = new Map<string, number>()
  const listeners = new Set<(p: InstallProgress) => void>()
  let running = 0
  const waiting: Array<() => void> = []

  function emit(key: string, p: InstallProgress, force: boolean): void {
    progress.set(key, p)
    const at = now()
    if (!force && at - (lastEmit.get(key) ?? 0) < interval) return
    lastEmit.set(key, at)
    for (const fn of listeners) {
      try {
        fn({ ...p })
      } catch (err) {
        logger.warn('harness', 'install progress listener failed', err)
      }
    }
  }

  async function slot(signal: AbortSignal): Promise<() => void> {
    while (running >= maxConcurrent) {
      signal.throwIfAborted()
      await new Promise<void>((resolve) => {
        waiting.push(resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    }
    signal.throwIfAborted()
    running++
    return () => {
      running--
      // Every waiter re-checks; one that was aborted meanwhile just leaves.
      for (const wake of waiting.splice(0)) wake()
    }
  }

  /** `version` as an exact version ClaudeUI may install, or the reason it may not. */
  async function resolveVersion(
    id: HarnessId,
    requested: string
  ): Promise<{ version: string } | { reason: string }> {
    const label = LABELS[id]
    if (!installable(id)) return { reason: notInstallableReason(label) }
    const manifest = manifestOf(id)
    let version = requested
    if (requested === 'tested') version = manifest.tested
    else if (requested === 'latest') {
      const found = await latest(id)
      if (!found) return { reason: `Could not find the latest ${label} release` }
      version = found
    }
    if (!HARNESS_VERSION_RE.test(version)) return { reason: `${version} is not a version` }
    if (compareVersions(version, manifest.floor) < 0) {
      return { reason: `${label} ${version} is older than ${manifest.floor}, the oldest supported` }
    }
    if (compareVersions(version.split(/[-+]/)[0], manifest.ceiling) >= 0) {
      return {
        reason: `${label} ${version} is not supported (${manifest.ceiling} and later are not)`
      }
    }
    return { version }
  }

  async function run(
    id: HarnessId,
    version: string,
    key: string,
    signal: AbortSignal,
    reinstall: boolean
  ): Promise<InstallResult> {
    const manifest = manifestOf(id)
    const report = (phase: HarnessInstallPhase, extra: Partial<InstallProgress> = {}): void =>
      emit(key, { id, version, phase, ...extra }, true)
    /** `id` has a good copy now: its older failures are not what the row needs. */
    const succeeded = (): void => {
      for (const [k, p] of failures) if (p.id === id) failures.delete(k)
    }

    let release: (() => void) | null = null
    let staging: Staging | null = null
    try {
      report('resolving')
      const existing = readInstallRecord(id, version)
      if (!reinstall && existing && isValidInstall(id, version)) {
        succeeded()
        report('done')
        return { status: 'installed', id, version, verified: existing.verified }
      }
      release = await slot(signal)
      await cleanStaleEntries()
      staging = await beginStaging(id, version)
      let received = 0
      let total: number | undefined
      const acquired = await acquire({
        id,
        version,
        manifest,
        tested: version === manifest.tested,
        platform: process.platform,
        arch: process.arch,
        payloadDir: staging.payloadDir,
        downloadsDir: staging.downloadsDir,
        fetch: await getFetch(),
        signal,
        budget: { remaining: maxDownloadFor(id), received: 0 },
        phase: (phase) => report(phase, { receivedBytes: received, totalBytes: total }),
        progress: (r, t) => {
          received = r
          total = t
          emit(key, { id, version, phase: 'downloading', receivedBytes: r, totalBytes: t }, false)
        },
        verifyCodeSignature: codesign,
        ...(deps.patchClaude ? { patchClaude: deps.patchClaude } : {})
      })
      signal.throwIfAborted()

      report('checking')
      const answer = await probe(id, nativeLaunch(acquired.executable))
      signal.throwIfAborted()
      if (answer.status !== 'ok') {
        const detail = answer.status === 'failed' ? answer.reason : `printed "${answer.output}"`
        throw new VerifyError(`the downloaded ${LABELS[id]} did not run: ${detail}`)
      }
      if (answer.version !== version) {
        throw new VerifyError(
          `the downloaded ${LABELS[id]} reports version ${answer.version}, expected ${version}`
        )
      }

      const outcome = await commitStaging(staging, acquired.verified, undefined, {
        replace: reinstall
      })
      staging = null
      const notice = acquired.notice ? { notice: acquired.notice } : {}
      succeeded()
      if (outcome === 'installed') {
        invalidate(id)
        logger.info('harness', `installed ${id} ${version} (${acquired.verified})`)
        report('done', notice)
        return { status: 'installed', id, version, verified: acquired.verified, ...notice }
      }
      const record = readInstallRecord(id, version)
      report('done')
      return { status: 'installed', id, version, verified: record?.verified ?? acquired.verified }
    } catch (err) {
      const reason = signal.aborted
        ? CANCELLED
        : isInstallFailure(err)
          ? err.message
          : `${LABELS[id]} ${version} could not be installed: ${
              err instanceof Error ? err.message : String(err)
            }`
      if (signal.aborted) {
        logger.info('harness', `install of ${id} ${version} cancelled`)
        report('failed', { reason })
        return { status: 'failed', id, version, reason }
      }
      logger.warn('harness', `install of ${id} ${version} failed: ${reason}`)
      // Kept before it is reported, so a read the event prompts lists it.
      const failedAt = new Date(now()).toISOString()
      failures.set(key, { id, version, phase: 'failed', reason, failedAt })
      report('failed', { reason, failedAt })
      return { status: 'failed', id, version, reason, failedAt }
    } finally {
      if (staging) await discardStaging(staging)
      release?.()
    }
  }

  function join(
    job: Job,
    id: HarnessId,
    version: string,
    signal?: AbortSignal
  ): Promise<InstallResult> {
    job.interest++
    if (!signal) return job.promise
    return new Promise<InstallResult>((resolve) => {
      const onAbort = (): void => {
        job.interest--
        if (job.interest === 0) job.controller.abort()
        resolve(cancelled(id, version))
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      void job.promise.then((result) => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      })
    })
  }

  async function installHarness(
    id: HarnessId,
    requested: string,
    opts: InstallOptions = {}
  ): Promise<InstallResult> {
    if (opts.signal?.aborted) return cancelled(id, requested)
    const resolved = await resolveVersion(id, requested)
    if ('reason' in resolved)
      return { status: 'failed', id, version: requested, reason: resolved.reason }
    const { version } = resolved
    if (opts.signal?.aborted) return cancelled(id, version)
    const key = `${id}@${version}`
    let job = jobs.get(key)
    if (!job) {
      // A new attempt: whatever it ends in replaces the last failure.
      failures.delete(key)
      const controller = new AbortController()
      job = {
        controller,
        interest: 0,
        promise: run(id, version, key, controller.signal, opts.reinstall === true).finally(() => {
          jobs.delete(key)
          progress.delete(key)
          lastEmit.delete(key)
        })
      }
      jobs.set(key, job)
    }
    return join(job, id, version, opts.signal)
  }

  return {
    installHarness,
    onInstallProgress(fn) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    activeInstalls() {
      return [...progress.values()].map((p) => ({ ...p }))
    },
    failedInstalls() {
      // A failure still in `progress` (its job settling) is listed there already.
      return [...failures].filter(([key]) => !progress.has(key)).map(([, p]) => ({ ...p }))
    }
  }
}

// ── The app's installer ───────────────────────────────────────────────────────

const installer = createInstaller()

/** Install `version` of `id` into ClaudeUI's store. Never throws. */
export function installHarness(
  id: HarnessId,
  version: 'tested' | 'latest' | (string & {}),
  opts?: InstallOptions
): Promise<InstallResult> {
  return installer.installHarness(id, version, opts)
}

/** Subscribe to install progress. Returns the unsubscribe function. */
export function onInstallProgress(fn: (p: InstallProgress) => void): () => void {
  return installer.onInstallProgress(fn)
}

/** Every install in flight, with its latest progress. */
export function activeInstalls(): InstallProgress[] {
  return installer.activeInstalls()
}

/** The last failure of each (harness, version) that no install has retried since. */
export function failedInstalls(): InstallProgress[] {
  return installer.failedInstalls()
}
