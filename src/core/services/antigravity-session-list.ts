/**
 * antigravity-session-list.ts
 *
 * The sidebar's Antigravity (agy) session list, and the cold load of one conversation's
 * transcript (S6 Parts A and B). Delete (Part C) lives in `antigravity-session-delete.ts` and
 * tells this module through {@link forgetAgySession}.
 *
 * Everything goes through agy's own ACP answers, in ClaudeUI's one auxiliary `agy acp` process
 * (`../antigravity/agy-aux.ts`: a deny-all gate, no turn ever, the neutral cwd). Nothing here
 * reads agy's files. The one file read: an image a replayed read showed, which agy stores no
 * bytes for, is read from the user's disk under `attachAgyReplayImages`' cold policy.
 *
 * The list. `session/list {}` is GLOBAL (every cwd; agy ignores the `cwd` filter, P-L1), so the
 * sidebar groups the rows by cwd as it does pi's and opencode's. It is served from the LAST
 * listing at once, never awaiting agy, and refreshed in the background, one refresh at a time
 * (concurrent triggers share it), at most every {@link REFRESH_MIN_INTERVAL_MS}, with an
 * exponential back-off after a failure. A refresh that changed the list tells its listeners (the
 * canonical directory refresh) once.
 *
 * When a refresh may START an agy process (S6 ruling P-X3: every spawn starts all the user's
 * global MCP servers, so spawns must be rare): for the process's first listing (at boot), on an
 * explicit refresh, on an interaction (the sidebar opened, the app focused) once the listing is
 * {@link STALE_LISTING_MS} old or ClaudeUI changed a conversation since, and on ClaudeUI's own
 * conversation-changed signal for a conversation the list has not seen. A turn's end in a
 * conversation already listed and still held by its live process only marks the list dirty
 * (review MAJOR 2); it is listed once that process has exited. Otherwise (the 30 s sidebar poll)
 * it reads the cache, and at most rides a reader that is already up (`rideOnly`: it can never
 * spawn one). A reader ended under a list job is tried again once.
 *
 * Signed out (`-32000`): the last listing stays, the refresh is not a failure (no back-off: the
 * error is not transient) and counts as a listing (no respawn per poll); the sign-in state is told
 * (`noteAgySignedOut`), and any answered list or load tells it agy is signed in (and a list keeps
 * the sign-in methods agy advertised, so the account probe needs no reader of its own). agy not
 * installed: the cache is dropped, [] is listed and nothing is spawned.
 *
 * The cold load. One auxiliary job: `session/load` in the neutral cwd (design review M5; the
 * conversation's real cwd comes from its list row), collecting that conversation's replay and
 * the `usage_update`/`session_info_update` agy sends right after its answer; never
 * `session/close` (it writes a hidden notice into a conversation with subagents, cap 132). The
 * replay is converted by `../antigravity/history.ts` through the live mapper, and the answer's
 * model catalog goes to model discovery. A read is kept a few minutes for the resume seed, other
 * clients' fills and a second click (review MAJOR 4); a conversation a live process holds is
 * answered from canonical state. Empty only when agy no longer has the conversation or it is
 * being deleted; every other failure throws with its reason (review MAJOR 3), so the click
 * shows it and Retry.
 */

import { AcpRpcError } from '../acp/AcpConnection'
import {
  ACP_ERROR_CODES,
  type AcpLoadSessionResponse,
  type AcpSessionInfo,
  type AcpSessionUpdate
} from '../acp/acp-protocol'
import {
  AGY_AUX_TIMEOUT_MS,
  AgyAuxError,
  agyAuxHost,
  type AgyAuxErrorKind,
  type AgyAuxHost,
  type AgyAuxJobApi
} from '../antigravity/agy-aux'
import { agyHolders, onAgyConversationChanged, settlesWithin } from '../antigravity/agy-activity'
import { assertAgyConversationId, isAgyConversationId } from '../antigravity/agy-ids'
import { agyBinaryAvailable } from '../antigravity/agy-locate'
import { noteAgyAuthMethods, noteAgySignedIn, noteAgySignedOut } from '../antigravity/agy-probe'
import { noteAgyCatalogFromSession } from '../antigravity/model-discovery'
import { AGY_ZERO_TOTALS, agyStatusLine } from '../antigravity/agy-status-line'
import { convertAgyReplay } from '../antigravity/history'
import { attachAgyReplayImages } from '../antigravity/agy-read-image'
import { getAgyConversationMeta, getSessionMeta } from './db'
import { isDispatchTargetSession } from './dispatch-target-ledger'
import { dispatchedCostEntriesFor } from './dispatched-cost-entries'
import { logger } from './logger'
import { PERSISTED_SESSIONS_DIR } from './persisted-sessions-dir'
import { samePath } from './worktree-root'
import { syncCore } from './sync-host'
import { cwdToProjectKey } from '../../shared/project-key'
import type { EngineHistoryLoad, SessionInfo } from '../../shared/types'
import path from 'node:path'

const LOG = 'AntigravitySessionList'

/** Least time between two refreshes of the list (an explicit one excepted). */
export const REFRESH_MIN_INTERVAL_MS = 20_000
/** An interaction may start agy only for a listing at least this old (P-X3: at most every 5 min). */
export const STALE_LISTING_MS = 5 * 60_000
/** The longest a failing refresh waits before the next try. */
export const MAX_BACKOFF_MS = 30 * 60_000
/** ACP paging guard: agy 1.5.22 sends no `nextCursor` (P-L1); a cursor is followed at most this far. */
export const MAX_LIST_PAGES = 20
/**
 * How long a deleted conversation stays out of the list (design review m12): longer than a
 * listing that began before the delete can take, and than a warm reader that listed it can live
 * (`AUX_LIFETIME_MS`), which may still answer from memory.
 */
export const TOMBSTONE_TTL_MS = 10 * 60_000
/** A cold load kept for reuse (the resume seed, other clients' fills, a second click): this long... */
export const LOAD_CACHE_TTL_MS = 5 * 60_000
/** ...and at most this many conversations, least recently used dropped first. */
export const LOAD_CACHE_MAX = 8
/** A live holder of a conversation that is being read: how long its exit is waited for. */
export const LIVE_EXIT_WAIT_MS = 3_000
/** After `session/load` answers: the quiet that ends the wait for its trailing updates. */
export const REPLAY_QUIET_MS = 250
/** ...and the most it waits for them (P-H4: they follow the answer by about 6 ms). */
export const REPLAY_TRAIL_MAX_MS = 1_000

/** What a cold load of a conversation throws when agy is signed out (S6 §3.4 edge 4). */
export const AGY_SIGN_IN_TO_READ = 'Antigravity needs you to sign in to read this conversation'
/** Why the list is not refreshed while agy is signed out. */
export const AGY_SIGN_IN_TO_LIST = 'Antigravity needs you to sign in to list its conversations'

/** What asked for a refresh. */
export type AgyListRefreshTrigger =
  /** The sidebar poll: the cache, or a reader already up; starts agy only for the first listing. */
  | 'background'
  /** The sidebar opened or the app came to the front: may start agy for a stale listing. */
  | 'interaction'
  /** ClaudeUI changed an agy conversation it has not listed, or one's live process ended: may start agy. */
  | 'changed'
  /** A user action needs the list now (a delete's lookup): may start agy; no throttle (the back-off holds). */
  | 'explicit'

/** The part of the auxiliary host this module uses (a test seam). */
type AuxHost = Pick<AgyAuxHost, 'run' | 'isWarm'>

// ── Rows ─────────────────────────────────────────────────────────────────────

/**
 * agy's `session/list` rows → the sidebar's SessionInfo[], newest first. A row is kept only with
 * a well-formed conversation id and an absolute cwd that is not ClaudeUI's own neutral folder
 * (the auxiliary process's probes run there).
 */
export function toAgySessionInfos(
  rows: readonly AcpSessionInfo[],
  platform: NodeJS.Platform = process.platform
): SessionInfo[] {
  const result: SessionInfo[] = []
  for (const row of rows) {
    if (!row || !isAgyConversationId(row.sessionId)) continue
    const cwd = typeof row.cwd === 'string' ? agyRowCwd(row.cwd, platform) : ''
    if (!cwd || !(platform === 'win32' ? path.win32 : path).isAbsolute(cwd)) continue
    if (isNeutralCwd(cwd) || isDispatchTargetSession(row.sessionId)) continue
    const updated = typeof row.updatedAt === 'string' ? Date.parse(row.updatedAt) : NaN
    const timestamp = Number.isFinite(updated) ? updated : 0
    result.push({
      sessionId: row.sessionId,
      cwd,
      projectKey: cwdToProjectKey(cwd),
      title: (typeof row.title === 'string' ? row.title.trim() : '') || 'Untitled',
      timestamp,
      lastActivityAt: timestamp,
      aiTitle: null,
      engineId: 'antigravity'
    })
  }
  result.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  return result
}

/**
 * agy on Windows answers a row's cwd as a URI path, `/C:/Users/me/ws`; the folder is
 * `C:\Users\me\ws`. Anything else is left as agy wrote it.
 */
export function agyRowCwd(cwd: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return cwd
  const m = /^[\\/]([A-Za-z]:[\\/].*)$/.exec(cwd)
  return m ? path.win32.normalize(m[1]) : cwd
}

function isNeutralCwd(cwd: string): boolean {
  try {
    return samePath(cwd, PERSISTED_SESSIONS_DIR)
  } catch {
    return false
  }
}

/** Every row of `session/list`, following a `nextCursor` (bounded, deduped by id). */
async function readAgyList(api: AgyAuxJobApi): Promise<AcpSessionInfo[]> {
  const rows: AcpSessionInfo[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const answer = await api.listSessions(cursor ? { cursor } : {})
    if (!answer || !Array.isArray(answer.sessions)) {
      throw new Error('agy answered session/list without a session list')
    }
    for (const row of answer.sessions) {
      if (!row || typeof row.sessionId !== 'string' || seen.has(row.sessionId)) continue
      seen.add(row.sessionId)
      rows.push(row)
    }
    const next = answer.nextCursor
    if (typeof next !== 'string' || next === '' || next === cursor) break
    cursor = next
  }
  return rows
}

// ── The cached listing ───────────────────────────────────────────────────────

let cache: { sessions: SessionInfo[]; at: number } | null = null
/** When agy last answered a listing (a list, or "signed out"); null: never in this process. */
let listedAt: number | null = null
let refreshing: Promise<SessionInfo[] | null> | null = null
/** The refresh in flight may not start agy (it rides a reader that is up, or reads nothing). */
let refreshingRideOnly = false
let lastAttemptAt = 0
let failures = 0
let backoffUntil = 0
/** Why the last refresh that reached for agy failed; null after an answer. */
let listProblem: string | null = null
/**
 * Conversation changes: every one seen (`changeGen`), the last one that may start agy to be listed
 * (`owedGen`), and the count the last listing began after (`listedGen`). Dirty: a change came after
 * the last listing (an interaction may start agy for it). Owed: a change that may start agy came
 * after it (a `changed` refresh, now or deferred, may start agy for it).
 */
let changeGen = 0
let owedGen = 0
let listedGen = 0
let deferredTimer: ReturnType<typeof setTimeout> | null = null
let unwatch: (() => void) | null = null
/** Conversations whose live process's exit is awaited, to list them once it has gone (MAJOR 2). */
const releaseWatched = new Set<string>()
/** Bumped by the test reset: a release awaited before it lists nothing. */
let epoch = 0
/** Deleted conversations kept out of the list, with when they were deleted (m12). */
const tombstones = new Map<string, number>()
const listeners = new Set<() => void>()
let hostOverride: AuxHost | null = null

function auxHost(): AuxHost {
  return hostOverride ?? agyAuxHost
}

function isDirty(): boolean {
  return changeGen !== listedGen
}

function isOwed(): boolean {
  return owedGen > listedGen
}

function listedRow(sessionId: string): SessionInfo | undefined {
  return cache?.sessions.find((session) => session.sessionId === sessionId)
}

/** Be told when the list changed. Returns the unsubscribe. */
export function onAgySessionListChanged(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/**
 * Replace the cached listing (read at `at`; its job began at `startedAt`) and tell the listeners
 * when it changed. Deleted conversations stay out: a listing that began before the delete may
 * still carry them.
 */
function publish(sessions: SessionInfo[], at: number, startedAt?: number): void {
  const visible = withoutTombstones(sessions, startedAt)
  const changed = JSON.stringify(cache?.sessions ?? []) !== JSON.stringify(visible)
  cache = { sessions: visible, at }
  if (!changed) return
  for (const cb of [...listeners]) {
    try {
      cb()
    } catch (err) {
      logger.warn(LOG, `list listener threw: ${String(err)}`)
    }
  }
}

function withoutTombstones(sessions: SessionInfo[], startedAt?: number): SessionInfo[] {
  if (tombstones.size === 0) return sessions
  const now = Date.now()
  const listed = new Set(sessions.map((s) => s.sessionId))
  for (const [id, deletedAt] of tombstones) {
    // Expired, or a listing that began after the delete no longer has it: retired.
    if (now - deletedAt >= TOMBSTONE_TTL_MS) tombstones.delete(id)
    else if (startedAt !== undefined && startedAt > deletedAt && !listed.has(id)) {
      tombstones.delete(id)
    }
  }
  return sessions.filter((s) => !tombstones.has(s.sessionId))
}

/** agy is gone: no rows, and the next listing (once it is back) is a first one. */
function forgetListing(): void {
  if (cache && cache.sessions.length > 0) publish([], Date.now())
  cache = null
  listedAt = null
  failures = 0
  backoffUntil = 0
}

/** ClaudeUI's own agy activity marks the list dirty (subscribed at first use; no timers held). */
function ensureWatching(): void {
  if (unwatch) return
  unwatch = onAgyConversationChanged((conversationId) => conversationChanged(conversationId))
}

/**
 * ClaudeUI changed an agy conversation (S6 review MAJOR 2, option a). Its cached transcript is
 * stale. A conversation the list already has and a live process holds (a turn ended in an open
 * session) is not worth an agy start: the list is only marked dirty and rides a reader that is
 * up; a real listing follows on the next interaction, an explicit refresh, or once that live
 * process has exited. Likewise a deleted one (its row already left). Anything else (a
 * conversation the list has not seen, an unnamed change) may start agy once.
 */
function conversationChanged(conversationId: string | undefined): void {
  changeGen++
  dropCachedLoads(conversationId)
  if (conversationId !== undefined && isAgyConversationId(conversationId)) {
    if (tombstones.has(conversationId)) {
      void refreshAgySessionList('background')
      return
    }
    if (listedRow(conversationId) && agyHolders(conversationId, ['live']).length > 0) {
      awaitLiveRelease(conversationId)
      void refreshAgySessionList('background')
      return
    }
  }
  owedGen = changeGen
  void refreshAgySessionList('changed')
}

/** List `conversationId`'s changes once every live process holding it has exited. */
function awaitLiveRelease(conversationId: string): void {
  if (releaseWatched.has(conversationId)) return
  const holders = agyHolders(conversationId, ['live'])
  if (holders.length === 0) return
  releaseWatched.add(conversationId)
  const at = epoch
  // `exited` never rejects (its contract), and each settles once its process is gone.
  void Promise.all(holders.map((holder) => holder.exited)).then(() => {
    if (at !== epoch) return
    releaseWatched.delete(conversationId)
    dropCachedLoads(conversationId)
    if (!isDirty()) return
    owedGen = changeGen
    void refreshAgySessionList('changed')
  })
}

/** A change that may start agy, held back by the throttle or back-off, runs when they allow. */
function scheduleDeferred(): void {
  if (deferredTimer || !isOwed()) return
  const now = Date.now()
  const at = Math.max(backoffUntil, lastAttemptAt + REFRESH_MIN_INTERVAL_MS)
  deferredTimer = setTimeout(
    () => {
      deferredTimer = null
      if (isOwed()) void refreshAgySessionList('changed')
    },
    Math.max(0, at - now)
  )
  deferredTimer.unref?.()
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isAgyError(err: unknown, code: number): err is AcpRpcError {
  return err instanceof AcpRpcError && err.code === code
}

function isAuxError(err: unknown, kind: AgyAuxErrorKind): err is AgyAuxError {
  return err instanceof AgyAuxError && err.kind === kind
}

/** agy answered "Authentication required": the sign-in state (Part D) is told; nothing spawns. */
function reportSignedOut(message: string): void {
  logger.debug(LOG, `agy is signed out: ${message}`)
  noteAgySignedOut(message)
}

/**
 * One list job. A reader ended under it (a harness change, a live start's eviction) is tried
 * again once at once on a new one, so a boot listing it hit is not left to the next poll (review
 * minor 2). The sign-in methods agy advertised are kept, and an answer means signed in: the
 * account probe then needs no reader of its own.
 */
async function runListJob(host: AuxHost, rideOnly: boolean): Promise<AcpSessionInfo[]> {
  const options = {
    label: 'list',
    timeoutMs: AGY_AUX_TIMEOUT_MS.list,
    ...(rideOnly ? { rideOnly: true } : {})
  }
  const job = async (api: AgyAuxJobApi): Promise<AcpSessionInfo[]> => {
    noteAgyAuthMethods(api.init?.authMethods)
    return readAgyList(api)
  }
  try {
    return await host.run(job, options)
  } catch (err) {
    if (!isAuxError(err, 'evicted')) throw err
    return host.run(job, options)
  }
}

/**
 * Refresh the cached listing (see the file header for when it may start agy). Resolves with the
 * new listing, or null when nothing was read (throttled, backing off, no reader to ride, not
 * installed, signed out, an error: the last listing stays).
 */
export function refreshAgySessionList(
  trigger: AgyListRefreshTrigger = 'background'
): Promise<SessionInfo[] | null> {
  ensureWatching()
  if (refreshing) {
    // An explicit refresh needs agy's answer: a ride-only one in flight may bring none.
    if (trigger === 'explicit' && refreshingRideOnly) {
      return refreshing.then(() => refreshAgySessionList('explicit'))
    }
    return refreshing
  }
  if (!agyBinaryAvailable()) {
    forgetListing()
    return Promise.resolve(null)
  }
  const now = Date.now()
  // The back-off holds every trigger; an explicit refresh skips only the throttle.
  if (
    now < backoffUntil ||
    (trigger !== 'explicit' && now - lastAttemptAt < REFRESH_MIN_INTERVAL_MS)
  ) {
    scheduleDeferred()
    return Promise.resolve(null)
  }
  const mayStart =
    trigger === 'explicit' ||
    listedAt === null ||
    (trigger === 'changed' && isOwed()) ||
    (trigger === 'interaction' && (isDirty() || now - listedAt >= STALE_LISTING_MS))
  const host = auxHost()
  if (!mayStart && !host.isWarm()) return Promise.resolve(null)
  lastAttemptAt = now
  const gen = changeGen
  refreshingRideOnly = !mayStart
  const run = (async (): Promise<SessionInfo[] | null> => {
    try {
      const rows = await runListJob(host, !mayStart)
      const sessions = toAgySessionInfos(rows)
      // agy answered a session call: signed in (clears an owed sign-in after a sign-out).
      noteAgySignedIn()
      failures = 0
      backoffUntil = 0
      listProblem = null
      listedAt = Date.now()
      listedGen = gen
      publish(sessions, listedAt, now)
      return sessions
    } catch (err) {
      listFailed(err, gen)
      return null
    }
  })()
  refreshing = run.finally(() => {
    refreshing = null
    scheduleDeferred()
  })
  return refreshing
}

function listFailed(err: unknown, gen: number): void {
  if (isAgyError(err, ACP_ERROR_CODES.authRequired)) {
    // Not transient, so no back-off; a listing all the same, so the poll does not respawn agy.
    listedAt = Date.now()
    listedGen = gen
    listProblem = AGY_SIGN_IN_TO_LIST
    reportSignedOut(err.message)
    return
  }
  if (err instanceof AgyAuxError) {
    if (err.kind === 'not-installed') {
      listProblem = null
      return forgetListing()
    }
    // The reader went away under a ride, was ended under the job twice, or ClaudeUI is stopping.
    if (err.kind === 'cold' || err.kind === 'evicted' || err.kind === 'stopped') return
  }
  listProblem = errorText(err)
  failures++
  backoffUntil = Date.now() + Math.min(REFRESH_MIN_INTERVAL_MS * 2 ** failures, MAX_BACKOFF_MS)
  const next = Math.round((backoffUntil - Date.now()) / 1000)
  const message = `Antigravity session list not refreshed (keeping the last one; next try in ${next} s): ${errorText(err)}`
  // A gate that cannot start is the user's to fix (m9): said where it can be seen.
  if (err instanceof AgyAuxError && err.kind === 'gate') logger.warn(LOG, message)
  else logger.debug(LOG, message)
}

/**
 * Why agy's conversations are not listed right now (a sign-in agy needs, a permission gate that
 * cannot start, a reader that failed), for a surface that shows it (S7's settings page); null
 * when the last listing answered. The sidebar itself shows the last listing.
 */
export function agySessionListProblem(): string | null {
  return listProblem
}

/**
 * The sidebar's list of ALL agy conversations (every cwd): the last listing, at once (never waits
 * for agy), with a refresh kicked in the background. `interaction`: the sidebar opened or the app
 * came to the front. [] until the first listing lands, and when agy is not installed.
 */
export async function listAgySessionsGlobal(
  options: { interaction?: boolean } = {}
): Promise<SessionInfo[]> {
  if (!agyBinaryAvailable()) {
    forgetListing()
    return []
  }
  void refreshAgySessionList(options.interaction ? 'interaction' : 'background')
  return cache?.sessions ?? []
}

/**
 * The listed row of `sessionId`, or undefined. `refreshOnMiss`: one explicit refresh first when
 * the cache lacks it (a delete's perimeter, design review m11; the back-off still holds). A
 * deleted one is never found.
 */
export async function findListedAgySession(
  sessionId: string,
  options: { refreshOnMiss?: boolean } = {}
): Promise<SessionInfo | undefined> {
  const find = (): SessionInfo | undefined =>
    tombstones.has(sessionId) ? undefined : listedRow(sessionId)
  if (find() || !options.refreshOnMiss) return find()
  await refreshAgySessionList('explicit')
  return find()
}

/**
 * Part C's hook: agy no longer has `sessionId` (a delete it accepted). The row leaves the list at
 * once and stays out for {@link TOMBSTONE_TTL_MS}, or until a listing begun after the delete no
 * longer carries it (design review m12). Its cached transcript goes too.
 */
export function forgetAgySession(sessionId: string): void {
  tombstones.set(sessionId, Date.now())
  dropCachedLoads(sessionId)
  if (cache) publish(cache.sessions, cache.at)
}

// ── The cold load ────────────────────────────────────────────────────────────

interface CachedLoad {
  load: EngineHistoryLoad
  /** The listed `updatedAt` when it was read (null: not listed then). */
  updatedAt: number | null
  at: number
}

/** Recent cold loads by conversation, least recently used first (review MAJOR 4). */
const loadCache = new Map<string, CachedLoad>()
/** Loads in flight by conversation: concurrent readers of one conversation share one job. */
const loadsInFlight = new Map<string, Promise<EngineHistoryLoad>>()
/** Bumped per conversation by a change, so a read it overtook is not cached. */
const loadGenerations = new Map<string, number>()
let allLoadsGeneration = 0

function loadGeneration(sessionId: string): string {
  return `${allLoadsGeneration}:${loadGenerations.get(sessionId) ?? 0}`
}

function dropCachedLoads(sessionId: string | undefined): void {
  if (sessionId === undefined) {
    allLoadsGeneration++
    loadCache.clear()
    return
  }
  loadGenerations.set(sessionId, (loadGenerations.get(sessionId) ?? 0) + 1)
  loadCache.delete(sessionId)
}

/** A caller's own copy: the cached arrays are never handed out to be changed. */
function copyLoad(load: EngineHistoryLoad): EngineHistoryLoad {
  return { ...load, messages: [...load.messages] }
}

/** The cached load of `sessionId` while it is fresh and agy still lists it as of the same time. */
function cachedLoad(sessionId: string): EngineHistoryLoad | undefined {
  const hit = loadCache.get(sessionId)
  if (!hit) return undefined
  const row = listedRow(sessionId)
  const updatedAt = row ? row.lastActivityAt : null
  if (Date.now() - hit.at >= LOAD_CACHE_TTL_MS || hit.updatedAt !== updatedAt) {
    loadCache.delete(sessionId)
    return undefined
  }
  // Least recently used goes first: a hit moves to the end.
  loadCache.delete(sessionId)
  loadCache.set(sessionId, hit)
  const load = copyLoad(hit.load)
  // Another ClaudeUI instance may have metered a prompt since this replay was cached.
  load.statusLine = coldStatusLine(sessionId, load.statusLine?.contextWindow ?? null)
  return load
}

function cacheLoad(sessionId: string, load: EngineHistoryLoad, updatedAt: number | null): void {
  loadCache.delete(sessionId)
  loadCache.set(sessionId, { load, updatedAt, at: Date.now() })
  while (loadCache.size > LOAD_CACHE_MAX) {
    const oldest = loadCache.keys().next().value
    if (oldest === undefined) break
    loadCache.delete(oldest)
  }
}

/**
 * The transcript canonical state holds for a conversation a live process has: the session's seeded
 * copy (its routing id is the conversation's once the engine reported it). Undefined when canonical
 * has none, or has not been seeded.
 */
function canonicalCopy(sessionId: string): EngineHistoryLoad | undefined {
  const sessions = syncCore.getCanonicalState().sessions
  const entry =
    sessions[sessionId] ??
    Object.values(sessions).find((session) => session.status?.sessionId === sessionId)
  if (!entry?.seeded) return undefined
  return {
    messages: [...entry.messages],
    statusLine: entry.statusLine,
    lastModel: null,
    lastReasoning: null,
    ...(entry.taskNotifications.length > 0
      ? { taskNotifications: [...entry.taskNotifications] }
      : {})
  }
}

/**
 * One `session/load` of `sessionId`: the conversation's updates (its replay, then the trailing
 * `usage_update`/`session_info_update`), in arrival order, and agy's answer. No close (S6 ruling):
 * the conversation stays loaded in the reader until it ends (linger, eviction).
 */
async function readAgyReplay(
  api: AgyAuxJobApi,
  sessionId: string
): Promise<{ updates: AcpSessionUpdate[]; answer: AcpLoadSessionResponse }> {
  const updates: AcpSessionUpdate[] = []
  let sawUsage = false
  let sawInfo = false
  let nudge: (() => void) | null = null
  api.onSessionUpdate((id, update) => {
    if (id !== sessionId) return
    updates.push(update)
    if (update.sessionUpdate === 'usage_update') sawUsage = true
    if (update.sessionUpdate === 'session_info_update') sawInfo = true
    nudge?.()
  })
  const answer = await api.loadSession(sessionId)
  // agy answers once the replay is out (1.5.14+); the context and the title follow the answer.
  await new Promise<void>((resolve) => {
    let quiet: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      clearTimeout(quiet)
      clearTimeout(cap)
      nudge = null
      resolve()
    }
    const cap = setTimeout(finish, REPLAY_TRAIL_MAX_MS)
    const rearm = (): void => {
      if (sawUsage && sawInfo) return finish()
      clearTimeout(quiet)
      quiet = setTimeout(finish, REPLAY_QUIET_MS)
    }
    nudge = rearm
    rearm()
  })
  return { updates, answer }
}

/**
 * Load an agy conversation's transcript and status line (read-only), so the chat view paints it
 * on a sidebar click, and a resumed session's canonical seed and every other client's fill have it.
 *
 *  - A live process holds the conversation: canonical's copy (review MAJOR 4), else a cached
 *    read; a holder that is only exiting is waited for briefly; otherwise it throws.
 *  - A recent read of the same conversation, unchanged since and listed as of the same
 *    `updatedAt`, is reused (no agy start); concurrent reads share one job.
 *  - Otherwise one auxiliary `session/load`, tried again once if its reader was ended under it.
 *
 * Empty only when agy no longer has the conversation (`-32002`) or it is being deleted. Every
 * other failure throws with a reason a person can act on (review MAJOR 3): a malformed id, a
 * sign-in agy needs ({@link AGY_SIGN_IN_TO_READ}), a gate that cannot start, a reader that failed.
 */
export async function loadAntigravitySessionHistory(sessionId: string): Promise<EngineHistoryLoad> {
  assertAgyConversationId(sessionId)
  ensureWatching()
  return withRecordedConfig(sessionId, await loadHistory(sessionId))
}

async function loadHistory(sessionId: string): Promise<EngineHistoryLoad> {
  if (agyHolders(sessionId, ['live']).length > 0) return fromLiveHolder(sessionId)
  const hit = cachedLoad(sessionId)
  if (hit) return hit
  let shared = loadsInFlight.get(sessionId)
  if (!shared) {
    const read = readThroughReader(sessionId).finally(() => {
      if (loadsInFlight.get(sessionId) === read) loadsInFlight.delete(sessionId)
    })
    loadsInFlight.set(sessionId, read)
    shared = read
  }
  return copyLoad(await shared)
}

/**
 * The model and level the conversation last ran on in ClaudeUI (`session_meta`, under the routing
 * id a reopen uses: the conversation's own), as the load's seed: agy's load answers its defaults,
 * not the conversation's (P-H3). Read at answer time, not kept with a cached read. A conversation
 * never run in ClaudeUI has no row and keeps agy's defaults (none sent). Best-effort.
 */
function withRecordedConfig(sessionId: string, load: EngineHistoryLoad): EngineHistoryLoad {
  let meta: ReturnType<typeof getSessionMeta>
  try {
    meta = getSessionMeta(sessionId)
  } catch (err) {
    logger.warn(LOG, `could not read the recorded model of ${sessionId}: ${errorText(err)}`)
    return load
  }
  if (meta?.engineId !== 'antigravity' || !meta.model) return load
  return {
    ...load,
    lastModel: meta.model,
    lastReasoning: meta.effort ? { effort: meta.effort } : null
  }
}

async function fromLiveHolder(sessionId: string, waited = false): Promise<EngineHistoryLoad> {
  const held = canonicalCopy(sessionId) ?? cachedLoad(sessionId)
  if (held) return held
  // A session just closed: its process ends within moments, and then agy can be asked.
  const holders = agyHolders(sessionId, ['live'])
  if (
    !waited &&
    (holders.length === 0 ||
      (await settlesWithin(Promise.all(holders.map((h) => h.exited)), LIVE_EXIT_WAIT_MS)))
  ) {
    return copyLoad(await readThroughReader(sessionId, true))
  }
  throw new Error(
    `Antigravity conversation ${sessionId} is open in a live session that has no transcript to show yet`
  )
}

async function readThroughReader(sessionId: string, afterLive = false): Promise<EngineHistoryLoad> {
  const row = listedRow(sessionId)
  const updatedAt = row ? row.lastActivityAt : null
  const generation = loadGeneration(sessionId)
  const job = (api: AgyAuxJobApi): ReturnType<typeof readAgyReplay> => readAgyReplay(api, sessionId)
  const options = { label: `load ${sessionId}`, timeoutMs: AGY_AUX_TIMEOUT_MS.load }
  let read: Awaited<ReturnType<typeof readAgyReplay>>
  try {
    try {
      read = await auxHost().run(job, options)
    } catch (err) {
      // Its reader was ended under it (a harness change, a live start of another conversation it
      // held): a new reader can serve it.
      if (!isAuxError(err, 'evicted')) throw err
      read = await auxHost().run(job, options)
    }
  } catch (err) {
    if (isAuxError(err, 'held-live') && !afterLive) return fromLiveHolder(sessionId, true)
    return loadFailed(sessionId, err)
  }
  noteAgySignedIn()
  // The answer carries the account's catalog, as `session/new` does (review minor 4).
  noteAgyCatalogFromSession(read.answer)
  const baseTimestamp = updatedAt !== null && updatedAt > 0 ? updatedAt : Date.now()
  const converted = convertAgyReplay(read.updates, { baseTimestamp })
  const { context } = converted
  // agy stores no image bytes: an image read's file is read again now, under the cold policy
  // (any path for a conversation ClaudeUI ran, else only inside its working folder).
  const messages = await attachAgyReplayImages(read.updates, converted.messages, {
    ranHere: ranHere(sessionId),
    cwd: row?.cwd ?? null
  })
  const statusLine = coldStatusLine(sessionId, context)
  // The load reports agy's default model, not the conversation's (the model-switch bug): no seed.
  const load: EngineHistoryLoad = { messages, statusLine, lastModel: null, lastReasoning: null }
  // A change that came while it read (a turn's end, a delete) makes it stale: not kept.
  if (loadGeneration(sessionId) === generation) cacheLoad(sessionId, load, updatedAt)
  return load
}

/** ClaudeUI ran this conversation (its interactive sessions write the meta row; a TUI one has none). */
function ranHere(sessionId: string): boolean {
  try {
    return getAgyConversationMeta(sessionId) !== undefined
  } catch {
    return false
  }
}

/** agy replays the context meter but not usage. A new routing id still owns the same totals;
 * a TUI conversation has no recorded counts. */
function coldStatusLine(
  sessionId: string,
  context: { used: number; size: number } | null
): EngineHistoryLoad['statusLine'] {
  const meta = getAgyConversationMeta(sessionId)
  return context || meta
    ? agyStatusLine(context ?? { used: 0, size: 0 }, meta?.totals ?? AGY_ZERO_TOTALS, {
        modelCosts: dispatchedCostEntriesFor(sessionId)
      })
    : null
}

function loadFailed(sessionId: string, err: unknown): EngineHistoryLoad {
  if (isAgyError(err, ACP_ERROR_CODES.resourceNotFound)) {
    // agy no longer has it (or it is another app's, 1.5.20+): the row was a ghost.
    if (cache) {
      publish(
        cache.sessions.filter((session) => session.sessionId !== sessionId),
        cache.at
      )
    }
    logger.debug(LOG, `loadAntigravitySessionHistory(${sessionId}): agy has no such conversation`)
    return { messages: [], statusLine: null }
  }
  if (isAuxError(err, 'deleting')) return { messages: [], statusLine: null }
  if (isAgyError(err, ACP_ERROR_CODES.authRequired)) {
    reportSignedOut(err.message)
    throw new Error(AGY_SIGN_IN_TO_READ)
  }
  logger.debug(LOG, `loadAntigravitySessionHistory(${sessionId}) failed: ${errorText(err)}`)
  // The host's own words (a gate that cannot start, a reader that stopped or timed out, agy not
  // found) are already about Antigravity; anything else says whose read failed.
  if (err instanceof AgyAuxError) throw new Error(err.message)
  throw new Error(`Antigravity could not read this conversation: ${errorText(err)}`)
}

// ── Test seams ───────────────────────────────────────────────────────────────

/** Test seam: run jobs on `host` instead of the process-wide reader (null restores it). */
export function __setAgyAuxHostForTests(host: AuxHost | null): void {
  hostOverride = host
}

/** Test seam: let the next refresh run now (the throttle forgotten, nothing else). */
export function __resetAgySessionListThrottleForTests(): void {
  lastAttemptAt = 0
}

/**
 * Test seam: forget the listing, the throttle, the back-off, the tombstones, the cached loads and
 * the listeners.
 */
export function __resetAgySessionListForTests(): void {
  cache = null
  listedAt = null
  refreshing = null
  refreshingRideOnly = false
  lastAttemptAt = 0
  failures = 0
  backoffUntil = 0
  listProblem = null
  changeGen = 0
  owedGen = 0
  listedGen = 0
  if (deferredTimer) clearTimeout(deferredTimer)
  deferredTimer = null
  unwatch?.()
  unwatch = null
  epoch++
  releaseWatched.clear()
  tombstones.clear()
  listeners.clear()
  hostOverride = null
  loadCache.clear()
  loadsInFlight.clear()
  loadGenerations.clear()
  allLoadsGeneration = 0
}
