/**
 * Antigravity's persisted-session delete (ADR-025, Critical: it deletes user files). agy has no
 * ACP delete, so the conversation goes through agy's own `agy conversations clean`, and then
 * ClaudeUI removes the `brain/<id>/` folders `clean` leaves behind (P-D3: the plaintext transcript
 * and the agent's scratch), each only once agy has dropped that conversation's database.
 *
 * `deleteAntigravitySession(id)` resolves `true` when agy no longer has the conversation, `false`
 * when it still does (the session survives: its meta row and X-Agents stay), and throws on a
 * refusal. The steps (S6 spec §4 as the design and implementation reviews amended it; the review
 * item in brackets):
 *
 *  1. The id is an exact lowercase uuid [§4.2]. `clean` runs only on an id of agy's OWN listing
 *     (`findListedAgySession`, one explicit refresh on a miss) [m11, Part C review MJ1]: ClaudeUI's
 *     meta row is client-writable, so it never admits an id to `clean`. An id a listing made now
 *     lacks but ClaudeUI opened (its meta row) is a ghost when its `.db` is absent (step G), and
 *     refused (throw, nothing touched) when it exists: a hidden conversation or a subagent.
 *     Neither listed nor opened: throw. When no listing can be made now (agy not installed,
 *     signed out, the list backing off, a gate that cannot start), nothing is refused on the
 *     strength of a listing that does not exist: the delete answers `false` with that reason,
 *     except a ghost, which never needed the listing (re-check NM1). All before the queue.
 *  2. Everything below runs one delete at a time, process-wide [§4.4]; a `clean` that never
 *     closed after its kill holds the next one back, bounded [m10]. Private HOMEs a crash left
 *     behind are swept first (review mi4).
 *  3. One `agyDataDirs()` snapshot for the whole delete [nit]; no agy → `false`.
 *  4. The delete lock on the id for the whole span, so neither a cold load nor a live resume can
 *     take it back meanwhile; then every ClaudeUI process holding it is ended (stdin EOF, SIGKILL
 *     after a grace) and waited for, to a real exit, ≤ 10 s, else `false` [M1, M4, P-D7].
 *  5. Under the data-folder override, a private HOME whose `.gemini` links to the snapshot's folder
 *     [M3]; without it, agy's `$HOME/.gemini` must be the snapshot's.
 *  6. A dry run, as a preview [M2]: agy must name `id` as its one main conversation; "not found"
 *     with the database absent finishes an earlier delete's cleanup [m1] (present: the data
 *     folders disagree → `false`); a named subagent that is a visible root (listed, opened, or
 *     live) means agy's idea of children diverged → `false`. The database must exist now [m3].
 *  7. Every subagent the preview names (each row, exact or not) is locked and its ClaudeUI holders
 *     ended as in 4 (review mi1, mi2); then no other process may have the root's or a named
 *     subagent's `.db` open (`lsof`, else `/proc`) → `false`, "close it there first". A check that
 *     ran and gave no answer → `false` (review mi3); none possible at all → go on, logged [P-D10].
 *  8. `clean --yes <id>`. Accepted iff the database was there before and is gone now, whatever agy
 *     answered; exit 0 with the database still there → the folders disagree → `false` [m2].
 *  9. The brain folders: the root's, and the subagents' only when the real run's table is exact
 *     and names the same set as the preview [M2]; each only while `conversations/` is a real
 *     directory and that id's `.db` is absent (`lstat`, only ENOENT counts) [m3], through
 *     `removeAgyBrainDir`'s containment [§4.5, m5, m6]. A leftover is logged, not returned.
 * 10. The row leaves the list at once and its tombstone keeps a listing that was already running
 *     from bringing it back (`forgetAgySession`) [m12]; the list is told it changed.
 *  G. A ghost (opened, unlisted, no `.db`): steps 2–4, the `.db` checked again once its holders
 *     are gone, then agy must confirm it has no such conversation (`clean --dry-run`, under the
 *     same isolation, its exact "not found"; anything else, or no agy, → `false`: re-check NM2),
 *     then its orphan brain (step 9's rules) and step 10. agy never deletes anything here.
 */
import * as fs from 'node:fs'
import path from 'node:path'
import {
  agyHolders,
  beginAgyDelete,
  noteAgyConversationChanged,
  quiesceAgyConversation,
  settlesWithin
} from '../antigravity/agy-activity'
import { removeAgyBrainDir } from '../antigravity/agy-brain'
import { isAgyConversationId } from '../antigravity/agy-ids'
import {
  AGY_CLEAN_CLOSE_WAIT_MS,
  findFileHolders,
  isCleanNotFound,
  openAgyCleanHome,
  parseAgyCleanOutput,
  previewNamesOnly,
  runAgyClean,
  structuralChildren,
  sweepStaleAgyCleanHomes,
  type AgyCleanHome,
  type AgyCleanMode,
  type AgyCleanTarget,
  type AgyFileHolders,
  type BoundedRun
} from '../antigravity/agy-conversations-cli'
import { agyDataDirs, type AgyDataDirs } from '../antigravity/agy-data-dirs'
import { locateAgy, type AgyLocation } from '../antigravity/agy-locate'
import type { HarnessLaunch } from '../../shared/harness-types'
import {
  agySessionListProblem,
  findListedAgySession,
  forgetAgySession,
  refreshAgySessionList
} from './antigravity-session-list'
import { deleteAgyConversationMeta, getSessionMeta } from './db'
import { logger } from './logger'
import { PERSISTED_SESSIONS_DIR } from './persisted-sessions-dir'
import { errorCode } from './worktree-fs'

const LOG = 'AntigravityDelete'

/** Test seams; production passes none. */
export interface AgyDeleteDeps {
  dataDirs?: () => AgyDataDirs
  locate?: () => AgyLocation | null
  runClean?: (
    launch: HarnessLaunch,
    id: string,
    mode: AgyCleanMode,
    target: AgyCleanTarget
  ) => Promise<BoundedRun>
  /** Where private HOMEs are made and swept (default `~/.claude/ui/agy-clean-home`). */
  homeBase?: string
  fileHolders?: (file: string) => Promise<AgyFileHolders>
  /** A straggling `clean` (never closed after its kill) is waited for this long. */
  closeWaitMs?: number
  /** The quiesce's bound on a holder's exit (default 10 s, M1). */
  exitWaitMs?: number
}

/**
 * How ClaudeUI knows the conversation: agy lists it; only ClaudeUI's own meta row has it
 * (`unavailable`: why no listing could be made now, or null when one was and lacks it); or
 * neither, with no listing to say so.
 */
type Admission =
  | { kind: 'listed' }
  | { kind: 'opened'; unavailable: string | null }
  | { kind: 'unavailable'; reason: string }

let queue: Promise<unknown> = Promise.resolve()
/** A `clean` whose process had not closed when its run answered (m10). */
let straggler: Promise<void> | null = null

/** Test seam: forget the queue and any straggler. */
export function resetAgyDeleteForTests(): void {
  queue = Promise.resolve()
  straggler = null
}

/** Delete one agy conversation (see the module comment). */
export async function deleteAntigravitySession(
  sessionId: string,
  deps: AgyDeleteDeps = {}
): Promise<boolean> {
  if (!isAgyConversationId(sessionId)) {
    throw new Error(`Invalid Antigravity conversation id: ${JSON.stringify(sessionId)}`)
  }
  const admission = await admit(sessionId, deps)
  if (admission.kind === 'unavailable') {
    logger.warn(LOG, `${unavailableMessage(admission.reason)}: ${sessionId} not deleted`)
    return false
  }
  const run = queue.then(
    () => deleteNow(sessionId, admission, deps),
    () => deleteNow(sessionId, admission, deps)
  )
  queue = run.catch(() => undefined)
  return run
}

/**
 * Step 1 (m11, MJ1): nothing the client sends is trusted as a boundary (ADR-112 "Inventory").
 * agy's own listing admits an id to `clean`; ClaudeUI's meta row (which a client can write)
 * admits it only to the ghost path.
 */
async function admit(id: string, deps: AgyDeleteDeps): Promise<Admission> {
  if (await findListedAgySession(id)) return { kind: 'listed' }
  const rows = await refreshAgySessionList('explicit')
  if (rows !== null && (await findListedAgySession(id))) return { kind: 'listed' }
  // NM1: a refresh that read nothing is no evidence that agy lacks the id.
  const unavailable = rows === null ? listUnavailableReason(deps) : null
  if (getSessionMeta(id)?.engineId === 'antigravity') return { kind: 'opened', unavailable }
  if (unavailable !== null) return { kind: 'unavailable', reason: unavailable }
  throw new Error(
    `Refusing to delete Antigravity conversation ${id}: ClaudeUI neither lists it nor opened it`
  )
}

/** Why no listing could be made now (Part A's own account of its last attempt, or no agy). */
function listUnavailableReason(deps: AgyDeleteDeps): string {
  if (!(deps.locate ?? locateAgy)()) return 'agy is not installed'
  return agySessionListProblem() ?? 'no listing could be made just now; retry'
}

function unavailableMessage(reason: string): string {
  return `Antigravity's conversation list is unavailable: ${reason}`
}

/** A conversation the user can see as its own row: never a subagent to delete with another. */
async function isVisibleRoot(id: string): Promise<boolean> {
  return (
    getSessionMeta(id) !== undefined ||
    agyHolders(id, ['live']).length > 0 ||
    (await findListedAgySession(id)) !== undefined
  )
}

type DbState = 'present' | 'absent' | 'unknown'

/** `conversations/<id>.db`, by `lstat`: only ENOENT is absent (a dangling link is present, m3). */
async function dbState(dirs: AgyDataDirs, id: string): Promise<DbState> {
  try {
    await fs.promises.lstat(dbPath(dirs, id))
    return 'present'
  } catch (err) {
    return errorCode(err) === 'ENOENT' ? 'absent' : 'unknown'
  }
}

function dbPath(dirs: AgyDataDirs, id: string): string {
  return path.join(dirs.conversationsDir, `${id}.db`)
}

/**
 * Steps 4 and 7: end every ClaudeUI process holding `id` the way an agy process ends (stdin EOF,
 * SIGKILL of its tree after a grace; `quiesceAgyConversation`) and wait for real exits, bounded.
 */
function endClaudeUiHolders(id: string, deps: AgyDeleteDeps): Promise<boolean> {
  return quiesceAgyConversation(
    id,
    deps.exitWaitMs !== undefined ? { timeoutMs: deps.exitWaitMs } : {}
  )
}

function describeRun(run: BoundedRun): string {
  if (run.error) return run.error
  const why = run.timedOut ? 'timed out' : `exit ${run.code ?? run.signal}`
  const said = run.stderr.trim().split('\n').slice(-3).join(' / ')
  return said ? `${why}: ${said}` : why
}

async function deleteNow(id: string, admission: Admission, deps: AgyDeleteDeps): Promise<boolean> {
  const closeWaitMs = deps.closeWaitMs ?? AGY_CLEAN_CLOSE_WAIT_MS
  if (straggler) {
    if (!(await settlesWithin(straggler, closeWaitMs))) {
      logger.error(LOG, `an earlier agy conversations clean is still running: ${id} not deleted`)
      return false
    }
    straggler = null
  }
  await sweepStaleAgyCleanHomes(deps.homeBase)

  let dirs: AgyDataDirs
  try {
    dirs = (deps.dataDirs ?? agyDataDirs)()
  } catch (err) {
    logger.warn(LOG, `no Antigravity data folder: ${id} not deleted`, err)
    return false
  }
  if (admission.kind === 'opened') return deleteGhost(id, dirs, admission.unavailable, deps)

  const location = (deps.locate ?? locateAgy)()
  if (!location) {
    logger.info(LOG, `agy is not installed: ${id} not deleted`)
    return false
  }

  const releases = [beginAgyDelete(id)]
  let runner: CleanRunner | null = null
  try {
    if (!(await endClaudeUiHolders(id, deps))) {
      logger.warn(LOG, `an agy process holding ${id} did not exit: not deleted`)
      return false
    }
    const before = await dbState(dirs, id)

    runner = await openCleanRunner(id, dirs, location, deps)
    if (!runner) return false
    const clean = runner.clean

    // 6. The preview.
    const preview = await clean('dry-run')
    if (isCleanNotFound(preview, id)) {
      if (before !== 'absent') {
        logger.error(
          LOG,
          `agy has no conversation ${id}, but ${dbPath(dirs, id)} is there (${before}): agy and ClaudeUI disagree on the data folder; not deleted`
        )
        return false
      }
      // m1: agy has nothing (a terminal clean, or an earlier delete stopped before its cleanup).
      await removeBrainFolders(dirs, [id])
      return finish(id)
    }
    if (preview.code !== 0 || preview.error || preview.timedOut) {
      logger.warn(LOG, `agy conversations clean --dry-run ${id} failed (${describeRun(preview)})`)
      return false
    }
    const previewOut = parseAgyCleanOutput(preview.stdout)
    if (!previewNamesOnly(previewOut, id)) {
      logger.warn(
        LOG,
        `agy's preview for ${id} does not name it alone (main rows: ${previewOut.mains.join(', ') || 'none'}): not deleted`
      )
      return false
    }
    if (before !== 'present') {
      logger.error(
        LOG,
        `agy has conversation ${id}, but ${dbPath(dirs, id)} is ${before}: agy and ClaudeUI disagree on the data folder; not deleted`
      )
      return false
    }
    // Every subagent row, exact table or not: a forged one can only make the delete refuse.
    const named = [...new Set(previewOut.children)].filter((child) => child !== id)
    const visible: string[] = []
    for (const child of named) if (await isVisibleRoot(child)) visible.push(child)
    if (visible.length > 0) {
      logger.warn(
        LOG,
        `agy would delete ${visible.join(', ')} with ${id} as subagents, but they are conversations of their own: not deleted`
      )
      return false
    }

    // 7. Nothing else may have any of them open.
    for (const child of named) {
      try {
        releases.push(beginAgyDelete(child))
      } catch (err) {
        logger.warn(LOG, `subagent ${child} of ${id} is being deleted already: not deleted`, err)
        return false
      }
      if (!(await endClaudeUiHolders(child, deps))) {
        logger.warn(
          LOG,
          `an agy process holding subagent ${child} of ${id} did not exit: not deleted`
        )
        return false
      }
    }
    for (const cid of [id, ...named]) {
      const holders = await (deps.fileHolders ?? findFileHolders)(dbPath(dirs, cid))
      if (holders.state === 'held') {
        logger.warn(
          LOG,
          `${id} not deleted: open in another Antigravity window (process ${holders.pids.join(', ')}); close it there first`
        )
        return false
      }
      if (holders.state === 'failed') {
        logger.warn(
          LOG,
          `${id} not deleted: could not check who else has ${cid} open (${holders.reason})`
        )
        return false
      }
      if (holders.state === 'unknown') {
        logger.info(LOG, `no way to check who else has ${cid} open (${holders.reason}); deleting`)
      }
    }

    // 8. The delete, reconciled against the files (m2).
    const result = await clean('yes')
    const after = await dbState(dirs, id)
    if (after !== 'absent') {
      if (result.code === 0) {
        logger.error(
          LOG,
          `agy reported ${id} deleted, but ${dbPath(dirs, id)} is still there (${after}): agy and ClaudeUI disagree on the data folder`
        )
      } else {
        logger.warn(LOG, `agy conversations clean --yes ${id} failed (${describeRun(result)})`)
      }
      return false
    }
    if (result.code !== 0) {
      logger.warn(
        LOG,
        `agy conversations clean --yes ${id} did not finish cleanly (${describeRun(result)}), but its database is gone: deleted`
      )
    }

    // 9. The brain folders: subagents only when both tables name them exactly.
    const previewChildren = structuralChildren(previewOut, id, 'dry-run')
    const realChildren =
      result.code === 0 ? structuralChildren(parseAgyCleanOutput(result.stdout), id, 'yes') : null
    const exact = sameIds(previewChildren, realChildren)
    const children = exact ? (realChildren ?? []) : []
    const expected =
      previewChildren === null || previewChildren.length > 0 || (realChildren?.length ?? 0) > 0
    if (!exact && expected) {
      logger.warn(
        LOG,
        `the subagents agy deleted with ${id} could not be named exactly: their brain folders are left`
      )
    }
    await removeBrainFolders(dirs, [id, ...children])
    return finish(id)
  } finally {
    for (const release of releases) release()
    await runner?.dispose()
  }
}

interface CleanRunner {
  clean(mode: AgyCleanMode): Promise<BoundedRun>
  dispose(): Promise<void>
}

/**
 * Step 5: `clean` for `id` against the delete's snapshot, under the private HOME when the data
 * folder is overridden. Null (logged) when that HOME cannot be made. A run that never closed
 * becomes the straggler (m10).
 */
async function openCleanRunner(
  id: string,
  dirs: AgyDataDirs,
  location: AgyLocation,
  deps: AgyDeleteDeps
): Promise<CleanRunner | null> {
  let home: AgyCleanHome | null = null
  if (dirs.passGeminiDir) {
    try {
      home = await openAgyCleanHome(dirs.geminiDir, deps.homeBase)
    } catch (err) {
      logger.warn(LOG, `could not prepare agy's private HOME: ${id} not deleted`, err)
      return null
    }
  }
  const target: AgyCleanTarget = {
    geminiDir: dirs.geminiDir,
    ...(home ? { home: home.home } : {})
  }
  return {
    clean: async (mode) => {
      const run = await (
        deps.runClean ??
        ((launch, cid, m, t) => runAgyClean(launch, cid, m, t, { cwd: PERSISTED_SESSIONS_DIR }))
      )(location.launch, id, mode, target)
      if (!run.closed) straggler = run.done
      return run
    },
    dispose: async () => {
      await home?.dispose()
    }
  }
}

/**
 * Step G: ClaudeUI opened `id`; a listing made now lacks it, or none could be made
 * (`unavailable`). With no `.db` it is a ghost: once agy confirms it has no such conversation,
 * its orphan brain goes. With a `.db` it is a conversation agy hides (one never prompted) or a
 * subagent: refused, nothing touched; or, with no listing to say so, `false` with the reason.
 */
async function deleteGhost(
  id: string,
  dirs: AgyDataDirs,
  unavailable: string | null,
  deps: AgyDeleteDeps
): Promise<boolean> {
  const hasDatabase = (): boolean | never => {
    if (unavailable === null) {
      throw new Error(
        `Antigravity conversation ${id} is not one ClaudeUI can delete: agy does not list it, and it still has its database`
      )
    }
    logger.warn(LOG, `${unavailableMessage(unavailable)}: ${id} not deleted`)
    return false
  }
  const first = await dbState(dirs, id)
  if (first === 'present') return hasDatabase()
  if (first === 'unknown') {
    logger.warn(LOG, `could not read ${dbPath(dirs, id)}: ${id} not deleted`)
    return false
  }
  const release = beginAgyDelete(id)
  let runner: CleanRunner | null = null
  try {
    if (!(await endClaudeUiHolders(id, deps))) {
      logger.warn(LOG, `an agy process holding ${id} did not exit: not deleted`)
      return false
    }
    // Its holders are gone: the database must still be absent (none was written meanwhile).
    const again = await dbState(dirs, id)
    if (again === 'present') return hasDatabase()
    if (again === 'unknown') return false
    // NM2: agy's own word too, not ClaudeUI's `lstat` alone (a dry run deletes nothing).
    const location = (deps.locate ?? locateAgy)()
    if (!location) {
      logger.warn(LOG, `agy is not installed, so it cannot confirm ${id} is gone: not deleted`)
      return false
    }
    runner = await openCleanRunner(id, dirs, location, deps)
    if (!runner) return false
    const check = await runner.clean('dry-run')
    if (!isCleanNotFound(check, id)) {
      logger.warn(
        LOG,
        `agy did not confirm it has no conversation ${id} (${describeRun(check)}): its brain is kept, not deleted`
      )
      return false
    }
    await removeBrainFolders(dirs, [id])
    return finish(id)
  } finally {
    release()
    await runner?.dispose()
  }
}

function sameIds(a: string[] | null, b: string[] | null): boolean {
  if (!a || !b || a.length !== b.length) return false
  const set = new Set(a)
  return b.every((id) => set.has(id))
}

/** Step 9: each id's brain, only once agy's database for it is gone. Logs; never throws. */
async function removeBrainFolders(dirs: AgyDataDirs, ids: readonly string[]): Promise<void> {
  let conversations: fs.Stats | null
  try {
    conversations = await fs.promises.lstat(dirs.conversationsDir)
  } catch {
    conversations = null
  }
  if (!conversations || conversations.isSymbolicLink() || !conversations.isDirectory()) {
    logger.warn(
      LOG,
      `${dirs.conversationsDir} is not a real directory (agy's layout changed?): brain folders of ${ids.join(', ')} left`
    )
    return
  }
  for (const cid of ids) {
    const state = await dbState(dirs, cid)
    if (state !== 'absent') {
      logger.warn(LOG, `brain of ${cid} kept: ${dbPath(dirs, cid)} is ${state}`)
      continue
    }
    try {
      const removal = await removeAgyBrainDir(dirs, cid)
      if (removal.outcome === 'refused') {
        logger.warn(LOG, `brain folder ${removal.path} left: ${removal.reason}`)
      } else if (removal.outcome === 'partial') {
        const listed = removal.failures
          .slice(0, 5)
          .map((f) => `${f.path} (${f.code})`)
          .join(', ')
        logger.warn(LOG, `brain folder ${removal.path} only partly removed: ${listed}`)
      }
    } catch (err) {
      logger.warn(LOG, `brain folder of ${cid} left`, err)
    }
  }
}

function finish(id: string): true {
  try {
    forgetAgySession(id)
  } catch (err) {
    logger.warn(LOG, `the listing could not drop ${id}`, err)
  }
  noteAgyConversationChanged(id)
  // Only after agy has confirmed the conversation gone (also the ghost path). A DB write error
  // must not keep the now-gone conversation in the sidebar, nor be reported as a clean success.
  deleteAgyConversationMeta(id)
  return true
}
