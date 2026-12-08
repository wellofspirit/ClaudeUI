/**
 * Antigravity's quota windows, read through agy's own `agy usage --json` (ADR-071 §6's third
 * limits provider).
 *
 * agy keeps its own Google sign-in and ClaudeUI never reads it (protocol-agy "Sign-in"), so the
 * quota cannot be asked of Google directly. agy 1.5.x answers it itself: `agy usage --json`
 * prints one JSON object whose `command.data.groups[]` are model groups (`Gemini Models`,
 * `Claude and GPT models`), each with buckets `{ id, window, remaining_fraction, reset_time }`.
 * Every group has its own 5-hour and weekly bucket, so an account carries four windows, filed
 * as `5h:<scope>` / `7d:<scope>` (the existing "variant of this base window" spelling,
 * `7d:fable`). The scope is the bucket id's prefix (`gemini-5h` → `gemini`, `3p-weekly` → `3p`),
 * which is stabler than the group's display name.
 *
 * NOT recorded as window samples (no history, no hub relay, no window value): the ledger spend
 * behind a window cannot yet be split by model group, so a group's "value of a full window"
 * would count the other group's turns, and the native key `antigravity:google:native` is the
 * same on every machine, so a relayed reading could be another person's account.
 *
 * A bucket that was never touched answers `reset_time: 1970-01-01T00:00:00Z`: there is no
 * window running, so its reset is null rather than a date in 1970.
 *
 * Cost: one agy process for about six seconds (it starts agy's backend, but no MCP server and
 * no conversation). So the reading is cached in memory, a refresh is single-flighted, a refresh
 * inside {@link AGY_QUOTA_REFRESH_FLOOR_MS} of the last attempt answers the cached reading, and
 * there is no timer. A non-refreshing read never spawns, except ONCE when nothing has been read
 * yet, in the background, so a dashboard opened first is not empty until somebody presses
 * Refresh. Every landed read nudges `usage:limits-changed`. The floor runs from the last
 * SUCCESSFUL read, so a failure can be retried at once; the reading is forgotten when agy
 * changes or signs in again (perhaps to another account).
 *
 * agy not installed, or believed signed out: no reading at all (no card), as a machine with no
 * Claude account shows no Claude card.
 *
 * `agy usage` takes no `--gemini-dir` (an `acp` flag only), and its sign-in does not live in the
 * data folder anyway (probed on 1.5.25: an empty `ANTIGRAVITY_GEMINI_DIR` still answered the
 * signed-in account), so the reading is always the account agy itself is signed in to.
 */
import type { AccountLimits, AccountLimitWindow } from '../../shared/types'
import { windowKindForMinutes, windowKindLabel, windowKindMinutes } from '../../shared/window-kind'
import { withLaunch } from '../harness/launch'
import { onHarnessChanged } from '../harness/resolve'
import { runCapture, type RunFn } from '../harness/detect/run'
import { logger } from '../services/logger'
import { PERSISTED_SESSIONS_DIR } from '../services/persisted-sessions-dir'
import { emitEvent } from '../services/sync-host'
import { latestAccountLabels } from '../services/db'
import { withoutAgyEnv } from './agy-data-dirs'
import { agyBinaryAvailable, locateAgy, type AgyLocation } from './agy-locate'
import { onAgySignInResolved, peekAgyAccount } from './agy-probe'
import { agyUsageAccount } from './agy-usage-row'

const LOG = 'AgyQuota'

/** A refresh this soon after the last attempt answers the cached reading. */
export const AGY_QUOTA_REFRESH_FLOOR_MS = 60_000
/** `agy usage` normally answers in about six seconds. */
export const AGY_QUOTA_TIMEOUT_MS = 30_000
/** The answer is about 2 KB; the cap only bounds a misbehaving binary. */
const STDOUT_CAP = 256 * 1024

export const AGY_QUOTA_ARGS: readonly string[] = ['usage', '--json']

/** agy's own window names, as minutes. Anything else is tried as a kind (`5h`, `1d`). */
const WINDOW_MINUTES: Record<string, number> = {
  '5h': 5 * 60,
  daily: 24 * 60,
  weekly: 7 * 24 * 60
}

/** Before this, a reset time is agy's "no window running" placeholder (the epoch). */
const PLACEHOLDER_BEFORE_MS = Date.UTC(2000, 0, 1)

interface AgyUsageBucket {
  id?: unknown
  window?: unknown
  remaining_fraction?: unknown
  reset_time?: unknown
}

interface AgyUsageGroup {
  name?: unknown
  buckets?: unknown
}

export type AgyUsageParse =
  { ok: true; windows: AccountLimitWindow[] } | { ok: false; error: string; signedOut: boolean }

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** `Gemini Models` → `Gemini`; `Claude and GPT models` → `Claude and GPT`. */
function groupLabel(name: string): string {
  return name.replace(/\s+models?$/i, '').trim()
}

function resetsAtOf(value: unknown): string | null {
  const ms = Date.parse(str(value))
  if (Number.isNaN(ms) || ms < PLACEHOLDER_BEFORE_MS) return null
  return new Date(ms).toISOString()
}

/**
 * No sign-in, in agy's words. 1.5.25 signed out (live): exit 1, empty stdout, stderr
 * `Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.`
 */
const SIGNED_OUT = /please sign in|not authenticated|no stored credentials/i

/** One bucket as a window, or null when it has no usable fraction. */
function windowOf(group: AgyUsageGroup, bucket: AgyUsageBucket): AccountLimitWindow | null {
  const fraction = bucket.remaining_fraction
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return null
  const window = str(bucket.window)
  if (!window) return null
  const minutes = WINDOW_MINUTES[window] ?? windowKindMinutes(window)
  // `5h` / `7d` from the length, the same spelling every other vendor's windows use; a
  // window agy names but ClaudeUI cannot measure keeps agy's own name.
  const base = minutes === null ? slug(window) : windowKindForMinutes(minutes, 'primary')
  const id = str(bucket.id)
  const name = str(group.name)
  const scope =
    (id.endsWith(`-${window}`) ? slug(id.slice(0, -window.length - 1)) : '') ||
    slug(name) ||
    slug(id)
  if (!base || !scope) return null
  const shown = groupLabel(name) || scope
  return {
    kind: `${base}:${scope}`,
    label: `${minutes === null ? window : windowKindLabel(base)} ${shown}`,
    usedPercent: Math.min(100, Math.max(0, (1 - fraction) * 100)),
    resetsAt: resetsAtOf(bucket.reset_time),
    windowMinutes: minutes
  }
}

/** Parse `agy usage --json`'s stdout. Never throws. */
export function parseAgyUsage(stdout: string): AgyUsageParse {
  let answer: unknown
  try {
    // The object alone: a user-installed agy may print a notice line around it.
    const text = stdout.trim()
    answer = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
  } catch {
    const text = stdout.trim().slice(0, 200)
    return {
      ok: false,
      error: text ? `agy usage did not answer JSON: ${text}` : 'agy usage answered nothing',
      signedOut: SIGNED_OUT.test(text)
    }
  }
  const root = (answer ?? {}) as {
    status?: unknown
    response?: unknown
    command?: { data?: { groups?: unknown } }
  }
  const groups = root.command?.data?.groups
  if (str(root.status) !== 'SUCCESS' || !Array.isArray(groups)) {
    const text = str(root.response) || `status ${str(root.status) || 'missing'}`
    return {
      ok: false,
      error: `agy usage: ${text.slice(0, 200)}`,
      signedOut: SIGNED_OUT.test(text)
    }
  }
  const windows: AccountLimitWindow[] = []
  const seen = new Set<string>()
  for (const group of groups as AgyUsageGroup[]) {
    if (!group || !Array.isArray(group.buckets)) continue
    const inGroup: AccountLimitWindow[] = []
    for (const bucket of group.buckets as AgyUsageBucket[]) {
      const window = bucket ? windowOf(group, bucket) : null
      // The kind is an identity downstream (samples, the value ledger, meter keys).
      if (!window || seen.has(window.kind)) continue
      seen.add(window.kind)
      inGroup.push(window)
    }
    // Shortest first inside a group, as Claude's 5-hour bar sits above its weekly one.
    inGroup.sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity))
    windows.push(...inGroup)
  }
  if (windows.length === 0) {
    return { ok: false, error: 'agy usage reported no quota windows', signedOut: false }
  }
  return { ok: true, windows }
}

export interface AgyQuotaDeps {
  run?: RunFn
  locate?: () => AgyLocation | null
  installed?: () => boolean
  /** True when agy is believed signed out (no reading is taken or shown). */
  signedOut?: () => boolean
  /** The ledger's name for the account, when agy's plan name is not known yet. */
  ledgerLabel?: (accountKey: string) => string | undefined
  now?: () => number
}

function ledgerLabelOf(accountKey: string): string | undefined {
  try {
    return latestAccountLabels().get(accountKey)
  } catch {
    return undefined
  }
}

/** The reader: one cached reading, a single-flighted refresh, no timer. */
export class AgyQuota {
  private reading: AccountLimits | null = null
  /** When the last refresh SUCCEEDED: the floor runs from it, so a failure can be retried at once. */
  private lastOkAt = 0
  private inFlight: Promise<AccountLimits | null> | null = null
  private coldKicked = false
  /** Bumped by {@link forget}: a read in flight from before it stores nothing. */
  private generation = 0
  private readonly run: RunFn
  private readonly locate: () => AgyLocation | null
  private readonly installed: () => boolean
  private readonly signedOut: () => boolean
  private readonly ledgerLabel: (accountKey: string) => string | undefined
  private readonly now: () => number

  constructor(deps: AgyQuotaDeps = {}) {
    this.run = deps.run ?? runCapture
    this.locate = deps.locate ?? locateAgy
    this.installed = deps.installed ?? agyBinaryAvailable
    this.signedOut = deps.signedOut ?? (() => peekAgyAccount()?.kind === 'signed-out')
    this.ledgerLabel = deps.ledgerLabel ?? ledgerLabelOf
    this.now = deps.now ?? Date.now
  }

  /**
   * The account's quota, or null when there is no agy account to show. `refresh` reads agy
   * (subject to the floor) and waits for it; without it the cached reading comes back at once,
   * and a first read with nothing cached starts one background read.
   */
  async read({ refresh }: { refresh: boolean }): Promise<AccountLimits | null> {
    if (!this.available()) return null
    if (refresh) return this.refresh()
    if (!this.reading && !this.coldKicked) {
      this.coldKicked = true
      this.refreshInBackground()
    }
    return this.reading
  }

  /**
   * A refresh nobody waits for (the dashboard's Refresh, which must not stall Claude's and
   * ChatGPT's bars on a six-second agy run): it nudges `usage:limits-changed` when it lands.
   */
  refreshInBackground(): void {
    if (!this.available()) return
    this.refresh().catch((err) => logger.debug(LOG, `background read failed: ${err}`))
  }

  /** Drop the reading: agy changed, or signed in again (perhaps to another account). */
  forget(): void {
    this.generation++
    this.reading = null
    this.lastOkAt = 0
    this.coldKicked = false
  }

  private available(): boolean {
    if (this.installed() && !this.signedOut()) return true
    if (this.reading || this.coldKicked) this.forget()
    return false
  }

  private refresh(): Promise<AccountLimits | null> {
    if (this.inFlight) return this.inFlight
    if (this.lastOkAt > 0 && this.now() - this.lastOkAt < AGY_QUOTA_REFRESH_FLOOR_MS) {
      return Promise.resolve(this.reading)
    }
    const generation = this.generation
    this.inFlight = this.take(generation).finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async take(generation: number): Promise<AccountLimits | null> {
    const location = this.locate()
    if (!location) return null
    const parsed = await this.query(location)
    // Forgotten while agy ran: the answer may be the other account's, or another agy's.
    if (generation !== this.generation) return this.reading
    const account = agyUsageAccount()
    const label = account.accountLabel ?? this.ledgerLabel(account.accountKey) ?? 'Antigravity'
    const base = {
      accountKey: account.accountKey,
      label,
      vendorId: 'google',
      plan: account.accountLabel,
      source: 'local' as const
    }
    if (parsed.ok) {
      this.lastOkAt = this.now()
      this.reading = { ...base, windows: parsed.windows, observedAt: this.now(), state: 'ok' }
    } else {
      logger.warn(LOG, parsed.error)
      // A failed refresh is not evidence the last good reading is wrong: keep it, marked stale.
      this.reading = parsed.signedOut
        ? {
            ...base,
            windows: [],
            observedAt: this.now(),
            state: 'needs-sign-in',
            error: parsed.error
          }
        : this.reading && this.reading.windows.length > 0
          ? { ...this.reading, state: 'stale', error: parsed.error }
          : {
              ...base,
              windows: [],
              observedAt: this.now(),
              state: 'unavailable',
              error: parsed.error
            }
    }
    // Every landed read, changed or not: an open dashboard re-reads the cache (never agy).
    emitEvent('usage:limits-changed', [])
    return this.reading
  }

  private async query(location: AgyLocation): Promise<AgyUsageParse> {
    try {
      // `withoutAgyEnv`, as every agy spawn outside `AcpConnection` (no inherited
      // `ANTIGRAVITY_*`); a captured run replaces the environment rather than extending it.
      const composed = withLaunch(location.launch, AGY_QUOTA_ARGS, withoutAgyEnv(process.env))
      const result = await this.run(composed.command, composed.args, {
        timeoutMs: AGY_QUOTA_TIMEOUT_MS,
        env: composed.env,
        // The neutral folder every auxiliary agy runs in: no TCC prompt, no workspace config.
        cwd: PERSISTED_SESSIONS_DIR,
        maxStdoutBytes: STDOUT_CAP,
        // agy says why it failed on stderr (a sign-in it lacks, above all).
        captureStderr: true
      })
      if (result.timedOut) {
        return {
          ok: false,
          error: `agy usage did not answer within ${AGY_QUOTA_TIMEOUT_MS / 1000} s`,
          signedOut: false
        }
      }
      if (result.error !== undefined) {
        return { ok: false, error: `agy usage could not start: ${result.error}`, signedOut: false }
      }
      const parsed = parseAgyUsage(result.stdout)
      if (parsed.ok) return parsed
      const stderr = (result.stderr ?? '').trim().slice(0, 200)
      if (result.code !== 0 && stderr) {
        return {
          ok: false,
          error: `agy usage: ${stderr} (exit ${result.code})`,
          signedOut: SIGNED_OUT.test(stderr)
        }
      }
      return result.code !== 0
        ? { ...parsed, error: `${parsed.error} (exit ${result.code})` }
        : parsed
    } catch (err) {
      return {
        ok: false,
        error: `agy usage failed: ${err instanceof Error ? err.message : String(err)}`,
        signedOut: false
      }
    }
  }
}

/** The process-wide reader, forgotten when agy changes or signs in again. */
export const agyQuota = new AgyQuota()
onHarnessChanged((id) => {
  if (id === 'antigravity') agyQuota.forget()
})
onAgySignInResolved(() => agyQuota.forget())
