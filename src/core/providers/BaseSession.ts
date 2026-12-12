import type { HostWindowHandle } from '../host'
import type {
  AttachmentRef,
  AttachmentUpload,
  ChatMessage,
  ContentBlock,
  ImageMediaType,
  SessionStatus,
  EngineId,
  ApprovalDecision,
  PermissionSuggestion,
  ModelCostEntry,
  QueuedItem,
  SessionConfig
} from '../../shared/types'
import type { ResolvedCapabilities } from '../../shared/model-capabilities'
import type { ISession, NonUserItem, VoiceEndpoint } from './ISession'
import { SessionQueue } from './session-queue'
import { TurnOriginLedger } from './turn-origin-ledger'
import { clientPromptReached } from './client-prompt-observer'
import {
  BlockedCallLedger,
  blockedCallNudge,
  NUDGED_TO_MAIN_AGENT
} from '../automode/blocked-calls'
import { internAttachments } from '../services/blob-store'
import { dispatchedCostsByRouting } from '../services/db'
import { hasRunningDispatch } from '../services/dispatch-runs'
import { logger } from '../services/logger'
import { hasRunningMediaJob } from '../services/media-job-ledger'
import { reholdNonUserItem } from '../services/session-delivery'
import { emitEvent } from '../services/sync-host'
import type { EmitArgs, SessionEventChannel, SessionEventData } from '../shared/sync/events'
import { localVoiceServer } from '../voice/local-voice-server'

/**
 * Abstract base class holding engine-neutral plumbing shared by the three
 * session implementations (ClaudeSession, OpencodeSession, PiSession).
 *
 * Owns:
 *  - Instance fields: win (host handle), routingId, cwd, messageHistory, inactivity timer
 *  - protected send() — one emission through the funnel, to every subscriber
 *  - The queue of record (ADR-053), the user-stop window (ADR-090), the blocked-call
 *    ledger and the dispatched-cost map
 *  - getMessages() / setInactivityTimeout() / baseStatusFields() — common ISession parts
 *
 * Subclasses must implement:
 *  - abstract readonly engineId, capabilities and willQueue
 *  - All remaining ISession methods (run, interrupt, cancel, resolveApproval, etc.)
 *  - dispose() — resource teardown
 */
export abstract class BaseSession implements ISession {
  // ---------------------------------------------------------------------------
  // Instance fields
  // ---------------------------------------------------------------------------
  //
  // `addExtraWindow` / `removeExtraWindow` / `getExtraWindows` were DELETED by
  // SyncCore phase 4c. "Extra window" was the shape the delivery privilege took:
  // the desktop renderer was the fan-out target, and every other client had to be
  // dressed up as a fake `BrowserWindow` to receive anything. Clients are uniform
  // subscribers now — `addSyncSubscriber` in `services/sync-host.ts`.

  /**
   * The host's window, as a HOST HANDLE — never a delivery target (4c deleted
   * that; see {@link send}). `null` when the app runs windowless
   * (`CLAUDEUI_NO_WINDOW=1`, phase 4d): a session created by a WebSocket client
   * spawns, streams and queues identically. Voice capture was the one thing that
   * used it; it has since moved into the renderer (`core/services/voice-relay.ts`
   * relays it), so no engine reads this handle today.
   */
  protected win: HostWindowHandle | null
  /** Mutable: SessionManager.rekey() writes this when the session UUID arrives. */
  routingId: string
  readonly cwd: string
  protected messageHistory: ChatMessage[] = []
  protected inactivityTimer: ReturnType<typeof setTimeout> | null = null
  protected inactivityTimeoutMs = 15 * 60 * 1000
  /**
   * Cross-engine dispatched cost (ADR-033 Slice C), keyed `${engineId}:${modelId}`.
   * Accumulated per-dispatch-turn (NOT cumulative snapshots, unlike the
   * engines' own cost fields — see addDispatchedCost's doc comment), durable
   * across reloads via seedDispatchedCosts(). Kept separate from each engine's
   * own costBaseUsd/modelCostBase — dispatched spend is reported as its own
   * tagged rows (ModelCostEntry.dispatched), never folded into the headline
   * totalCostUsd (product decision — see the TopBar breakdown).
   */
  protected dispatchedCosts = new Map<
    string,
    { engineId: EngineId; modelId: string; costUsd: number }
  >()

  /**
   * Queue of record for prompts sent while this session is busy (ADR-053).
   * Every transition broadcasts the FULL list on `session:queue-changed`, so
   * the desktop renderer and every remote client converge on the same queue.
   */
  protected readonly queue = new SessionQueue((items) =>
    this.send('session:queue-changed', { items })
  )

  /**
   * Auto-mode blocks the user can approve after the fact (ADR-091 part 6),
   * and the one-shot grants approving them made — this session's, its
   * children's and its dispatch targets' (`DispatchContext.blockedCalls`).
   * Memory only: a grant never outlives this object.
   */
  readonly blockedCalls = new BlockedCallLedger((toolUseId, review) =>
    this.send('session:tool-review', { toolUseId, review })
  )

  /** Taint and agent-turn budget for non-user deliveries (slice 1a). */
  readonly originLedger = new TurnOriginLedger()

  /**
   * Non-user items an engine took ("started"/"queued") that the model has not
   * read yet, by the engine's own id for them (a Claude frame uuid, an opencode
   * inbox id). If the engine then loses or refuses one, it goes back to the held
   * inbox ({@link reholdNonUser}) instead of vanishing with the process.
   */
  protected readonly pendingNonUser = new Map<string, NonUserItem>()

  /** Serializes {@link flushQueuedItems} against overlapping boundary signals. */
  private flushingQueue = false

  /**
   * A boundary fired while a flush was mid-forward. Remembered rather than
   * dropped — see {@link flushQueuedItems}.
   */
  private queueFlushRerun = false

  /** The user-stop window (ADR-090) — see {@link beginUserStop}. */
  private userStopPending = false

  constructor(routingId: string, win: HostWindowHandle | null, cwd: string) {
    this.routingId = routingId
    this.win = win
    this.cwd = cwd
    // The user's own queued prompt is what ends the "agent text since the user
    // spoke" stretch — when the engine takes it, not when it is typed.
    this.queue.onConsumed = (item) => {
      const hostInstruction = item.origin === 'host-instruction'
      const agentBrief = this.queue.isBrief(item)
      this.originLedger.userPrompt({ hostInstruction, agentBrief })
      if (!hostInstruction && !agentBrief) clientPromptReached(this.routingId)
    }
  }

  // ---------------------------------------------------------------------------
  // Abstract members — subclasses must implement
  // ---------------------------------------------------------------------------

  abstract readonly engineId: EngineId
  abstract readonly capabilities: ResolvedCapabilities
  abstract readonly willQueue: boolean
  /** Is the engine process (or connection) up? Engines that can tell implement it (`ISession`). */
  isEngineLive?(): boolean
  abstract getSessionId(): string | null
  abstract run(
    prompt: string | null,
    attachments?: AttachmentUpload[],
    clientUserMessageId?: string
  ): Promise<void>
  abstract interrupt(): Promise<void>
  abstract cancel(): void
  abstract resolveApproval(
    requestId: string,
    decision: ApprovalDecision,
    answers?: Record<string, string>,
    updatedPermissions?: PermissionSuggestion[]
  ): void
  /**
   * How this engine takes a live change of each `SessionConfig` field: its setter, or `null`
   * when it has none. The mapped type is the point: a new `SessionConfig` field does not
   * compile in any engine until it says which. A property (not a method) is safe because
   * `applyConfig` only runs after construction.
   */
  protected abstract readonly liveConfig: {
    [K in keyof Required<SessionConfig>]:
      ((value: Required<SessionConfig>[K]) => void | Promise<void>) | null
  }
  abstract dispose(): void

  // ---------------------------------------------------------------------------
  // Concrete shared implementations
  // ---------------------------------------------------------------------------

  /**
   * Apply order, a rank per `SessionConfig` field (the compiler wants every key): a model
   * change clears opencode's variant, so the variant comes after it.
   */
  private static readonly CONFIG_RANK: Record<keyof Required<SessionConfig>, number> = {
    model: 0,
    permissionMode: 1,
    effort: 2,
    thinkingMode: 3,
    reasoningVariant: 4
  }

  private static readonly CONFIG_ORDER = (
    Object.keys(BaseSession.CONFIG_RANK) as (keyof SessionConfig)[]
  ).sort((a, b) => BaseSession.CONFIG_RANK[a] - BaseSession.CONFIG_RANK[b])

  async applyConfig(patch: SessionConfig): Promise<void> {
    for (const key of BaseSession.CONFIG_ORDER) {
      const value = patch[key]
      if (value === undefined) continue
      const handler = this.liveConfig[key] as ((v: typeof value) => void | Promise<void>) | null
      await handler?.(value)
    }
  }

  getMessages(): ChatMessage[] {
    return this.messageHistory
  }

  /**
   * Voice input for every engine without a transcription server of its own: the
   * host's on-device worker (ADR-101). Claude overrides this: on a patched binary
   * its cloud dictation (ADR-127), and this otherwise. Gated by
   * `capabilities.voice`, which is true for these
   * engines only on a host the speech pack supports; the pack itself may still be
   * missing, which `localVoiceServer.acquire()` reports as `VoicePackMissingError`
   * for the relay to turn into the download offer.
   */
  async voiceStartServer(): Promise<VoiceEndpoint> {
    return { kind: 'socket', ...(await localVoiceServer.acquire()) }
  }

  /**
   * Default implementation for engines that do not support the sideQuestion
   * capability. Always returns null — callers check `capabilities.sideQuestion`
   * before invoking.
   */
  async askSideQuestion(_question: string): Promise<string | null> {
    return null
  }

  /**
   * Approve one auto-mode block after the fact (ADR-091 part 6). The ledger
   * grants the call's next identical attempt once; the nudge goes to the
   * nearest live agent on the path from the blocked agent up (the engine
   * family's `deliver`), else to this session's own agent — returned as the
   * `prompt` the caller sends through the composer's path, so it queues behind
   * a busy turn. The review is then marked with where the nudge went.
   */
  approveBlocked(toolUseId: string): { prompt: string | null } | undefined {
    const call = this.blockedCalls.approve(toolUseId)
    if (!call) return undefined
    const deliveredTo = call.deliver?.(call) ?? null
    this.blockedCalls.markApproved(toolUseId, call.review, deliveredTo ?? NUDGED_TO_MAIN_AGENT)
    return { prompt: deliveredTo ? null : blockedCallNudge(call) }
  }

  setInactivityTimeout(ms: number): void {
    this.inactivityTimeoutMs = ms
    if (!this.willQueue) this.resetInactivityTimer()
  }

  // ---------------------------------------------------------------------------
  // Queue of record (ADR-053) — engine-neutral policy, per-engine transports
  // ---------------------------------------------------------------------------

  get queuedItems(): QueuedItem[] {
    return this.queue.pending()
  }

  /**
   * The still-queued prompts as ordinary user turns, stamped with the time
   * they were queued — what a delegated judge (a pi child, a pi/opencode
   * dispatch target) reads beside this session's transcript (ADR-091 §4). A
   * prompt typed while this session waits on a foreground child is the
   * user's own word, merely not delivered to this session's model yet.
   */
  queuedUserTurns(): ChatMessage[] {
    return this.queue.pending().map((item) => ({
      id: `queued:${item.itemId}`,
      role: 'user',
      content: [{ type: 'text', text: item.text }],
      timestamp: this.queue.queuedAt(item) ?? Date.now()
    }))
  }

  enqueuePrompt(
    text: string,
    attachments?: AttachmentUpload[],
    refs: AttachmentRef[] | undefined = internAttachments(attachments),
    origin?: 'host-instruction' | 'agent-brief'
  ): void {
    const item = this.queue.add(text, attachments, refs, origin)
    this.queue.emit()
    this.onPromptQueued(item)
  }

  /**
   * What happens the instant an item lands in the queue.
   *
   * The default HOLDS it: pi's steer/coalesce posts are unrecallable the moment
   * they land, so forwarding at keypress would leave a zero-length take-back
   * window. PiSession forwards from {@link flushQueuedItems} at the next observed
   * sub-turn boundary instead. ClaudeSession overrides this to push straight
   * into cli.js's native queue, which already has real sub-turn timing AND a real
   * per-item dequeue. OpencodeSession overrides it too: it posts the item to
   * opencode's inbox at once, which supports a per-item DELETE.
   */
  protected onPromptQueued(_item: QueuedItem): void {
    // Held until a boundary — see the doc comment.
  }

  /**
   * Hand ONE held item to the engine. The default is an ordinary prompt — for
   * opencode and pi a send during a running turn IS the steer, so `run()` picks
   * the right transport on its own.
   *
   * Delivery is reported through the queue, not the return value: leaving the
   * item `queued` tells {@link flushQueuedItems} nothing landed.
   */
  protected forwardQueuedItem(item: QueuedItem): Promise<void> {
    return this.run(item.text, this.queuedUploads(item))
  }

  /**
   * The bytes a queued item's attachments were uploaded with. Every engine's
   * drain path reads them HERE, never off `item.attachments`: the item is the
   * broadcast shape and carries blob refs only (ADR-087).
   */
  protected queuedUploads(item: QueuedItem): AttachmentUpload[] | undefined {
    return this.queue.uploadsFor(item)
  }

  /**
   * Forward every held item, oldest first, at an engine sub-turn boundary.
   *
   * Serialized — only one flush runs at a time — but a boundary that lands
   * while a forward is in flight is REMEMBERED, not dropped, and costs one
   * more pass once the in-flight flush settles.
   *
   * Dropping it (the original behaviour) stranded items, because the running
   * pass does NOT necessarily pick them up: a forward the engine refused
   * leaves its item `queued` and breaks the loop, and the boundary that was
   * swallowed is frequently the last one this turn — `turn end` in particular
   * emits nothing after itself. The item then sat visible-but-dead on every
   * client's queue card until the user sent something else. The concrete race:
   * a mid-turn steer is still awaiting the engine when the turn ends; the
   * turn-end call returns early; the steer is refused (no turn to steer); and
   * nothing ever retries it as a fresh turn.
   *
   * Termination: the rerun flag is set only by an incoming boundary and is
   * coalesced (one extra pass however many boundaries arrive during a pass),
   * so passes are bounded by real engine events.
   */
  protected async flushQueuedItems(): Promise<void> {
    if (this.flushingQueue) {
      this.queueFlushRerun = true
      return
    }
    this.flushingQueue = true
    try {
      do {
        this.queueFlushRerun = false
        for (let item = this.queue.nextUnforwarded(); item; item = this.queue.nextUnforwarded()) {
          this.queue.markForwarded(item)
          await this.forwardQueuedItem(item)
          // Delivery is acknowledged by the engine's own post-success path
          // (onPromptDelivered). Still pending here means the send failed —
          // which already surfaced `session:error` — so put the item back in
          // the recallable pool and stop; the next boundary (including one
          // that arrived during this await) retries it. Never mark it
          // consumed: that would paint a message into the transcript that the
          // engine never received.
          if (item.state === 'queued') {
            this.queue.unmarkForwarded(item)
            break
          }
        }
      } while (this.queueFlushRerun)
    } finally {
      this.flushingQueue = false
      this.queueFlushRerun = false
    }
  }

  /**
   * A prompt reached the engine. Consumes the matching queued item and
   * broadcasts; a no-op for ordinary never-queued sends, so engines can call it
   * from their single post-send success path.
   */
  protected onPromptDelivered(prompt: string): void {
    if (this.queue.consumeByText(prompt)) this.queue.emit()
  }

  async recallQueued(): Promise<{ recalled: string[]; notRecalled: number }> {
    const recalled: string[] = []
    let notRecalled = 0
    for (const item of this.queue.pending()) {
      if (await this.tryRecallQueuedItem(item)) {
        this.queue.setState(item, 'recalled')
        recalled.push(item.text)
      } else {
        notRecalled++
      }
    }
    this.queue.emit()
    return { recalled, notRecalled }
  }

  /**
   * Can this item still be taken back? Default (opencode/pi): only while core
   * still holds it — once forwarded the engine owns it. ClaudeSession asks
   * cli.js instead, since cli.js's queue is the holder there.
   */
  protected async tryRecallQueuedItem(item: QueuedItem): Promise<boolean> {
    return !this.queue.isForwarded(item)
  }

  /**
   * The engine stopped serving this session (disconnect / teardown, ADR-045).
   * Whatever is still queued can never run — cli.js's queue died with its
   * process, and a held item has no engine left to forward to — so recall it
   * and say so. Nothing is restored into any input: only an explicit user
   * take-back returns text to the client (ADR-053).
   */
  protected recallQueuedOnEngineLoss(): void {
    for (const item of this.queue.pending()) this.queue.setState(item, 'recalled')
    this.queue.emit()
    this.reholdAllNonUser('the session ended')
  }

  /**
   * Take a non-user item back from an engine that did not read it: out of
   * {@link pendingNonUser}, its note (if one was painted) retracted, back in the
   * held inbox, and the user told — like the user-queue path does. No-op for an
   * id that is not pending, so every loss signal may call it. `quiet` is for an
   * object that has already been replaced under its routing id (it must not
   * emit there).
   */
  protected reholdNonUser(id: string, why: string, quiet = false): void {
    const item = this.pendingNonUser.get(id)
    if (!item) return
    this.pendingNonUser.delete(id)
    try {
      reholdNonUserItem(this, item)
    } catch (err) {
      logger.warn(
        'BaseSession',
        `re-holding a message from ${item.from.key} failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
    if (quiet) return
    if (this.messageHistory.some((m) => m.id === id)) {
      this.messageHistory = this.messageHistory.filter((m) => m.id !== id)
      this.send('session:messages-retracted', { messageIds: [id] })
    }
    this.send(
      'session:warning',
      `A message from "${item.from.title || 'another session'}" was not delivered: ${why}. It is held for your next turn.`
    )
  }

  protected reholdAllNonUser(why: string, quiet = false): void {
    for (const id of [...this.pendingNonUser.keys()]) this.reholdNonUser(id, why, quiet)
  }

  /** Public wrapper over the protected send() — see ISession.emit doc comment. */
  emit<C extends SessionEventChannel>(channel: C, data: SessionEventData<C>): void {
    this.send(channel, data)
  }

  /**
   * Accumulate one cross-engine dispatched-agent turn's spend (ADR-033 Slice
   * C) — see ISession.addDispatchedCost's doc comment for the calling
   * convention. Unlike the engines' own cost accumulators (which REPLACE from
   * a cumulative-within-process snapshot, see ClaudeSession/OpencodeSession's
   * costBaseUsd/liveTotalCostUsd split), dispatched turn costs arrive as
   * discrete PER-TURN values (cross-engine-dispatcher.ts's turnCostUsd) — so
   * this is a plain `+=`. Re-emits a fresh status line so the TopBar tooltip
   * updates live, via the engine-specific hook below (BaseSession has no
   * status-line builder of its own).
   */
  addDispatchedCost(engineId: EngineId, modelId: string, costUsd: number): void {
    const key = `${engineId}:${modelId}`
    const existing = this.dispatchedCosts.get(key)
    this.dispatchedCosts.set(key, {
      engineId,
      modelId,
      costUsd: (existing?.costUsd ?? 0) + costUsd
    })
    this.onDispatchedCostsChanged()
  }

  /**
   * Hook fired after addDispatchedCost/seedDispatchedCosts change
   * dispatchedCosts — subclasses override to re-emit their status line
   * (`this.send('session:status-line', this.buildStatusLineFromAccumulators())`
   * for Claude, `this.sendStatusLine()` for opencode). No-op by default so a
   * hypothetical future engine that never seeds/emits doesn't need to care.
   */
  protected onDispatchedCostsChanged(): void {
    // Intentionally empty — see doc comment.
  }

  /** Current dispatched-cost rows as ModelCostEntry[], each tagged `dispatched: true`. */
  protected dispatchedCostEntries(): ModelCostEntry[] {
    return [...this.dispatchedCosts.values()].map((entry) => ({
      engineId: entry.engineId,
      modelId: entry.modelId,
      costUsd: entry.costUsd,
      dispatched: true
    }))
  }

  /**
   * Seed dispatchedCosts from durable storage (ADR-033 Slice C — cost survives
   * reloads, mirroring Slice B's costBaseUsd seeding). REPLACES the map
   * (never adds) — safe to call at most-once-per-object-lifetime call sites
   * (ClaudeSession's constructor; OpencodeSession's replayStoredHistory,
   * itself gated to run once). Keyed by `this.routingId` — the STABLE id a
   * later reopen/resume will construct the session object with (a fresh
   * session's temporary pre-rekey id naturally has zero rows; SessionManager.
   * rekey() carries any dispatch already recorded under it forward via
   * renameUsageEventParent, so the eventual stable id sees them here).
   *
   * Best-effort: called bare from session-construction paths (ClaudeSession's
   * constructor, OpencodeSession's replayStoredHistory) — a DB open/query
   * failure must never break session creation over a cosmetic feature, so
   * failures are swallowed and logged (same pattern as SessionManager.rekey's
   * renameUsageEventParent call).
   */
  protected seedDispatchedCosts(): void {
    try {
      const rows = dispatchedCostsByRouting(this.routingId)
      this.dispatchedCosts = new Map(
        rows.map((row) => [
          `${row.targetEngine}:${row.targetModel}`,
          { engineId: row.targetEngine as EngineId, modelId: row.targetModel, costUsd: row.costUsd }
        ])
      )
    } catch (err) {
      logger.warn(
        'BaseSession',
        `seedDispatchedCosts failed (dispatched-cost breakdown starts empty): ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  // ---------------------------------------------------------------------------
  // Protected helpers
  // ---------------------------------------------------------------------------

  /**
   * Is something running for this session that its idle timer must outlast? A running
   * X-Agent (ADR-105 §3) or media job (`generate_image`/`generate_video`): the timer's `cancel()` would drop the session object the run
   * reports into. The engines' `resetInactivityTimer` overrides all consult this; pi adds
   * its own background agents.
   */
  protected idleTimerHeld(): boolean {
    return hasRunningDispatch(this.routingId) || hasRunningMediaJob(this.routingId)
  }

  /**
   * The last X-Agent of this session ended: arm the idle timer that was held for it.
   * Does nothing for a session that is busy (its turn's end arms the timer) or whose
   * engine is down (there is nothing to time out).
   */
  rearmIdleTimer(): void {
    if (this.willQueue) return
    if (this.isEngineLive?.() === false) return
    this.resetInactivityTimer()
  }

  protected resetInactivityTimer(): void {
    this.clearInactivityTimer()
    if (this.idleTimerHeld()) return
    if (this.inactivityTimeoutMs > 0) {
      this.inactivityTimer = setTimeout(() => {
        this.cancel()
      }, this.inactivityTimeoutMs)
    }
  }

  protected clearInactivityTimer(): void {
    // accessible from ClaudeSession.cancel()
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer)
      this.inactivityTimer = null
    }
  }

  // ---------------------------------------------------------------------------
  // A user stop is not an error (ADR-090)
  // ---------------------------------------------------------------------------
  //
  // An engine tearing down a turn the user stopped may report the teardown as
  // a turn error (pi's aborted model request, opencode's MessageAbortedError,
  // a turn that fails in a race with the interrupt). That is not news to
  // the user who pressed Stop, so while the window is open the session's
  // TURN-ERROR banner is not sent; the turn-end bookkeeping still runs.
  // ClaudeSession's `wasInterrupted` is the reference rule (it predates this
  // helper and keeps its own flag). A user stop is reached only through the
  // `session:interrupt` IPC (→ `interrupt()`), so the window is user-initiated
  // by construction. The helper never touches status or processing state, and
  // it never covers auth, prompt-ack, transport-loss, guardian or judge banners.

  /**
   * `interrupt()`: open the window — only when a turn is live (a window opened
   * at idle would swallow the NEXT turn's genuine error), and BEFORE the abort
   * request is sent (the engine's error can arrive before the request's reply).
   */
  protected beginUserStop(): void {
    this.userStopPending = true
  }

  /** The stopped turn ended, a fresh turn started, or the session went away. */
  protected endUserStop(): void {
    this.userStopPending = false
  }

  /**
   * True while the window is open — the caller then sends no turn-error
   * banner. The suppressed text (an engine error string) is logged at info.
   */
  protected suppressedAfterUserStop(tag: string, message: string): boolean {
    if (!this.userStopPending) return false
    logger.info(tag, `turn error after a user stop, not shown: ${message}`)
    return true
  }

  /**
   * Build the ContentBlock[] for a locally-recorded user ChatMessage, mirroring
   * the renderer's optimistic addUserMessage (session-store.ts): attachments
   * first (image/document blocks), then a trailing text block. Keeps
   * getMessages() fidelity for image/PDF attachments (Claude and opencode; pi
   * keeps its own image-only variant — it has no document input).
   */
  protected userMessageContent(prompt: string, attachments?: AttachmentUpload[]): ContentBlock[] {
    const content: ContentBlock[] = []
    // Like every ChatMessage, the blocks carry blob refs, not bytes (pre-release
    // ADR-087, transcript blobs off the ring).
    for (const att of internAttachments(attachments) ?? []) {
      const ref = { blobId: att.blobId, bytes: att.bytes, fileName: att.fileName }
      if (att.mediaType === 'application/pdf') {
        content.push({ type: 'document', mediaType: 'application/pdf', ...ref })
      } else {
        content.push({ type: 'image', mediaType: att.mediaType as ImageMediaType, ...ref })
      }
    }
    if (prompt) content.push({ type: 'text', text: prompt })
    return content
  }

  /**
   * Broadcast a domain event to every client.
   *
   * SyncCore phase 4a: delegates to the emission funnel, so the event is appended
   * to the ring and applied to canonical state BEFORE it is delivered — the
   * ordering that makes "a snapshot at seq N contains every event through N"
   * true by construction.
   *
   * Phase 4c dropped the delivery target and the per-session window: every
   * channel a session emits is replicated or volatile, so it reaches every
   * SUBSCRIBER, and the session's own `this.win` is no longer part of the fan-out
   * (the desktop renderer is a subscriber like any other). `this.win` survives as
   * a host handle, not as a delivery target — which is why it can be `null` in a
   * windowless boot without any of this changing.
   *
   * `routingId` rides as `args[0]`, which is the wire encoding of contract 2's
   * `sessionId` — positional, not a named field (see sync-core.md §"Wire
   * encoding"). It is read fresh on every send, so a rekey mid-turn is picked up
   * without any re-registration.
   */
  protected send<C extends SessionEventChannel>(channel: C, data: SessionEventData<C>): void {
    // `SessionEventChannel` is exactly the channels whose args are `(routingId, data)`;
    // TypeScript cannot prove that for a generic `C`, so the tuple is stated once here.
    emitEvent(channel, [this.routingId, data] as EmitArgs<C>)
  }

  /**
   * Returns the engineId + capabilities fields that every subclass must merge
   * into its SessionStatus object. Keeps status construction DRY.
   */
  protected baseStatusFields(): Pick<SessionStatus, 'engineId' | 'capabilities'> {
    return {
      engineId: this.engineId,
      capabilities: this.capabilities
    }
  }
}
