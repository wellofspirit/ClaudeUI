import * as crypto from 'node:crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { SessionManager } from '../services/session-manager'
import { resolveClaudeSkillCatalog } from '../services/claude-skill-catalog'
import { claudeSkillEntryToInfo } from '../services/claude-skill-info'
import {
  loadClaudePermissions,
  saveClaudeDisableAutoMode,
  saveCleanupPeriodDays,
  saveClaudePermissions
} from '../services/claude-settings'
import {
  parseSandboxPatch,
  readClaudeSandboxState,
  saveClaudeSandbox
} from '../services/claude-sandbox-settings'
import { claudeAutoModeDisabled } from '../../shared/permission-modes'
import { setWorkspaceTrust } from '../services/claude-workspace-trust'
import { claudeProjectKey } from '../services/claude-config-paths'
import type {
  AttachmentUpload,
  ClaudePermissions,
  EngineId,
  JudgeModelSupport,
  ListPlacesResult,
  PermissionMode,
  PermissionScope,
  PromptOrigin,
  WorkspaceTrust,
  SessionConfig
} from '../../shared/types'
import { isEngineId } from '../../shared/engine-label'
import {
  saveSessionConfig,
  saveSettings,
  loadEngineConfig,
  loadVendorConfig
} from '../services/ui-config'
import type { UISessionConfig, UISettings } from '../services/ui-config'
import { savedAppSetting } from '../services/app-settings'
import { HOST_OWNED_SETTINGS } from '../../shared/app-settings'
import { logger } from '../services/logger'
import { emitEvent, syncCore } from '../services/sync-host'
import { blobStore, internAttachments } from '../services/blob-store'
import { reinternMediaBlob } from '../services/media-files'
import { deleteSessionByEngine } from '../services/session-delete'
import { crossEngineDispatcher } from '../services/cross-engine-dispatcher'
import {
  deleteProjectFiles,
  deleteSessionFiles,
  removeEmptyProjectDir
} from '../services/delete-session-files'
import { refreshCanonicalDirectories } from '../services/sync-seed'
import { seedCanonicalTranscript } from './seed-canonical-transcript'
import { unwatchSession } from '../services/session-watcher'
import { cwdToProjectKey } from '../../shared/project-key'
import { planClaudeProjectDelete } from '../../shared/claude-project-delete'
import { liveProjectMembers, projectScope } from '../../shared/worktree-fold'
import { applyProxyEnv, applyEndpointEnv, applyModelEnv } from '../providers/claude-spawn-prep'
import type { ISession } from '../providers/ISession'
import type { SkillInfo } from '../../shared/types'
import { PERMISSION_MODE_CYCLE } from '../../shared/permission-modes'
import { normalizeContextPressure } from '../../shared/context-pressure'
import { deleteSessionMeta, getSessionMeta } from '../services/db'
import { flushHeld, hasHeld } from '../services/session-delivery'
import { noteClientPrompt } from '../services/session-links'
import { coolingUntil } from '../automode/judge-cooldown'
import { judgeRouteKey } from '../automode/judge-http/transport'
import { describeJudgeModels, resolveJudgeRoute } from '../automode/judge-route'

// ---------------------------------------------------------------------------
// Shared session-domain IPC handler bodies (desktop IPC + remote WebSocket)
// ---------------------------------------------------------------------------
//
// Session-domain operations registered by BOTH `session.ipc.ts` (via
// `handleIpc`) and `remote-handlers.ts` (via `handleRemote`) had
// byte-identical (or near-identical) bodies duplicated across the two files.
// This module holds the ONE copy each surface delegates to, mirroring the
// `create-session.ts` precedent for `session:create`. Every exported function
// is envelope-neutral — it returns the raw value or throws, exactly as the
// original handlers did — and takes its dependencies (`manager`, `win`, ...)
// as explicit parameters rather than closing over module state, so both
// surfaces can call the same function with their own `manager`/`win`.
//
// Deliberately NOT shared:
//  - `session:create` — already shared via `create-session.ts`.
//  - `session:get-models` — desktop uses the cached `fetchModels()` with
//    auth-source reporting side effects (updates `claudeAuthProvider`/
//    `authManager`); remote uses an uncached minimal `supportedModels()`
//    query. Converging would change behavior and drag `authManager`/
//    `claudeAuthProvider` imports into a module the remote-handlers test
//    does not mock.
//  - `mockup:*` — per-registration stateful fs watchers (a `Map` closed over
//    per `registerXxxHandlers` call) + differing broadcast targets (desktop
//    mockup:watch only notifies `win`; remote notifies `win` + extra
//    windows) — stateful registration-time closures don't factor into a
//    stateless shared function cleanly.
//  - the trivial `load-*`/`usage:*` passthroughs — single-line delegations to
//    an already-single-sourced service fn; extracting adds indirection with no
//    dedup value. `session:delete-session` / `session:delete-project` USED to be
//    on this list for exactly that reason; they stopped being single-line the
//    moment a delete had to cancel the live session and replicate the removal,
//    so they moved into this module — see §Deletion.
// (`session:set-reasoning-variant` used to be listed here as desktop-only. It is
// registered on both surfaces, and `setReasoningVariant` below is its one copy.)

// ---------------------------------------------------------------------------
// Session control
// ---------------------------------------------------------------------------

/**
 * Run a prompt turn and relay the user message back to all renderers (local +
 * remote) as the single source of truth for chat history.
 *
 * A prompt that lands while the session is busy goes to the QUEUE instead
 * (ADR-053): the session owns the item and broadcasts `session:queue-changed`,
 * which replaces the old `session:user-message {queued:true}` flavor. That
 * flavor was a lie by construction — it told every client "pending" with no id
 * to hang a later consume/recall off, so the transitions were guessed from turn
 * state. `session:user-message` now means exactly one thing: this text is in
 * the transcript.
 *
 * **Identity is minted HERE, not per client (SyncCore phase 4b).** The payload
 * used to carry `{prompt, attachments}` only, so every client invented its own
 * `msg-<uuid>`/`Date.now()` — meaning the same user turn had a different id in
 * each replica, and core (which must be clock- and randomness-free in the
 * reducer) could only mint a positional `user-<seq>`. With the snapshot becoming
 * the state of record, that difference would surface as a transcript whose ids
 * change under a client on every resync. One mint at the emitter is the fix; the
 * queue path already had stable `steer-<itemId>` ids and is unchanged.
 *
 * **Attachments split here (ADR-087).** The upload is interned ONCE, at the top:
 * the engine still gets the bytes (`attachments`), while everything that is
 * replicated — the user-message event, a queue item — carries only the refs, so
 * a pasted screenshot never rides the ring or a snapshot.
 *
 * **A resumed session's history read goes first (ADR-087 §2).** Canonical's seed
 * only fills an EMPTY transcript, so a prompt that beat the read would be the
 * whole transcript and the history a no-op. The wait is conditional — a session
 * with no read in flight still sends synchronously, so this stays a plain `void`
 * for every other caller — and every send waiting on the same read resumes in the
 * order it arrived (promise reactions run in registration order), so two quick
 * sends are not reordered by it.
 */
export function sendPrompt(
  manager: SessionManager,
  routingId: string,
  prompt: string,
  attachments?: AttachmentUpload[],
  options: SendPromptOptions = {}
): void | Promise<void> {
  const session = manager.get(routingId)
  if (!session) throw new Error(`No session for routingId: ${routingId}`)
  const seeding = syncCore.pendingSeed(routingId) ?? reseedAfterExit(session, routingId)
  // The resumed session's own totals seed (tokens, cost, context) is the second
  // thing a first prompt waits for. Canonical's read no longer includes the cost
  // pass, so without this the turn could start on zero accumulators.
  const totals = session.resumeSeedReady?.()
  if (!seeding && !totals) return deliverPrompt(manager, routingId, prompt, attachments, options)
  const waits = [seeding, totals].filter((p): p is Promise<void> => p !== undefined)
  return Promise.all(waits).then(() =>
    deliverPrompt(manager, routingId, prompt, attachments, options)
  )
}

/**
 * What a prompt speaks for (slice 1a). `user` is the default: text the user typed.
 * `host-instruction` is the host acting on the user's standing setting or click
 * (context pressure): still a user-role row, labelled "Sent by ClaudeUI for you".
 * Both reset the session's taint and agent-turn budget — the user spoke. A message
 * from another session or an agent is never sent here: `session-delivery` carries
 * it as a note.
 */
export interface SendPromptOptions {
  origin?: PromptOrigin
  /**
   * The prompt is the brief a session tool gave a session it just started, not a
   * client typing into it: the session stays "started by an agent" (it cannot
   * start sessions itself) until a client prompt arrives.
   */
  agentBrief?: boolean
  /**
   * Do not deliver the held inbox ahead of this prompt: context pressure's hand-off instruction,
   * whose turn must not read other sessions' messages (they are held until the hand-off settles).
   */
  keepInboxHeld?: boolean
}

/**
 * A session that exited and is respawning IN PLACE has no `createSession` to seed
 * canonical for it. The inactivity timer (or any `cancel()`) reports
 * `disconnected`, which drops canonical's transcript; a prompt then reaches the same
 * still-usable session object, which resumes its engine session by itself. Without a
 * seed here the prompt would be the whole transcript and `seeded` would stay false,
 * so every client that syncs would be told the transcript is on its way and be
 * refused the fill.
 *
 * Applies when canonical holds nothing for the session, did not drop it as an empty
 * one (`seeded` false), and the engine has a session to resume. Not when the prompt
 * will only queue behind a running turn. Registered with core exactly as `create-session.ts`
 * does, so the send waits on the read.
 */
function reseedAfterExit(session: ISession, routingId: string): Promise<void> | undefined {
  if (session.willQueue) return undefined
  const held = syncCore.getCanonicalState().sessions[routingId]
  if (!held || held.seeded || held.messages.length > 0) return undefined
  const resumeId = session.getSessionId()
  if (!resumeId) return undefined
  syncCore.trackSeed(
    routingId,
    seedCanonicalTranscript(routingId, resumeId, held.cwd, undefined, session.engineId)
  )
  return syncCore.pendingSeed(routingId)
}

/**
 * The body of {@link sendPrompt}. Looks the session up again: it can be cancelled
 * and removed while the send waited on a history read, and that must surface as the
 * same error rather than a send into nothing.
 */
function deliverPrompt(
  manager: SessionManager,
  routingId: string,
  prompt: string,
  attachments?: AttachmentUpload[],
  options: SendPromptOptions = {}
): void | Promise<void> {
  const session = manager.get(routingId)
  if (!session) throw new Error(`No session for routingId: ${routingId}`)
  // Items other sessions left for this one go ahead of the turn this prompt would
  // start. The first starts it, so the prompt then queues behind it: an ordinary
  // prompt sent to a session with a non-empty inbox lands as a queued item (queue
  // card, then a steer row), not as an immediate turn.
  //
  // The taint/budget ledger is NOT reset here. The user speaking ends the "agent
  // text since the user spoke" stretch only once the prompt starts a turn
  // (`sendNow`, idle) or the engine takes it off the queue (`SessionQueue.
  // onConsumed`): a prompt that merely queues behind an agent-started turn leaves
  // that turn tainted.
  if (!session.willQueue && !options.keepInboxHeld && hasHeld(session, routingId)) {
    return flushHeld(manager, routingId).then(() =>
      sendNow(manager, routingId, prompt, attachments, options)
    )
  }
  return sendNow(manager, routingId, prompt, attachments, options)
}

function sendNow(
  manager: SessionManager,
  routingId: string,
  prompt: string,
  attachments: AttachmentUpload[] | undefined,
  options: SendPromptOptions
): void | Promise<void> {
  const session = manager.get(routingId)
  if (!session) throw new Error(`No session for routingId: ${routingId}`)
  const refs = internAttachments(attachments)
  const hostInstruction = options.origin === 'host-instruction'
  // Check before run() — if the session is already active this send queues.
  if (session.willQueue) {
    // The origin is a fourth argument only when there is one to tell.
    if (hostInstruction) session.enqueuePrompt(prompt, attachments, refs, 'host-instruction')
    else if (options.agentBrief) session.enqueuePrompt(prompt, attachments, refs, 'agent-brief')
    else session.enqueuePrompt(prompt, attachments, refs)
    return
  }
  session.originLedger?.userPrompt({ hostInstruction, agentBrief: options.agentBrief })
  if (!hostInstruction && !options.agentBrief) noteClientPrompt(routingId)
  const id = `msg-${crypto.randomUUID()}`
  session.run(prompt, attachments)
  emitEvent('session:user-message', [
    routingId,
    // `msg-` prefix + randomUUID mirrors what the renderer minted, so nothing
    // downstream (React keys, retraction bookkeeping) sees a new id SHAPE.
    {
      id,
      timestamp: Date.now(),
      prompt,
      ...(refs ? { attachments: refs } : {}),
      ...(hostInstruction ? { origin: 'host-instruction' as const } : {})
    }
  ])
}

/**
 * `session:approve-blocked` — approve an auto-mode block after the fact
 * (ADR-091 part 6). The session grants the call's next identical attempt once
 * and routes the nudge (`BaseSession.approveBlocked`); a nudge for this
 * session's own agent then goes through {@link sendPrompt}, the composer's own
 * path, so it lands in the transcript as the user's message, or queues behind
 * a busy turn. A nudge a live agent below the root took is not sent again. An unknown session, a
 * malformed or unknown id, or one already approved is a silent no-op: a
 * historical card's click has nothing to answer it.
 */
export function approveBlocked(
  manager: SessionManager,
  routingId: string,
  toolUseId: string
): void | Promise<void> {
  if (typeof toolUseId !== 'string' || toolUseId === '') return
  const session = manager.get(routingId)
  const nudge = session?.approveBlocked?.(toolUseId)
  if (!nudge?.prompt) return
  return sendPrompt(manager, routingId, nudge.prompt)
}

/**
 * `session:allow-peer-messages` — the "Allow messages from other Claude sessions
 * here" action on a held peer message. Claude Code only; any other session (or
 * none) answers `success: false` so the client can say so.
 */
export async function allowPeerMessages(
  manager: SessionManager,
  routingId: string
): Promise<{ success: boolean; error?: string }> {
  const session = manager.get(routingId)
  if (!session?.allowPeerMessages) {
    return { success: false, error: 'This session does not hold peer messages' }
  }
  return session.allowPeerMessages()
}

/** A blob id is a lowercase hex SHA-256 — anything else cannot name a blob. */
const BLOB_ID_RE = /^[0-9a-f]{64}$/

/**
 * `blob:get` — the bytes behind a transcript `BlobRef` (ADR-087).
 *
 * `null` for a malformed id, an unknown one, and one the store's LRU has
 * dropped: all three are "unavailable" to the client, never an error. The
 * result deliberately has no `ok` key — preload/web `unwrap` would mistake an
 * `{ok}` object for the transport envelope and hand the caller `undefined`.
 */
export function getBlob(blobId: unknown): { mediaType: string; base64Data: string } | null {
  if (typeof blobId !== 'string' || !BLOB_ID_RE.test(blobId)) return null
  // A media result from an earlier run (the store is memory-only) is read back from its saved file.
  const blob =
    blobStore.get(blobId) ?? (reinternMediaBlob(blobId) ? blobStore.get(blobId) : undefined)
  return blob ? { mediaType: blob.mediaType, base64Data: blob.data.toString('base64') } : null
}

/**
 * Apply a permission-mode change. Delegates to the session, which owns its own
 * broadcast (`session.setPermissionMode` sends `session:permission-mode` itself,
 * including the reverted mode if the SDK rejects the change).
 *
 * **With no session object this is a no-op, and that is the whole contract for
 * the pre-spawn case (R5).** There used to be an echo here that emitted
 * `session:permission-mode` when no session existed, on the theory that
 * "multiple clients can be looking at the same pre-spawn session
 * simultaneously". They cannot: `createNewSession` (session-store.ts) registers a
 * not-yet-spawned session ONLY in its creating client's own replica and never
 * calls `window.api.createSession`, so no other client — and not canonical —
 * has ever heard of that routingId. The echo landed on nobody. It USED to look
 * like it worked because the reducer's `ensured()` minted a placeholder entry
 * for the unknown id; that placeholder was the `cwd: ''` ghost F7 deleted, and
 * with it gone the emit became an unconditional no-op with a ring entry attached.
 *
 * So the pre-spawn pick is applied by the ORIGINATING CLIENT, locally:
 * `session-store.changePermissionMode` writes `permissionMode` through the
 * replica whenever the session is not `sdkActive`. That local value is what the
 * spawn reads (InputBox passes `session.permissionMode` to `createSession`), and
 * the real config then reaches every client in the birth event
 * (`session:created`, 0065eef). Nothing on this side is required for it, and
 * nothing on this side should be added back.
 *
 * `mode` still arrives as an untyped string over a remote-reachable channel, so
 * it is validated before being handed to the session.
 */
export async function setPermissionMode(
  manager: SessionManager,
  routingId: string,
  mode: string
): Promise<void> {
  if (!PERMISSION_MODE_CYCLE.includes(mode as (typeof PERMISSION_MODE_CYCLE)[number])) {
    logger.warn('IPC', `session:set-permission-mode: rejecting unknown mode "${mode}"`)
    return
  }
  await manager.get(routingId)?.applyConfig({ permissionMode: mode })
}

// ---------------------------------------------------------------------------
// Deletion (F1 — a delete has to reach every replica, not just the deleter)
// ---------------------------------------------------------------------------
//
// Deleting used to mean "remove the FILES", full stop: the live engine process
// kept running, canonical kept the session forever (`SyncCore.removeSession` had
// zero production callers), and every client except the one that clicked delete
// kept a row pointing at a transcript that no longer exists. Worse, the deleting
// client's own replica could get the entry back — it dropped it locally, then a
// late event from the still-running engine re-minted a `cwd: ''` placeholder
// through the reducer's `ensured()` (closed by F7).
//
// The order below is the fix, and it is an order rather than a set:
//   1. unwatch — stop the transcript watcher, so the file's own disappearance
//                cannot fire one more update;
//   2. cancel  — stop the engine, so nothing can emit for this id afterwards;
//   3. remove  — one ringed `session:removed` every replica folds;
//   4. unlink  — the files, last, because they are the only irreversible step.
//
// Step 1 is not belt-and-braces. `session:watch-update` is the ONE reducer branch
// that still bootstraps an entry (`ensured()` — a watched session has no birth
// event, F2/F7), so an update that lands after the removal RE-MINTS the deleted
// session in canonical and in every replica. And unlinking a watched `.jsonl` is
// exactly what provokes one: `fs.watch` fires a change/rename for the deletion,
// and on Linux the watcher's own error path fires too. The debounced reload then
// reads a missing file, `loadSessionHistory` resolves to an empty transcript
// rather than throwing, and the watcher happily emits it.

/** Stop watching a transcript that is about to stop existing. Idempotent. */
function unwatchForDelete(sessionId: string): void {
  unwatchSession(sessionId)
}

/**
 * Delete one persisted session, everywhere.
 *
 * `sessionId` is also the routingId of a live session for it, when there is one
 * — that identity is what the status-driven rekey exists to establish.
 */
export async function deleteSession(
  manager: SessionManager,
  sessionId: string,
  projectKey: string,
  engineId?: EngineId
): Promise<void> {
  const actualEngine = manager.get(sessionId)?.engineId ?? getSessionMeta(sessionId)?.engineId
  if (engineId && actualEngine && engineId !== actualEngine)
    throw new Error('Session deletion engine does not match persisted identity')
  if ((engineId && !isEngineId(engineId)) || (actualEngine && !isEngineId(actualEngine)))
    throw new Error('Unsupported deletion engine')
  unwatchForDelete(sessionId)
  manager.cancel(sessionId)
  syncCore.removeSession(sessionId)
  const deleted = await deleteSessionByEngine(sessionId, projectKey, engineId ?? actualEngine)
  // The engine accepted the delete: the session's X-Agents end with it (ADR-105 §5). A
  // refusal (the throw above), or a best-effort engine saying it could not (`false`: the
  // opencode server is down, the pi file is stuck), leaves a surviving parent its X-Agents.
  if (deleted !== false) crossEngineDispatcher.endParent(sessionId)
  // The engine/model row goes with the session, here and not on a client's say-so:
  // `saveSessionConfig` no longer deletes rows absent from a client's map. After
  // the engine delete, so a refusal (the throw above) keeps the identity a
  // surviving session needs to reopen on the right engine.
  if (deleted !== false) deleteSessionMeta(sessionId)
  // opencode / pi deletes touch no watched path, so nothing else would tell the
  // other clients their sidebar row is stale until the next poll.
  void refreshCanonicalDirectories()
}

/**
 * Delete a whole project: every session it owns, then its files.
 *
 * "Every session it owns" is the union of two sources, mirroring the store
 * action that used to be the only place this was computed: the sessions the
 * directory listing groups under this project key (on-disk, possibly never
 * spawned) and every LIVE session whose cwd maps to the same key (spawned, not
 * necessarily flushed to a group yet). Canonical is the source for both, so the
 * sweep works identically for a desktop click and a phone one.
 *
 * **`deleteProjectFiles` only removes CLAUDE's files**, and that asymmetry used
 * to resurrect the group it had just deleted. opencode keeps sessions in its own
 * server store and pi under `~/.pi`, so removing `~/.claude/projects/<key>` left
 * both engines' rows intact; the `refreshCanonicalDirectories()` below then
 * re-read them, the merge re-created a group for the same cwd, and the project
 * came back. On the desktop that lasted until the renderer's own follow-up loop
 * landed (up to the emit floor); over the remote surface there is no such loop,
 * so it was permanent. Deleting each foreign-engine session through its OWN
 * mechanism first is what makes the sweep complete on both surfaces.
 */
export async function deleteProject(manager: SessionManager, projectKey: string): Promise<void> {
  const state = syncCore.getCanonicalState()
  // What the sidebar showed for this key: the parent's group (none for a synthesised parent or an
  // unknown key) plus the linked-worktree groups folded into it. Resolved here from the canonical
  // listing through the same fold, never from the client's request.
  const scope = projectScope(state.directories, projectKey)
  const memberGroups = [...(scope.group ? [scope.group] : []), ...scope.children]
  const memberSessions = memberGroups.flatMap((g) =>
    g.sessions.map((s) => ({ s, key: g.projectKey }))
  )
  const ids = new Set<string>(memberSessions.map(({ s }) => s.sessionId))
  // Live sessions of the project (see `liveProjectMembers`). The ones no listing group holds also
  // lose their persisted history, under the key of their OWN cwd (nothing else names it).
  const live = liveProjectMembers(
    state.directories,
    scope,
    projectKey,
    Object.entries(state.sessions)
  )
  const liveUnlisted: Array<{ id: string; key: string; engineId: EngineId | undefined }> = []
  for (const routingId of live.ids) {
    const session = state.sessions[routingId]
    if (live.unlisted.includes(routingId) && !ids.has(routingId)) {
      liveUnlisted.push({
        id: routingId,
        key: cwdToProjectKey(session.cwd),
        engineId:
          manager.get(routingId)?.engineId ??
          getSessionMeta(routingId)?.engineId ??
          session.selectedEngineId
      })
    }
    ids.add(routingId)
  }

  for (const id of ids) {
    unwatchForDelete(id)
    manager.cancel(id)
    syncCore.removeSession(id)
  }

  // Engine-owned storage first (see above). `allSettled`: one engine being down
  // must not abandon the rest of the delete — the Claude unlink below is the
  // irreversible step and it still has to run.
  const foreign = [
    ...memberSessions,
    ...liveUnlisted.map(({ id, key, engineId }) => ({
      s: { sessionId: id, engineId },
      key
    }))
  ].filter(({ s }) => isEngineId(s.engineId) && s.engineId !== 'claude')
  const results = await Promise.allSettled(
    foreign.map(({ s, key }) => deleteSessionByEngine(s.sessionId, key, s.engineId))
  )
  const survivors = new Set<string>()
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      survivors.add(foreign[i].s.sessionId)
      logger.warn(
        'IPC',
        `session:delete-project: ${foreign[i].s.engineId} session ${foreign[i].s.sessionId} survived the delete`,
        result.reason
      )
    } else if (result.value === false) {
      // opencode and pi swallow their own failures and say so this way.
      survivors.add(foreign[i].s.sessionId)
      logger.warn(
        'IPC',
        `session:delete-project: ${foreign[i].s.engineId} session ${foreign[i].s.sessionId} survived the delete`
      )
    }
  })
  // Their engine/model rows go too (see `deleteSession`) — except a survivor's,
  // which it needs to reopen on the right engine.
  for (const id of ids) if (!survivors.has(id)) deleteSessionMeta(id)

  // Claude files, and WHICH of them: the home dir wholesale, members relocated
  // into a worktree's project dir one by one, and — when this dir also holds
  // another project's relocated member — every member one by one with the dir
  // kept. The rule is `planClaudeProjectDelete`'s (shared), so the confirmation
  // dialog describes exactly what runs here. `allSettled` for the same reason as
  // the engine sweep above — one stuck file must not abandon the rest.
  const plan = planClaudeProjectDelete(state.directories, projectKey)
  const { removeDir } = plan
  const sessionFiles = [
    ...plan.sessionFiles,
    ...liveUnlisted
      .filter(({ engineId }) => !engineId || engineId === 'claude')
      .map(({ id, key }) => ({ sessionId: id, projectKey: key }))
  ]
  const fileResults = await Promise.allSettled(
    sessionFiles.map((s) => deleteSessionFiles(s.sessionId, s.projectKey))
  )
  fileResults.forEach((result, i) => {
    if (result.status === 'rejected') {
      logger.warn(
        'IPC',
        `session:delete-project: session ${sessionFiles[i].sessionId} (${sessionFiles[i].projectKey}) survived the delete`,
        result.reason
      )
    }
  })

  if (removeDir) await deleteProjectFiles(projectKey)
  // A worktree group's own project dir (folded in, or asked for by its own key), once its sessions
  // are gone: only if it is empty (a plain rmdir, never recursive). Nothing under the worktree
  // folders themselves is touched.
  await Promise.allSettled(
    memberGroups.filter((g) => g.linkedWorktree).map((g) => removeEmptyProjectDir(g.projectKey))
  )
  // Every session the engines accepted the delete of: its X-Agents end with it (ADR-105 §5).
  // A survivor, or a Claude transcript that could not be removed, keeps them.
  const stuck = new Set(survivors)
  fileResults.forEach((result, i) => {
    if (result.status === 'rejected') stuck.add(sessionFiles[i].sessionId)
  })
  for (const id of ids) if (!stuck.has(id)) crossEngineDispatcher.endParent(id)
  void refreshCanonicalDirectories()
}

/**
 * "Start fresh": reset a session's conversation in place.
 *
 * **PRECONDITION: the caller cancels the session first.** This handler does NOT
 * cancel, and that is a contract rather than an omission — its only UI caller
 * (`ExitPlanModeCard.handleStartFresh`) denies the plan approval,
 * `cancelSession`s the process, clears, and then `createSession`s a brand-new one
 * with no `resumeSessionId`, so the fresh cli.js starts with an empty context and
 * never sees the discarded plan turn. Cancelling here would double-cancel that
 * flow. Compaction is a different mechanism entirely (cli.js's own `/compact`,
 * which REWRITES the transcript and keeps the process) and is untouched.
 *
 * **The QUEUE is not optional, though.** `session:conversation-cleared` folds
 * `queue: []` into canonical and every replica, so leaving items in the engine's
 * own `SessionQueue` would make the queue of record disagree with the queue that
 * actually runs (ADR-053) — items would still be injected into the next turn with
 * no card, no take-back and no transcript row. `recallQueued()` is the honest
 * primitive: it asks the engine to drop each item and broadcasts them `recalled`,
 * so clients see them come back rather than silently vanish. After a cancel it is
 * a no-op (cancel already ran `recallQueuedOnEngineLoss`), which is exactly why
 * it is safe to run unconditionally — and it is what makes a BARE remote clear
 * (no cancel) correct too.
 *
 * What clearing did NOT do before is replicate: the clearing client blanked its
 * own replica and canonical kept the full transcript, so a resync — or any other
 * client, or the same client after a reconnect — still had the conversation the
 * user just cleared. The emit is that fix.
 *
 * `mode` arrives over a remote-reachable channel, so it is validated against
 * `PERMISSION_MODE_CYCLE` exactly like `setPermissionMode` does; anything else
 * is dropped and the reducer falls back to `'default'`.
 */
export async function clearConversation(
  manager: SessionManager,
  routingId: string,
  mode?: string
): Promise<void> {
  const permissionMode =
    typeof mode === 'string' &&
    PERMISSION_MODE_CYCLE.includes(mode as (typeof PERMISSION_MODE_CYCLE)[number])
      ? (mode as PermissionMode)
      : undefined
  if (mode !== undefined && permissionMode === undefined) {
    logger.warn('IPC', `session:clear-conversation: ignoring unknown mode "${mode}"`)
  }
  // Best-effort: a dead child or an engine that refuses the dequeue must not
  // block the reset the user asked for — the fold below is what they see.
  try {
    await manager.get(routingId)?.recallQueued()
  } catch (err) {
    logger.warn('IPC', `session:clear-conversation: queue recall failed for ${routingId}`, err)
  }
  emitEvent('session:conversation-cleared', [routingId, { permissionMode }])
}

export function watchBackground(
  manager: SessionManager,
  routingId: string,
  toolUseId: string
): void {
  const s = manager.get(routingId)
  if (s?.capabilities.backgroundTasks) s.watchBackground?.(toolUseId)
}

export function unwatchBackground(
  manager: SessionManager,
  routingId: string,
  toolUseId: string
): void {
  const s = manager.get(routingId)
  if (s?.capabilities.backgroundTasks) s.unwatchBackground?.(toolUseId)
}

export async function readBackgroundRange(
  manager: SessionManager,
  routingId: string,
  toolUseId: string,
  offset: number,
  length: number
): Promise<string> {
  const s = manager.get(routingId)
  if (s?.capabilities.backgroundTasks)
    return (await s.readBackgroundRange?.(toolUseId, offset, length)) ?? ''
  return ''
}

export async function stopTask(
  manager: SessionManager,
  routingId: string,
  toolUseId: string
): Promise<{ success: boolean; error?: string }> {
  const session = manager.get(routingId)
  if (!session) return { success: false, error: 'No active session' }
  if (!session.capabilities.backgroundTasks)
    return { success: false, error: 'Provider does not support background tasks' }
  const stopped = await session.stopTask?.(toolUseId)
  if (!stopped) return { success: false, error: 'Provider does not support background tasks' }
  const { hostNote, ...result } = stopped
  // The model otherwise reads only a bare "cancelled" and may redo the work: tell it,
  // through the same `host-instruction` path context pressure uses (one note per Stop).
  if (result.success && hostNote) {
    try {
      await sendPrompt(manager, routingId, hostNote, undefined, { origin: 'host-instruction' })
    } catch (err) {
      logger.warn('IPC', `stop-task: could not tell the model about the stop: ${String(err)}`)
    }
  }
  return result
}

export async function backgroundTask(
  manager: SessionManager,
  routingId: string,
  toolUseId: string
): Promise<{ success: boolean; error?: string }> {
  const session = manager.get(routingId)
  if (!session) return { success: false, error: 'No active session' }
  if (!session.capabilities.backgroundTasks)
    return { success: false, error: 'Provider does not support background tasks' }
  return (
    (await session.backgroundTask?.(toolUseId)) ?? {
      success: false,
      error: 'Provider does not support background tasks'
    }
  )
}

/**
 * Take back every still-recallable queued item (ADR-053). Replaces the
 * dequeue-by-value path, which could never match once two messages were queued
 * (the renderer coalesced them into one `\n`-joined blob, and no single engine
 * queue entry ever carried that text).
 */
export async function recallQueued(
  manager: SessionManager,
  routingId: string
): Promise<{ recalled: string[]; notRecalled: number }> {
  const session = manager.get(routingId)
  return (await session?.recallQueued()) ?? { recalled: [], notRecalled: 0 }
}

/**
 * @deprecated ADR-053 — recall-all shim behind the old channel, kept only so a
 * `/remote` bundle cached in a phone browser can still take messages back. It
 * ignores `value` (the blob it would send can no longer match anything) and
 * reports the recalled count as `removed`, which is what that client checks.
 * Remove once cached bundles of that vintage are no longer a concern.
 */
export async function dequeueMessage(
  manager: SessionManager,
  routingId: string,
  _value: string
): Promise<{ removed: number }> {
  const { recalled } = await recallQueued(manager, routingId)
  return { removed: recalled.length }
}

export async function askSideQuestion(
  manager: SessionManager,
  routingId: string,
  question: string
): Promise<string | null> {
  const session = manager.get(routingId)
  if (!session) return null
  if (!session.capabilities.sideQuestion) return null
  return await session.askSideQuestion(question)
}

/**
 * `session:rekey` — an idempotent no-op shim (SyncCore phase 4a item 7).
 *
 * Core owns the rekey now: it applies the status-driven rule to canonical state
 * and re-keys the SessionManager in the same tick as the append
 * (`SessionManager`'s constructor subscribes to `syncCore.onRekey`). By the time
 * a client's `session:rekey` invoke lands, the old key is already gone — which is
 * exactly the state this shim reports success for.
 *
 * The channel stays because every client still invokes it (desktop
 * `useClaudeEvents`, web `api-adapter`) and a cached `/remote` bundle in a phone
 * browser will keep doing so for a while. Removing those call sites is 4c.
 *
 * `already-applied` is NOT an error: N clients each firing one invoke is the
 * as-built behavior, and the whole point of moving ownership into core is that
 * their duplicates now converge on one application instead of N.
 */
export function rekeyShim(
  manager: SessionManager,
  oldId: string,
  newId: string
): { ok: true; applied: boolean } {
  if (!manager.get(oldId)) {
    logger.debug('IPC', `session:rekey ${oldId} -> ${newId}: already applied by core (no-op)`)
    return { ok: true, applied: false }
  }
  // Reachable only if core did not own this transition (a client-invented rekey,
  // or a session created outside the funnel). Apply it rather than diverge.
  logger.warn(
    'IPC',
    `session:rekey ${oldId} -> ${newId}: applying a client-driven rekey core did not own`
  )
  manager.rekey(oldId, newId)
  return { ok: true, applied: true }
}

// ---------------------------------------------------------------------------
// Per-session config (SyncCore phase 4a item 6 — `session:config-changed`)
// ---------------------------------------------------------------------------
//
// Before 4a, `set-model` / `set-effort` / `set-thinking-mode` /
// `set-reasoning-variant` emitted nothing any client could map back into picker
// state (docs/architecture/remote.md defect 1): a model pick on a phone was
// invisible to the desktop, and a resync clobbered it with the desktop's
// ignorance. Each setter now emits ONE partial patch on the replicated
// `session:config-changed` channel:
//
//  - every subscriber, always — the originating client's own optimistic write
//    makes it idempotent there, and the reducer applies a per-field REPLACE, so
//    re-applying converges;
//  - only when the change was actually accepted: an engine without the
//    capability silently ignores the setter today, and announcing a value the
//    engine rejected would be the same lie the old `user-message {queued:true}`
//    flavor was;
//  - only when a SESSION EXISTS (R5). 4a emitted pre-spawn too, "because
//    multiple clients can be looking at the same not-yet-spawned session". They
//    cannot — a pre-spawn session lives only in its creating client's replica
//    (`createNewSession` never calls `window.api.createSession`), so nobody else
//    and not canonical has the routingId. With the reducer's `ensured()` gone
//    (F7) such an emit is an unconditional no-op that still costs a ring entry;
//    with `ensured()` present it minted the `cwd: ''` ghost. The birth event
//    carries the real config to every client (0065eef), which is what actually
//    solved the problem this echo was reaching for.

/**
 * One field of a session's config changed — emit the partial patch.
 *
 * Takes the SESSION rather than the routingId alone: an absent session is the
 * pre-spawn case, and the emit is dropped there (see the note above). Passing the
 * object every caller has already looked up is what makes that gate impossible to
 * forget — and it is the same object whose capability check decided whether the
 * change was accepted at all.
 */
function emitConfigChanged(
  session: ISession | undefined,
  routingId: string,
  patch: {
    model?: string
    effort?: string
    thinkingMode?: string
    reasoningVariant?: string | null
  }
): void {
  if (!session) return
  emitEvent('session:config-changed', [routingId, patch])
}

export async function setModel(
  manager: SessionManager,
  routingId: string,
  model: string
): Promise<void> {
  const session = manager.get(routingId)
  await session?.applyConfig({ model })
  // `reasoningVariant: null` rides along because a model change genuinely
  // invalidates the variant (different models expose different variants) — the
  // desktop picker already resets it locally, so emitting only `model` would
  // leave every OTHER replica holding a variant that no longer exists.
  emitConfigChanged(session, routingId, { model, reasoningVariant: null })
}

export async function setEffort(
  manager: SessionManager,
  routingId: string,
  effort: string
): Promise<void> {
  const s = manager.get(routingId)
  if (s && s.capabilities.reasoning.effort == null) return
  await s?.applyConfig({ effort })
  emitConfigChanged(s, routingId, { effort })
}

export function setThinkingMode(manager: SessionManager, routingId: string, mode: string): void {
  const s = manager.get(routingId)
  if (s && s.capabilities.reasoning.thinking == null) return
  void s?.applyConfig({ thinkingMode: mode }).catch(logLiveConfigFailure)
  emitConfigChanged(s, routingId, { thinkingMode: mode })
}

export function setReasoningVariant(
  manager: SessionManager,
  routingId: string,
  variant: string | null
): void {
  const s = manager.get(routingId)
  void s?.applyConfig({ reasoningVariant: variant }).catch(logLiveConfigFailure)
  emitConfigChanged(s, routingId, { reasoningVariant: variant })
}

function logLiveConfigFailure(err: unknown): void {
  logger.warn(
    'IPC',
    `live config change failed: ${err instanceof Error ? err.message : String(err)}`
  )
}

/**
 * A session was created with a config the engine holds beyond the birth event: today the
 * reasoning variant (opencode). Tell every client the way a live change does, so each picker
 * agrees with the process. The create path calls it once the session is registered.
 */
export function announceSpawnConfig(routingId: string, config: SessionConfig | undefined): void {
  if (config?.reasoningVariant == null) return
  emitEvent('session:config-changed', [routingId, { reasoningVariant: config.reasoningVariant }])
}

export function getPlanContent(manager: SessionManager, routingId: string): string | null {
  const s = manager.get(routingId)
  if (s?.capabilities.plan) return s.getPlanContent?.() ?? null
  return null
}

export function getSessionLogPath(manager: SessionManager, routingId: string): string | null {
  return manager.get(routingId)?.getSessionLogPath?.() ?? null
}

export async function mcpStatus(manager: SessionManager, routingId: string): Promise<unknown[]> {
  const session = manager.get(routingId)
  if (!session || !session.capabilities.hostedMcp || !session.mcpServerStatus) return []
  return await session.mcpServerStatus()
}

// ---------------------------------------------------------------------------
// Manager / cross-cutting
// ---------------------------------------------------------------------------

/**
 * Persist permission rules to the scope's settings.json and hot-reload every
 * session they can affect.
 *
 * Fan-out rule: a `user`-scope write reaches every session; a project/local
 * write only reaches sessions on that cwd. A missing `cwd` means the caller
 * could not scope it, so notify everyone rather than silently notifying no one.
 *
 * `notifySettingsChanged` is best-effort per session (a dead child, a session
 * whose engine has no hot-reload seam): the write already landed on disk, so a
 * failed refresh only costs immediacy — the next spawn reads the new rules.
 */
export function savePermissionsAndNotify(
  manager: SessionManager,
  scope: PermissionScope,
  permissions: ClaudePermissions,
  cwd?: string
): void {
  saveClaudePermissions(scope, permissions, cwd)
  manager.forEach((session) => {
    if (!cwd || session.cwd === cwd || scope === 'user') {
      session.notifySettingsChanged?.().catch(() => {})
    }
  })
}

/** cli.js polls the global config every 1 s; refresh after it has surely picked the change up. */
export const TRUST_REFRESH_DELAY_MS = 2000

/**
 * Trust or untrust the workspace and, once, TRUST_REFRESH_DELAY_MS later, make
 * every running Claude session on the same project key rebuild its permission
 * rules (`apply_flag_settings({})`). Resolves with the new state without
 * waiting for the refresh; a failed refresh only costs immediacy.
 */
export async function setWorkspaceTrustAndNotify(
  manager: SessionManager,
  cwd: string,
  trusted: boolean
): Promise<WorkspaceTrust> {
  const state = await setWorkspaceTrust(cwd, trusted)
  const key = claudeProjectKey(cwd)
  // A timer callback that throws is an uncaught exception in the main process: guard each session.
  const timer = setTimeout(() => {
    manager.forEach((session) => {
      try {
        if (session.engineId === 'claude' && claudeProjectKey(session.cwd) === key) {
          session.notifySettingsChanged?.().catch(() => {})
        }
      } catch (err) {
        logger.warn('WorkspaceTrust', 'Trust refresh skipped a session', err)
      }
    })
  }, TRUST_REFRESH_DELAY_MS)
  timer.unref?.()
  return state
}

// Transcript retention window (~/.claude/settings.json#cleanupPeriodDays)
export function setCleanupPeriod(manager: SessionManager, days: number): void {
  saveCleanupPeriodDays(days)
  // Hot-reload running CLI sessions so the new retention applies immediately.
  manager.forEach((session) => {
    session.notifySettingsChanged?.().catch(() => {})
  })
}

/**
 * Turn Claude Code's `disableAutoMode` on or off (ADR-050). The argument is
 * remote-reachable, so only a boolean is accepted. The event carries what the
 * file says afterwards, not the argument. A refusal to write (a malformed
 * settings file) propagates as the rejection and emits nothing.
 *
 * No running session's mode changes here. The nudge makes each running Claude
 * session re-read its settings now instead of when its file watcher fires, so a
 * later switch to auto is answered from the new value; cli.js re-reads rules on
 * a settings change, not the mode (`ClaudeSession.notifySettingsChanged`), so a
 * session already in auto keeps it until its next run. Claude sessions only: it
 * is not opencode's or pi's setting.
 */
export function setClaudeAutoModeDisabled(manager: SessionManager, disabled: unknown): void {
  if (typeof disabled !== 'boolean') throw new Error('disabled must be a boolean')
  saveClaudeDisableAutoMode(disabled)
  emitEvent('config:claude-auto-mode-changed', [
    claudeAutoModeDisabled(loadClaudePermissions('user'))
  ])
  manager.forEach((session) => {
    if (session.engineId === 'claude') session.notifySettingsChanged?.().catch(() => {})
  })
}

/**
 * The Skills dialog's list for one session: that session's own `discoverSkills` (its
 * engine's skills plus the shared catalog, `claudeOnly` filled in for non-Claude
 * engines). With no live session under `routingId` (the dialog opened on a folder or
 * a cold session) it is the catalog for `cwd`, which is what a Claude session there loads.
 */
export async function loadSkillDetails(
  manager: SessionManager,
  routingId: string | null | undefined,
  cwd: string
): Promise<SkillInfo[]> {
  const session = routingId ? manager.get(routingId) : undefined
  if (session?.discoverSkills) return session.discoverSkills(session.cwd || cwd)
  return resolveClaudeSkillCatalog(cwd).entries.map((e) => claudeSkillEntryToInfo(e))
}

/**
 * Persist session config and broadcast the change to every client.
 *
 * SyncCore phase 4c deleted the `notifyMainWindow` split. The desktop caller used
 * to be skipped on the theory that its renderer "already knew locally", which was
 * the delivery privilege in miniature: it meant the one client that could NOT be
 * corrected by the broadcast was the one whose optimistic write might be wrong.
 * The payload is a whole-config replace, so the echo is idempotent for the writer
 * and authoritative for everyone else — except `sessionEngines`, which merges per
 * key over canonical's map, exactly as the DB write does (`saveSessionConfig` only
 * upserts). A client's map is its own snapshot: echoing it raw would drop a
 * session another client or the host created a moment ago from every replica
 * while its DB row stays, so the two would disagree until a restart.
 */
export function saveSessions(config: UISessionConfig): void {
  saveSessionConfig(config)
  // An engine this build does not ship (a stale client still naming `codex`) is not stored
  // (`saveSessionConfig`), so it is not echoed into every replica's map either.
  const echo = config.sessionEngines
    ? {
        ...config,
        sessionEngines: {
          ...syncCore.getCanonicalState().sessionEngines,
          ...Object.fromEntries(
            Object.entries(config.sessionEngines).filter(([, meta]) => isEngineId(meta?.engineId))
          )
        }
      }
    : config
  emitEvent('config:sessions-changed', [echo])
}

/**
 * Persist UI settings, whichever surface (desktop IPC or remote WebSocket) saved
 * them: strip the engine/vendor-owned fields (sandbox/proxy/anthropicEndpoint/
 * modelOverride, which live in engines/claude.json / vendors/anthropic.json now),
 * normalise, persist, re-apply the proxy/endpoint/model env, and emit
 * `config:settings-changed`. The core side effects of the settings themselves
 * (usage and analytics intervals, log filter, session idle timeout) run in
 * `applySettings` (`services/app-settings-apply.ts`), driven by that event, so a
 * save, the settings.json watcher and boot all behave the same. There is no
 * per-surface difference: the broadcast reaches every client including the one
 * that saved (see `saveSessions`).
 */
export function saveUiSettings(incomingSettings: UISettings): void {
  // Strip engine/vendor-owned fields (sandbox, proxy, anthropicEndpoint, modelOverride)
  // that have moved to engines/claude.json and vendors/anthropic.json
  const raw = incomingSettings as Record<string, unknown>
  const settings: UISettings = Object.fromEntries(
    Object.entries(raw).filter(
      ([k]) => !['sandbox', 'proxy', 'anthropicEndpoint', 'modelOverride'].includes(k)
    )
  )
  // The context-pressure setting is checked here, at the one door every client writes
  // through: a bad mode or threshold from a remote client or a hand-edit is replaced by a
  // valid one, not stored (the watcher normalises on read as well).
  if (settings.contextPressure !== undefined) {
    settings.contextPressure = normalizeContextPressure(settings.contextPressure)
  }
  // Host-owned (`HOST_OWNED_SETTINGS`): the checkout a desktop rebuild runs code
  // from, and which ClaudeUI releases the host offers and whether it downloads
  // them. `config` is a base remote grant, so no client sets these through here:
  // what the host has saved is kept whatever the client sent, and a key it never
  // saved stays unset (so it keeps following its default). Only the admin
  // commands `app-update:set-source` / `app-update:set-settings` write them.
  for (const key of HOST_OWNED_SETTINGS) {
    const value = savedAppSetting(key)
    if (value !== undefined) settings[key] = value
    else delete settings[key]
  }
  saveSettings(settings)
  // Re-apply proxy/endpoint/model from the engine/vendor stores (source of truth is there). Not an
  // app-settings effect, which is why it is not in `applySettings`.
  {
    const engCfg = loadEngineConfig('claude')
    const venCfg = loadVendorConfig('anthropic')
    applyProxyEnv(engCfg.proxy).catch((err) =>
      logger.error('Proxy', `Failed to apply proxy settings: ${err}`)
    )
    applyEndpointEnv(venCfg.endpoint)
    applyModelEnv(venCfg.modelOverride)
  }
  emitEvent('config:settings-changed', [settings])
}

// ---------------------------------------------------------------------------
// Stateless
// ---------------------------------------------------------------------------

/**
 * `automode:judge-model-support` — which judge-picker values ClaudeUI can call
 * for the engine's auto-mode judge (ADR-081 §3), for the Settings picker.
 * Token-free: `describeJudgeModels` checks credentials for presence only, so a
 * remote caller learns a yes/no and the resolver's own copy, never a key.
 * Arguments arrive from the renderer or the web client, so they are checked.
 */
export async function judgeModelSupport(
  engineId: unknown,
  values: unknown
): Promise<Record<string, JudgeModelSupport>> {
  if (engineId !== 'opencode' && engineId !== 'pi') {
    throw new Error(`judge-model-support: unsupported engine ${JSON.stringify(engineId)}`)
  }
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string')) {
    throw new Error('judge-model-support: values must be an array of strings')
  }
  return describeJudgeModels(engineId, values as string[])
}

/**
 * `automode:judge-route-resting` — when the route a judge model would take recovers from a rate
 * limit (`judge-cooldown.ts`), for the Settings picker's "resting until …" hint. The route is
 * resolved WITHOUT the resting wrapper (`makeSessionJudgeTransport` hides a resting route as
 * unavailable, which would hide the time too), for `accountId` when one is named — the fallback
 * judge's ChatGPT account — else the active one, and the answer is only its cooldown: the token
 * the resolver fetched is dropped here. A model or account ClaudeUI cannot route, or a resolver
 * that fails, is `null` (nothing to report), never an error.
 */
export async function judgeRouteResting(
  engineId: unknown,
  model: unknown,
  accountId?: unknown
): Promise<{ until: number } | null> {
  if (engineId !== 'opencode' && engineId !== 'pi') {
    throw new Error(`judge-route-resting: unsupported engine ${JSON.stringify(engineId)}`)
  }
  if (typeof model !== 'string') {
    throw new Error('judge-route-resting: model must be a string')
  }
  // A web client serialises an omitted trailing argument as null.
  if (accountId !== undefined && accountId !== null && typeof accountId !== 'string') {
    throw new Error('judge-route-resting: accountId must be a string')
  }
  const account = typeof accountId === 'string' && accountId !== '' ? accountId : undefined
  try {
    const resolved = account
      ? await resolveJudgeRoute(engineId, model, {}, { chatgptAccountId: account })
      : await resolveJudgeRoute(engineId, model)
    if (!resolved.ok) return null
    const until = coolingUntil(judgeRouteKey(resolved.route))
    return until === undefined ? null : { until }
  } catch {
    return null
  }
}

export async function listDirEntries(dirPath: string): Promise<{
  entries: Array<{ name: string; isDirectory: boolean }>
  isRoot: boolean
  resolvedPath: string
}> {
  // Nothing typed yet (the remote picker's opening state): seed the host's home
  // directory. Must branch BEFORE readdir — `readdir('')` throws into the empty
  // shape below, and `path.resolve('')` would answer the process cwd, which for
  // a packaged host is meaningless to the client. No capability change: fs-read
  // already lists any path by name.
  const target = dirPath || os.homedir()
  try {
    const entries = await fs.promises.readdir(target, { withFileTypes: true })
    const HIDDEN_NAMES = new Set([
      'node_modules',
      '.git',
      '.DS_Store',
      '__pycache__',
      '.next',
      '.cache'
    ])
    const result: Array<{ name: string; isDirectory: boolean }> = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') || HIDDEN_NAMES.has(entry.name)) continue
      result.push({
        name: entry.name,
        isDirectory: entry.isDirectory() || entry.isSymbolicLink()
      })
    }
    // Sort: directories first, then alphabetical within each group
    result.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })
    // Check if this directory is a filesystem root (parent resolves to itself)
    // Return resolved path in POSIX format so renderer can rewrite relative dirs
    const resolved = path.resolve(target)
    const isRoot = path.dirname(resolved) === resolved
    const resolvedPosix = resolved.replace(/\\/g, '/').replace(/\/$/, '')
    return { entries: result, isRoot, resolvedPath: resolvedPosix }
  } catch {
    return { entries: [], isRoot: false, resolvedPath: '' }
  }
}

const DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'

/**
 * Reachable filesystem roots. On win32 there is no API to enumerate them, so
 * every letter is probed concurrently and the ones that answer are kept — an
 * unmapped letter simply throws ENOENT. POSIX has exactly one root.
 *
 * Each probe is bounded at 1.5 s ON ITS OWN. `access` against a stale mapped
 * network drive stays pending for the SMB timeout, and `home` + `hostname` ride
 * the same `listPlaces` promise — so one dead mapping would otherwise stall the
 * whole rail, header included. A letter that misses the bound drops out; every
 * fast letter still appears.
 */
async function probeDrives(): Promise<string[]> {
  if (process.platform !== 'win32') return ['/']
  const PROBE_TIMEOUT_MS = 1500
  const probes = await Promise.all(
    [...DRIVE_LETTERS].map(async (letter) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const reachable = await Promise.race([
          fs.promises.access(`${letter}:\\`).then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS)
          })
        ])
        return reachable ? `${letter}:/` : null
      } catch {
        return null
      } finally {
        // Losing the race leaves the timer armed, and an armed timer holds the
        // event loop open — which for the bun-compiled server means a process
        // that will not exit. `clearTimeout` rather than `unref`: it behaves the
        // same on every runtime this file is built for.
        clearTimeout(timer)
      }
    })
  )
  return probes.filter((d): d is string => d !== null)
}

/**
 * The picker's places rail (ADR-046): where a browse can start, as opposed to
 * `listDirEntries`, which answers what is inside one directory.
 *
 * No capability change — this rides `fs-read` with the listing itself, and the
 * home path plus drive roots are strictly weaker than the arbitrary-path
 * listing that channel already grants. Best-effort throughout: a failure hides
 * one rail entry, so nothing here is allowed to throw.
 */
export async function listPlaces(): Promise<ListPlacesResult> {
  let home: string
  try {
    const posix = os.homedir().replace(/\\/g, '/')
    // Trailing-slash strip mirrors `listDirEntries`' resolvedPath — but a
    // one-character home ('/') is the path, not a separator to trim.
    home = posix.length > 1 ? posix.replace(/\/$/, '') : posix
  } catch {
    home = ''
  }
  let hostname: string
  try {
    hostname = os.hostname()
  } catch {
    hostname = ''
  }
  let drives: string[]
  try {
    drives = await probeDrives()
  } catch {
    drives = []
  }
  return { home, hostname, drives }
}

/**
 * Save the fields the user changed into the `sandbox` block of Claude Code's user settings file
 * (ADR-009). The argument is remote-reachable, so the module's patch parser vets it. The event
 * carries what the file holds afterwards, not the patch; a read that fails emits nothing, and so
 * does a refused write (it propagates as the rejection). No running session is nudged: Claude
 * Code's own file watcher does whatever it does with the change, as in the terminal.
 */
export function setClaudeSandbox(value: unknown): void {
  const patch = parseSandboxPatch(value)
  saveClaudeSandbox(patch)
  const state = readClaudeSandboxState()
  if (state) emitEvent('config:claude-sandbox-changed', [state])
}
