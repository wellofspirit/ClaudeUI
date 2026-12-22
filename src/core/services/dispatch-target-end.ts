/**
 * Ending an X-Agent for good (ADR-105 §5), as far as the ledger row alone can do it.
 *
 * An X-Agent ends when its parent session is deleted. (The user's Stop on its card ends its RUN
 * and keeps the session: the row is `stopped` and a message continues it.) The dispatcher does the
 * live part (stop the run, release the process, dismiss its approvals); what is left is state on
 * disk that a row can name: the harness's own session is removed where the engine allows it, and
 * only then does the row go `ended` (never resumed again), so a removal that failed or was cut
 * short leaves a `stopped` row the next sweep still finds. Claude's transcript stays (the user's
 * to delete).
 *
 * This is also what the boot sweep uses for a parent that no longer exists, so it lives
 * apart from the dispatcher (which cannot be imported at seed time).
 */
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { isRef } from '../../shared/session-links'
import { deleteOpencodeSession, deleteOpencodeSessionWhenServerUp } from './opencode-session-list'
import {
  dispatchLedger,
  dispatchPiSessionDir,
  dispatchAgyDataDir,
  liveDispatchTargets,
  type DispatchLedgerStore,
  type DispatchTargetRow
} from './dispatch-target-ledger'
import { dispatchScratchpadKey, removePiScratchpad } from '../pi/pi-scratchpad'
import { claudeSessionsWithNoRecord } from './session-meta-prune'
import { logger } from './logger'

const LOG = 'DispatchEnd'

export interface HarnessCleanupDeps {
  /** opencode's `DELETE /api/session/{id}` (best effort, never throws). */
  deleteOpencodeSession?: (sessionId: string) => Promise<boolean>
  /** Remove a pi X-Agent's session directory. */
  removeDir?: (dir: string) => Promise<void>
  /** Remove a pi X-Agent's scratchpad by its key (link-safe, never throws). */
  removeScratchpad?: (key: string) => void
  /** Where the pi session directory sits under (tests). Defaults to the user's home. */
  home?: string
}

/** pi's process may still be releasing its files on Windows: a few retries. */
const removeTree = (dir: string): Promise<void> =>
  rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })

export class UnsafeAgyDirectory extends Error {}

// ClaudeUI's own config root may be linked (e.g. a dotfiles-managed ~/.claude).
// Pin its real location for this host. Everything BELOW it must be a real directory.
const configRoots = new Map<string, string>()
async function agyParent(home: string, create = false): Promise<string> {
  let dir = configRoots.get(home)
  if (!dir) {
    const root = path.join(home, '.claude', 'ui')
    if (create) await mkdir(root, { recursive: true, mode: 0o700 })
    const actual = await realpath(root)
    dir = configRoots.get(home) ?? actual
    configRoots.set(home, dir)
  }
  if (!(await lstat(dir)).isDirectory())
    throw new UnsafeAgyDirectory('Invalid ClaudeUI config directory')
  for (const part of ['dispatch', 'antigravity']) {
    dir = path.join(dir, part)
    if (create) {
      try {
        await mkdir(dir, { mode: 0o700 })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
    }
    if (!(await lstat(dir)).isDirectory())
      throw new UnsafeAgyDirectory(`Not a real dispatch directory: ${dir}`)
  }
  return dir
}

export async function prepareAgyDataDir(
  id: string,
  fresh: boolean,
  home = homedir()
): Promise<string> {
  const dir = dispatchAgyDataDir(id, await agyParent(home, fresh))
  // Exclusive. A colliding id must never share, or remove, another target's folder.
  if (fresh) await mkdir(dir, { mode: 0o700 })
  else if (!(await lstat(dir)).isDirectory())
    throw new UnsafeAgyDirectory('Missing or linked Antigravity target directory')
  return dir
}

const warnedSweeps = new Set<string>()

export async function sweepAgyOrphanFolders(
  home = homedir(),
  lookup = dispatchLedger.get,
  now = Date.now
): Promise<void> {
  try {
    const parent = await agyParent(home)
    for (const id of await readdir(parent)) {
      if (!isRef(id)) continue
      const dir = await prepareAgyDataDir(id, false, home).catch(() => null)
      if (!dir) continue
      const stat = await lstat(dir)
      // A second host may have just allocated its folder but not yet recorded its row.
      if (stat.isDirectory() && now() - stat.mtimeMs > 3600000 && !lookup(id)) await removeTree(dir)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && !warnedSweeps.has(home)) {
      warnedSweeps.add(home)
      logger.warn(LOG, `Antigravity directory sweep stopped: ${String(err)}`)
    }
  }
}

/**
 * Remove the harness-side state of an X-Agent that has ended: opencode's session, pi's
 * or Antigravity's private session directory. Best effort: a failure is logged and leaves the state
 * behind. Resolves true when nothing is left to remove. Never throws.
 */
export async function removeHarnessState(
  row: Pick<DispatchTargetRow, 'id' | 'engine' | 'harnessRef'>,
  deps: HarnessCleanupDeps = {}
): Promise<boolean> {
  try {
    if (row.engine === 'opencode') {
      return await (deps.deleteOpencodeSession ?? deleteOpencodeSession)(row.harnessRef)
    } else if (row.engine === 'antigravity') {
      const dir = await prepareAgyDataDir(row.id, false, deps.home)
      await (deps.removeDir ?? removeTree)(dir)
    } else if (row.engine === 'pi') {
      // The id is a validated ref (`dispatchPiSessionDir` throws on anything else), so the
      // path is always the one directory under ~/.claude/ui/dispatch/pi.
      // Its scratchpad (ADR-110) is session state too: gone with the X-Agent, never before.
      // First: it never throws, and the removal below may.
      ;(deps.removeScratchpad ?? removePiScratchpad)(dispatchScratchpadKey(row.id))
      await (deps.removeDir ?? removeTree)(dispatchPiSessionDir(row.id, deps.home))
    }
    return true
  } catch (err) {
    if (row.engine === 'antigravity' && (err as NodeJS.ErrnoException).code === 'ENOENT')
      return true
    logger.warn(
      LOG,
      `could not remove the ${row.engine} state of X-Agent ${row.id}: ${err instanceof Error ? err.message : String(err)}`
    )
    return false
  }
}

export interface OrphanSweepDeps extends HarnessCleanupDeps {
  /**
   * Queue an opencode session for deletion once a server is reachable (the sweep runs at
   * boot and must not start one). Defaults to `deleteOpencodeSessionWhenServerUp`.
   */
  deferOpencodeDelete?: (sessionId: string, onDeleted: () => void) => void
  rows?: () => DispatchTargetRow[]
  /** Which of these Claude parent ids provably no longer exist. */
  goneParents?: (claudeParentIds: string[]) => string[]
  ledger?: Pick<DispatchLedgerStore, 'update'> &
    Partial<Pick<DispatchLedgerStore, 'get' | 'ownedByOtherLiveInstance'>>
  now?: () => number
}

/**
 * Boot: end the X-Agents whose parent session no longer exists (its deletion happened
 * while the app was closed, in another build, or before X-Agents ended with their parent).
 *
 * Conservative on purpose: a parent is "gone" only when it can be PROVEN. That is
 * possible for a Claude parent alone — no transcript in any project dir and no mention
 * in `sessions.json`, the criteria the session-registry prune already trusts. The other
 * engines keep their sessions in stores that need a running server or a configurable
 * path, so a row under one of them is left alone, as is every row when the Claude store
 * proves nothing. Returns how many rows were ended. Never throws.
 */
export function sweepOrphanDispatchTargets(deps: OrphanSweepDeps = {}): number {
  try {
    void sweepAgyOrphanFolders(deps.home, deps.ledger?.get ?? dispatchLedger.get, deps.now)
    const rows = (deps.rows ?? liveDispatchTargets)().filter((r) => r.parentEngine === 'claude')
    if (rows.length === 0) return 0
    const parents = [...new Set(rows.map((r) => r.parentSessionId))]
    const gone = new Set((deps.goneParents ?? claudeSessionsWithNoRecord)(parents))
    const ledger = deps.ledger ?? dispatchLedger
    const now = deps.now ?? Date.now
    let ended = 0
    for (const row of rows) {
      if (!gone.has(row.parentSessionId)) continue
      try {
        if (
          row.engine === 'antigravity' &&
          (ledger.ownedByOtherLiveInstance ?? dispatchLedger.ownedByOtherLiveInstance)(row.id)
        )
          continue
        // `stopped` until its harness state is gone: a removal cut short is found again next start.
        ledger.update(row.id, { state: 'stopped', lastActiveAt: now() })
      } catch (err) {
        // Without the row saying so, the harness state must stay: the row would resume it.
        logger.warn(LOG, `could not end X-Agent ${row.id}: ${String(err)}`)
        continue
      }
      // pi's directory goes now; opencode's session waits for a server that is up anyway.
      const defer = deps.deferOpencodeDelete ?? deleteOpencodeSessionWhenServerUp
      void removeHarnessState(row, {
        ...deps,
        deleteOpencodeSession: (sessionId) =>
          new Promise((resolve) => defer(sessionId, () => resolve(true)))
      }).then((gone) => {
        if (!gone) return
        try {
          ledger.update(row.id, { state: 'ended' })
        } catch (err) {
          logger.warn(LOG, `could not record the end of X-Agent ${row.id}: ${String(err)}`)
        }
      })
      ended++
    }
    if (ended > 0) logger.info(LOG, `ended ${ended} X-Agent(s) whose parent session is gone`)
    return ended
  } catch (err) {
    logger.warn(LOG, `orphan sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    return 0
  }
}
