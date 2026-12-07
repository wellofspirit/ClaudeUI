/**
 * Antigravity's sign-in, as agy reports it (S6 Part D; ADR-021 "Trust the engine", ADR-124).
 * ClaudeUI reads, stores, passes and refreshes no agy credential: the state here is only what agy
 * answered, and the only agy data kept is the list of sign-in methods `initialize` advertises
 * (their names and types; never an `env`).
 *
 * - Observations, cheap, spawning nothing: a live session's `session/new` or `session/resume`
 *   answered (`noteAgySignedIn`); a `-32000` from a live session or an auxiliary job
 *   (`noteAgySignedOut`).
 * - The probe (`probeAgyAccount`): one `session/list` on the auxiliary process (`agy-aux.ts`).
 *   Signed out, agy answers every call `-32000 "Authentication required"` (P-A2, caps 114/129); a
 *   list leaves no conversation behind, where a `session/new` would (P-M2). It never sends
 *   `logout` or `authenticate`: the auxiliary job API cannot (m8).
 * - The cache (S6 fix round, review MAJOR 1: every auxiliary spawn starts all the user's MCP
 *   servers, P-X3, so a UI read must never become a spawn loop):
 *   - one probe in flight, shared by every caller; a generation an invalidation bumps, so a probe
 *     it overtook caches nothing;
 *   - signed in and signed out are both believed until something says otherwise: a live session
 *     or an auxiliary job reporting the other state, or an explicit re-check
 *     (`invalidateAgyProbe`). While agy is believed signed out nothing probes it, the model
 *     catalog included (`model-discovery.ts` reads `peekAgyAccount`);
 *   - a failure backs off exponentially (`agyBackoffMs`: 5 s, 10 s, … capped at 30 min), reset by
 *     an answer, a re-check or a harness change (`resetAgyProbeBackoff`);
 *   - no background re-probe, and an unknown answer never reads as signed out.
 * - `onAgySignInResolved` fires on each change from signed out to signed in, however observed:
 *   ADR-070 §2's one resolution signal (boot emits `provider:auth-resolved`).
 */
import { AcpRpcError } from '../acp/AcpConnection'
import { ACP_ERROR_CODES, type AcpAuthMethod } from '../acp/acp-protocol'
import { logger } from '../services/logger'
import { AGY_AUX_TIMEOUT_MS, AgyAuxError, agyAuxHost } from './agy-aux'
import { agyBinaryAvailable } from './agy-locate'

const LOG = 'AgyAccount'

/** The first failure's back-off; each further failure doubles it. */
export const AGY_PROBE_BACKOFF_BASE_MS = 5_000
/** The longest back-off (the session list's cap). */
export const AGY_PROBE_BACKOFF_MAX_MS = 30 * 60_000

/**
 * How long to wait after the `failures`-th consecutive failure before an auxiliary probe may
 * spawn again: 5 s × 2^(failures−1), capped at 30 min (0 for none). Shared with the catalog.
 */
export function agyBackoffMs(failures: number): number {
  if (failures <= 0) return 0
  return Math.min(
    AGY_PROBE_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 30),
    AGY_PROBE_BACKOFF_MAX_MS
  )
}

/** What agy said about the sign-in. */
export type AgyProbeResult =
  /** agy answered a session call: signed in. */
  | { kind: 'ok' }
  /** agy answered `-32000`: its text. */
  | { kind: 'signed-out'; message: string }
  /** No answer from agy (spawn, gate, timeout, crash): nothing is known. */
  | { kind: 'failed'; error: string }
  /** No agy: nothing was spawned. */
  | { kind: 'not-installed' }

/** A sign-in method agy advertises at `initialize`, as ClaudeUI keeps it (no `env`, no `_meta`). */
export interface AgyAuthMethodInfo {
  id: string
  name: string
  description?: string
  type?: string
  args?: string[]
}

let generation = 0
let cached: { result: AgyProbeResult; at: number } | null = null
/** Consecutive failed probes: the back-off grows with them. */
let failures = 0
let pending: Promise<AgyProbeResult> | null = null
/** agy said signed out, and has not said signed in since: the next sign-in resolves it. */
let signedOutSeen = false
let authMethods: AgyAuthMethodInfo[] = []
const resolvedListeners = new Set<() => void>()

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** True for agy's "sign in first" answer (`-32000`). */
export function isAgyAuthRequired(err: unknown): err is AcpRpcError {
  return err instanceof AcpRpcError && err.code === ACP_ERROR_CODES.authRequired
}

/** What a failed auxiliary job means for the sign-in. */
export function agyProbeResultOf(err: unknown): AgyProbeResult {
  if (isAgyAuthRequired(err)) {
    return { kind: 'signed-out', message: err.message || 'Authentication required' }
  }
  if (err instanceof AgyAuxError && err.kind === 'not-installed') return { kind: 'not-installed' }
  return { kind: 'failed', error: errorMessage(err) }
}

/** The cached answer, while it is still believed. */
function believed(now: number): AgyProbeResult | null {
  if (!cached) return null
  switch (cached.result.kind) {
    case 'ok':
    case 'signed-out':
      return cached.result
    case 'failed':
      return now - cached.at < agyBackoffMs(failures) ? cached.result : null
    case 'not-installed':
      return null
  }
}

function notifyResolved(): void {
  for (const listener of [...resolvedListeners]) {
    try {
      listener()
    } catch (err) {
      logger.warn(LOG, 'a sign-in resolution listener failed', err)
    }
  }
}

/** agy answered a session call: signed in. Fires the resolution after a sign-out. Spawns nothing. */
export function noteAgySignedIn(): void {
  cached = { result: { kind: 'ok' }, at: Date.now() }
  failures = 0
  if (!signedOutSeen) return
  signedOutSeen = false
  logger.info(LOG, 'Antigravity is signed in again')
  notifyResolved()
}

/** agy answered `-32000`: signed out, with agy's text. Spawns nothing. */
export function noteAgySignedOut(message: string): void {
  cached = {
    result: { kind: 'signed-out', message: message || 'Authentication required' },
    at: Date.now()
  }
  failures = 0
  signedOutSeen = true
}

/**
 * Subscribe to "agy is signed in again after it said signed out" (a live start, an auxiliary job
 * or the probe saw it). Once per transition. Returns the unsubscribe function.
 */
export function onAgySignInResolved(listener: () => void): () => void {
  resolvedListeners.add(listener)
  return () => {
    resolvedListeners.delete(listener)
  }
}

/** Keep the sign-in methods agy advertised at `initialize` (for the sign-in UI, S7). */
export function noteAgyAuthMethods(methods: readonly AcpAuthMethod[] | null | undefined): void {
  if (!Array.isArray(methods)) return
  const kept: AgyAuthMethodInfo[] = []
  for (const method of methods) {
    if (typeof method?.id !== 'string' || method.id === '') continue
    if (typeof method.name !== 'string') continue
    kept.push({
      id: method.id,
      name: method.name,
      ...(typeof method.description === 'string' ? { description: method.description } : {}),
      ...(typeof method.type === 'string' ? { type: method.type } : {}),
      ...(Array.isArray(method.args) && method.args.every((arg) => typeof arg === 'string')
        ? { args: [...method.args] }
        : {})
    })
  }
  authMethods = kept
}

/** The sign-in methods agy last advertised (empty before any agy has answered `initialize`). */
export function agyAuthMethods(): AgyAuthMethodInfo[] {
  return authMethods.map((method) => ({
    ...method,
    ...(method.args ? { args: [...method.args] } : {})
  }))
}

/** The last answer still believed, without asking agy (null: nothing known). */
export function peekAgyAccount(): AgyProbeResult | null {
  return believed(Date.now())
}

/**
 * Is agy signed in? The answer still believed (signed in, signed out, or a failure inside its
 * back-off), else one `session/list` on the auxiliary process, shared by concurrent callers. No
 * agy: `not-installed`, nothing spawned. A believed sign-out is asked again only after
 * {@link invalidateAgyProbe} (an explicit re-check).
 */
export function probeAgyAccount(): Promise<AgyProbeResult> {
  if (!agyBinaryAvailable()) return Promise.resolve({ kind: 'not-installed' })
  const hit = believed(Date.now())
  if (hit) return Promise.resolve(hit)
  if (pending) return pending
  const started = generation
  const probe = (async (): Promise<AgyProbeResult> => {
    let result: AgyProbeResult
    try {
      await agyAuxHost.run(
        async (api) => {
          noteAgyAuthMethods(api.init.authMethods)
          await api.listSessions()
        },
        { label: 'sign-in probe', timeoutMs: AGY_AUX_TIMEOUT_MS.probe }
      )
      result = { kind: 'ok' }
    } catch (err) {
      result = agyProbeResultOf(err)
      if (result.kind === 'failed') logger.debug(LOG, `sign-in probe failed: ${result.error}`)
    }
    // An invalidation overtook it: its answer is the caller's, never the cache's.
    if (started !== generation) return result
    if (result.kind === 'ok') noteAgySignedIn()
    else if (result.kind === 'signed-out') noteAgySignedOut(result.message)
    else if (result.kind === 'failed') {
      failures++
      cached = { result, at: Date.now() }
    } else cached = null
    return result
  })().finally(() => {
    if (pending === probe) pending = null
  })
  pending = probe
  return probe
}

/**
 * An explicit re-check ("Check again"): forget the answer, a believed sign-out included, and the
 * back-off; the next probe asks agy. A probe in flight caches nothing.
 */
export function invalidateAgyProbe(): void {
  generation++
  cached = null
  failures = 0
  pending = null
}

/**
 * The agy that runs changed (a harness change): a failure may not hold for the new one, so its
 * back-off starts again. A believed sign-in or sign-out stands (agy's sign-in is the keyring's).
 */
export function resetAgyProbeBackoff(): void {
  failures = 0
  if (cached?.result.kind === 'failed') cached = null
}

/** Test seam: back to a fresh process (listeners included). */
export function resetAgyProbeForTests(): void {
  invalidateAgyProbe()
  signedOutSeen = false
  authMethods = []
  resolvedListeners.clear()
}
