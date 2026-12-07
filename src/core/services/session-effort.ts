/**
 * The reasoning level a session runs on, recorded on the host so a reopened session gets it back
 * (`session_meta.effort`, v43). For an engine that cannot say on a reopen: Antigravity's load
 * answers agy's default level, and agy keeps no selection between runs.
 *
 * The row is the session's routing id's, the one `SessionManager.rekey` moves (`moveSessionMeta`).
 * The registry entry every replica holds follows, built on canonical's own map as
 * `recordBirthIdentity` (`src/core/ipc/create-session.ts`) builds it: a reopen restores the level
 * from that entry (`historicalIdentity`), so one left at an older level would win over the record.
 */
import type { EngineId } from '../../shared/types'
import { setSessionEffort } from './db'
import { emitEvent, syncCore } from './sync-host'

export function recordSessionEffort(
  routingId: string,
  engineId: EngineId,
  effort: string | null
): void {
  setSessionEffort(routingId, engineId, effort)
  const known = syncCore.getCanonicalState().sessionEngines
  const entry = known[routingId]
  if (!entry || (entry.effort ?? null) === effort) return
  const { effort: _previous, ...rest } = entry
  emitEvent('config:sessions-changed', [
    { sessionEngines: { ...known, [routingId]: effort ? { ...rest, effort } : rest } }
  ])
}
