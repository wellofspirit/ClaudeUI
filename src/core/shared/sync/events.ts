/**
 * The typed subscription surface for replicated + volatile channels —
 * SyncCore phase 4c (ADR-051).
 *
 * These signatures used to live on `ClaudeAPI` as ~45 `onFoo(cb)` members that
 * the preload implemented with `ipcRenderer.on` and the web `api-adapter`
 * re-implemented with `connection.on`. That was ADR-008's hand-maintained mirror:
 * two implementations of one contract, kept honest only by a typecheck of the
 * SIGNATURES. Both clients read the same {@link SyncClient} now, so there is one
 * implementation — and this map is what keeps it typed.
 *
 * Keys are the wire channel names (`src/shared/sync/channels.ts`); values are the
 * listener shape, with the positional args the funnel emits (`args[0]` is the
 * routing id for every session-scoped channel — sync-core.md §"Wire encoding").
 *
 * A channel that is CLASSIFIED but has no entry here is simply one no client
 * subscribes to; the funnel guard checks the other direction (nothing subscribes
 * to an unclassified channel).
 *
 * Host-local channels are deliberately absent: they are per-transport by nature
 * (a web client has no window chrome, no microphone, no local OAuth browser) and
 * stay on `window.api.onFoo`.
 */

import type {
  AttachmentRef,
  Automation,
  AutomationRun,
  AccountUsage,
  BashOutputData,
  BackgroundOutput,
  BlockUsageData,
  ChatMessage,
  DirectoryGroup,
  EngineId,
  GitStatusData,
  MeteringSnapshot,
  PendingApproval,
  PermissionDenialBlock,
  PermissionMode,
  QueuedItem,
  SessionResult,
  SessionStatus,
  SlashCommandInfo,
  StatusLineData,
  SubagentMessageBatchData,
  SubagentMessageData,
  SubagentToolResultData,
  TaskNotification,
  TaskProgressPatch,
  TaskStartedData,
  TodoItem,
  ToolResultImage,
  ToolReviewBlock,
  FileDiff,
  UISessionConfig,
  VoiceNoticeAction,
  VoiceNoticeTone,
  WatchUpdate
} from '../../../shared/types'
import type { ClaudeSandboxState } from '../../../shared/types/engine-config'
import type { HarnessId, HarnessInstallProgress } from '../../../shared/harness-types'
import type { VoicePackStatus } from '../../../shared/voice-pack'
import type { SessionLinksPayload } from '../../../shared/session-links'
import type { ContextPressureBanner } from '../../../shared/context-pressure'
import type { GoalState } from '../../../shared/goal'
import type { ItemStreamDelta, ItemStreamOpen, ItemStreamSeal } from './item-stream'

export interface SyncEventMap {
  // -------------------------------------------------------------------------
  // Session lifecycle + transcript
  // -------------------------------------------------------------------------
  'session:item-open': (routingId: string, data: ItemStreamOpen) => void
  'session:item-seal': (routingId: string, data: ItemStreamSeal) => void
  /**
   * A session was spawned. The payload carries the config it spawned WITH
   * (`prepareAndCreateSession`): `permissionMode`, `engineId` and the RESOLVED
   * `model`. They are optional because they are a post-phase-4 payload addition —
   * a client talking to an older host, or a replay of a committed fixture, sees
   * the `{cwd, resumeSessionId}` shape, and the reducer falls back to the existing
   * session values for every absent field. Before the addition, every client
   * except the originator (and canonical itself, hence every snapshot) folded
   * `emptySession()`'s default/claude/default over the session's real config.
   *
   * `effort` / `thinkingMode` are present ONLY when the spawning client sent an
   * `announce`. `thinkingMode` is then ALWAYS present (the client's raw pick; `null`
   * clears). `effort` is present when the client named it — the effort the host
   * spawned the process with, or `null` for a model known to take none (clears) —
   * and absent when the client did not know the model, which leaves the value
   * alone. They become the session's OWN, so a later change to the per-model
   * starting effort cannot re-label it; canonical `effort` is null only before the
   * first spawn (see the emit site's note). Absent leaves the existing value
   * alone, like every other optional field here.
   */
  'session:created': (
    routingId: string,
    data: {
      cwd: string
      resumeSessionId?: string
      /**
       * Fork/branch anchor — a JSONL line uuid (Claude) the resumed transcript is
       * TRUNCATED at, inclusive. Every client that reads that transcript for
       * itself must cut at the same line the engine did.
       */
      resumeSessionAt?: string
      /** The caller's string as given (not validated against `PermissionMode`). */
      permissionMode?: string
      engineId?: EngineId
      model?: string
      effort?: string | null
      thinkingMode?: string | null
      /**
       * Present (`'agent'`) when another session's tool started this session:
       * no client switches to it, whatever its "follow" setting says. Absent for
       * every other session, which behaves as it always did. Not folded into
       * canonical state — it only steers the clients' reaction to the event.
       */
      createdBy?: 'agent'
    }
  ) => void
  /**
   * A session was explicitly DELETED (one session, or one of the sessions a
   * project delete sweeps). Payload-free: the id is the whole fact.
   *
   * Emitted by `SyncCore.removeSession` on both surfaces, after the live session
   * is cancelled and before its files are unlinked. The reducer drops the entry
   * AND every id-keyed app-level row, which is what stops a deleted session from
   * coming back as a dangling sidebar title/pin on a client that did not delete it.
   */
  'session:removed': (routingId: string) => void
  /**
   * "Start fresh": the session's conversation was reset in place (transcript,
   * streams, todos, queue, tasks, subagents, per-session config), keeping its
   * cwd and its `sdkActive` flag.
   *
   * `permissionMode` is the mode a fresh RUN starts in, resolved by the client
   * that asked (it needs `availableModels` + the auto-mode gate, which the
   * reducer cannot see) and validated by the emitter.
   */
  'session:conversation-cleared': (
    routingId: string,
    data: { permissionMode?: PermissionMode }
  ) => void
  /**
   * Relayed for NON-queued sends only. A send that queues rides
   * `session:queue-changed` instead (ADR-053) — the old `{queued:true}` flavor is
   * retired.
   *
   * `id`/`timestamp` are minted by the EMITTER (SyncCore phase 4b) so every
   * replica agrees on the transcript's identity; they are optional because a
   * client may still be running against an older host that omits them, in which
   * case the reducer falls back to a positional id.
   */
  'session:user-message': (
    routingId: string,
    data: {
      id?: string
      timestamp?: number
      prompt: string
      /**
       * Blob REFS (ADR-087) — `sendPrompt` interns the upload before it emits,
       * so the ring and the snapshot never carry an attachment's bytes.
       */
      attachments?: AttachmentRef[]
      /**
       * `host-instruction`: the host sent this on the user's behalf (a standing
       * setting or click), so the row carries the "Sent by ClaudeUI for you"
       * marker. Absent for text the user typed.
       */
      origin?: 'host-instruction'
    }
  ) => void
  'session:message': (routingId: string, msg: ChatMessage) => void
  /**
   * Refusal-fallback retraction (docs/protocol-cc/04-system-subtypes.md §4.20). With
   * `ownerToolUseId`, a dispatched agent's: only that card's transcript and streams.
   */
  'session:messages-retracted': (
    routingId: string,
    data: { messageIds: string[]; ownerToolUseId?: string }
  ) => void
  /**
   * Tool calls streamed but cut off before cli.js confirmed them (an output-limit
   * cut, an interrupted stream): removed with their keyed result/review/denial
   * blocks from `messageId` — in the sub-agent bucket when `ownerToolUseId` is set.
   * See docs/protocol-cc/05-stream-events.md §5.9.
   */
  'session:tool-uses-retracted': (
    routingId: string,
    data: { messageId: string; toolUseIds: string[]; ownerToolUseId?: string }
  ) => void
  'session:tool-result': (
    routingId: string,
    data: {
      toolUseId: string
      result: string
      isError: boolean
      fileDiffs?: FileDiff[]
      /** Images the tool returned (see ToolResultImage). Omitted when there are none. */
      images?: ToolResultImage[]
    }
  ) => void
  /**
   * A permission judge's verdict on the tool call it judged (F18). Shaped like
   * `session:tool-result` for the same reason: it is a block that attaches to an
   * assistant message that ALREADY exists. The producer is responsible for
   * holding it until the `tool_use` has landed — the reducer drops a verdict it
   * cannot bind rather than minting a message for it.
   */
  'session:tool-review': (
    routingId: string,
    data: { toolUseId: string; review: ToolReviewBlock }
  ) => void
  /**
   * A pre-ask refusal nobody judged — a deny rule, a mode, a hook, or auto mode
   * failing to reach a verdict — on the tool call it refused. The sibling of
   * `session:tool-review`, with the same producer-holds / reducer-drops rule:
   * it binds to an assistant message that already holds the `tool_use`, and is
   * idempotent by `denialId`.
   */
  'session:permission-denial': (
    routingId: string,
    data: { toolUseId: string; denial: PermissionDenialBlock }
  ) => void
  'session:status': (routingId: string, status: SessionStatus) => void
  'session:result': (routingId: string, result: SessionResult) => void

  // -------------------------------------------------------------------------
  // Approvals (ADR-038 — event-driven ONLY)
  // -------------------------------------------------------------------------
  'session:approval-request': (routingId: string, approval: PendingApproval) => void
  /** Externally-resolved approval (opencode's deny-cascade, ADR-033). */
  'session:approval-dismiss': (routingId: string, data: { requestId: string }) => void

  // -------------------------------------------------------------------------
  // Tasks + subagents
  // -------------------------------------------------------------------------
  'session:task-progress': (routingId: string, data: TaskProgressPatch) => void
  'session:task-notification': (routingId: string, data: TaskNotification) => void
  /** Task exists and is running — see TaskStartedData for why this is needed. */
  'session:task-started': (routingId: string, data: TaskStartedData) => void
  'session:subagent-message': (routingId: string, data: SubagentMessageData) => void
  'session:subagent-message-batch': (routingId: string, data: SubagentMessageBatchData) => void
  'session:subagent-tool-result': (routingId: string, data: SubagentToolResultData) => void

  // -------------------------------------------------------------------------
  // Queue of record (ADR-053)
  // -------------------------------------------------------------------------
  /** Full queue list for a session — idempotent and replay-safe. */
  'session:queue-changed': (routingId: string, data: { items: QueuedItem[] }) => void
  /**
   * How many items from other sessions or agents sit in this session's held
   * inbox, waiting for its next turn (slice 1a). A replace, so idempotent.
   */
  'session:held-changed': (routingId: string, data: { count: number }) => void
  /**
   * An X-Agent's result could not be delivered now and waits in this session's inbox
   * (ADR-105 §3): the parent is not live, its wake cap is reached or the engine refused it.
   * A signal only — the client raises attention and notifies; `name` is the X-Agent's.
   */
  'session:dispatch-result-held': (routingId: string, data: { name: string }) => void
  /** The context-pressure banner of a session (slice 4): a replace; `null` clears it. */
  'session:context-pressure': (routingId: string, banner: ContextPressureBanner | null) => void
  /** The goal-mode state of a session (ADR-123): a replace; `null` when no goal is set. */
  'session:goal': (routingId: string, goal: GoalState | null) => void

  // -------------------------------------------------------------------------
  // Per-session config
  // -------------------------------------------------------------------------
  /**
   * The mode the session is in now. A `string`, not `PermissionMode`: a session
   * sends the mode its engine reports, unvalidated, and cli.js can name a mode
   * outside the four the client offers (`bypassPermissions`, `dontAsk`).
   */
  'session:permission-mode': (routingId: string, mode: string) => void
  /**
   * Per-session config replication. A PARTIAL patch: only the fields the setter
   * changed are present, and each is a replace. Emitted before spawn too, so a
   * model pick on one client reaches every other.
   */
  'session:config-changed': (
    routingId: string,
    patch: {
      model?: string
      effort?: string
      thinkingMode?: string
      reasoningVariant?: string | null
    }
  ) => void
  'session:status-line': (routingId: string, data: StatusLineData) => void
  /** Engine-neutral metering snapshot (Phase 7 Pass 2), alongside status-line. */
  'session:metering': (routingId: string, data: MeteringSnapshot) => void
  'session:plan': (routingId: string, todos: TodoItem[]) => void

  // -------------------------------------------------------------------------
  // Catalogs + diagnostics
  // -------------------------------------------------------------------------
  'session:slash-commands': (routingId: string, commands: SlashCommandInfo[]) => void
  'session:mcp-servers': (
    routingId: string,
    servers: Array<{ name: string; status: string }>
  ) => void
  'session:error': (routingId: string, error: string) => void
  'session:warning': (routingId: string, warning: string) => void
  'session:sandbox-violation': (routingId: string, message: string) => void
  /**
   * A credential the session needs was rejected and cannot be renewed
   * (ADR-068 §4) — the ONE auth event, from every engine that can tell a
   * rejected credential apart. opencode raises it for a
   * `ProviderAuthError` carrying a vendor, Claude for an `authentication`
   * api_error, and pi for a turn whose `errorMessage` opens with a 401/403 (the
   * only status it exposes — see `core/pi/event-mapper.ts`'s classifier).
   *
   * `providerId` is what the sign-in dialog acts on: `anthropic`, `chatgpt`, or
   * `opencode:<vendorId>` / `pi:<vendorId>` for a vendor no shared provider owns
   * (those have no flow, so the row opens Settings › Models & providers
   * instead).
   *
   * **`message` is the emitting engine's verbatim words, and emitting a
   * companion `session:error` alongside this event is FORBIDDEN** (ADR-070 §1).
   * This comment used to say the opposite — "it carries no message, the emitting
   * engine sends its own words as `session:error`" — and that sanction is
   * precisely how ADR-068 §4's "one event, one card" shipped as one event and
   * several independently-dismissable cards. The information-preservation
   * instinct was right and the delivery was wrong: the text rides here, and the
   * row discloses it in place. A guard test per engine pins the absence of the
   * duplicate. Every engine ALSO puts the same text in the transcript as an
   * `api_error` / `errorType: 'authentication'` block, so the failure has a
   * permanent, correctly-anchored home rather than a card that vanishes.
   */
  'session:auth-required': (
    routingId: string,
    data: { providerId: string; accountId?: string; message?: string }
  ) => void
  /**
   * Login status from session init: 'authenticated' | 'none'. The
   * oauth-vs-api-key distinction lives only in the auth probe's billingType
   * (ADR-014 / ADR-021).
   */
  'session:auth-source': (routingId: string, source: string) => void

  // -------------------------------------------------------------------------
  // Volatile lane (phase 5 separates these out)
  // -------------------------------------------------------------------------
  'session:bash-output': (routingId: string, data: BashOutputData) => void
  'session:background-output': (routingId: string, data: BackgroundOutput) => void

  // -------------------------------------------------------------------------
  // Watched sessions + app config
  // -------------------------------------------------------------------------
  'session:watch-update': (data: WatchUpdate) => void
  /**
   * The merged sidebar listing (claude + opencode + pi), applied as a REPLACE.
   *
   * Was payload-less — a "refetch now" every client answered with its own
   * three-query merge, which is exactly why canonical (claude-only) and the
   * clients disagreed. `directories` is optional so an OLD-shape event replays as
   * the no-op notify it used to be rather than blanking the list.
   */
  'session:directories-changed': (directories?: DirectoryGroup[]) => void
  /** The origin link table (with `grouped`) and the sidebar id of each session it names (slice 1b). A replace. */
  'session:link-changed': (data: SessionLinksPayload) => void
  'config:settings-changed': (settings: Record<string, unknown>) => void
  /**
   * Claude Code's `disableAutoMode` setting changed (ADR-050): whether the host's
   * `~/.claude/settings.json` now says `"disable"`. Carries the value the FILE holds.
   */
  'config:claude-auto-mode-changed': (disabled: boolean) => void
  /**
   * The command sandbox changed: the user-scope `sandbox` block of Claude Code's settings file
   * as the Claude page edits it, plus whether this host can run it. Carries what the FILE holds
   * after a ClaudeUI save or an outside edit.
   */
  'config:claude-sandbox-changed': (state: ClaudeSandboxState) => void
  'config:sessions-changed': (config: UISessionConfig) => void
  'git:status-update': (data: { cwd: string; status: GitStatusData }) => void
  'mockup:file-changed': (directory: string) => void
  'usage:data': (data: AccountUsage) => void
  'usage:block-data': (data: BlockUsageData) => void
  /**
   * Per-account ChatGPT rate limits changed (ADR-068 §2) — a live session pushed
   * an `account/rateLimits/updated`, or a panel-driven read finished. Deliberately
   * PAYLOAD-FREE: clients re-query `usage:chatgpt-limits`, so the map has exactly
   * one shape and one owner.
   */
  'usage:chatgpt-limits-changed': () => void
  /**
   * An account's limits reading changed, for any vendor (ADR-071 §6) — a stored
   * Claude account was read on demand, or a ChatGPT snapshot landed. PAYLOAD-FREE
   * like its ADR-068 sibling: `usage:limits` is the one shape, and it takes a
   * `refresh` flag that decides whether reading it spends anything.
   */
  'usage:limits-changed': () => void
  /**
   * The usage hub client's state or its cached remote rows moved (ADR-072 §7) —
   * a push landed, a pull stored rows, a credential was refused. PAYLOAD-FREE
   * like the two usage nudges above it: `usage-hub:status` is the one shape, and
   * it carries figures a fan-out has no business duplicating.
   */
  'usage-hub:changed': () => void
  /**
   * The harness resolver was invalidated for `id` (ADR-082 arc 2): a detection
   * or an install finished, a selection was saved, retention removed a
   * version, the update set or the updater's state moved (§6). A nudge:
   * `harness:state` / `engine:is-installed` are the shapes, and a consumer
   * debounces its re-read.
   */
  'harness:changed': (data: { id: HarnessId }) => void
  /** A managed install's progress (ADR-082 §4), at most four a second per install. */
  'harness:install-progress': (progress: HarnessInstallProgress) => void
  /**
   * The on-device speech pack's status moved (ADR-101 §6): an install started,
   * its bytes advanced (at most four a second), it finished, failed, was
   * cancelled, or the pack was removed. The whole status, so a client needs no
   * second read; `voice:pack-status` is the shape a late joiner reads.
   */
  'voice:pack-changed': (status: VoicePackStatus) => void
  /**
   * An engine's model catalog became available after main had answered a
   * client with a degraded empty one (today: pi's probe failed, or boot's
   * invalidations kept killing it, and a later probe filled it). A nudge:
   * `session:get-engine-models` (asked for `engineId`) is the shape, and a
   * client reloads that engine's models. Never fired by a warm-cache read, so
   * that reload cannot loop.
   */
  'engine:models-changed': (data: { engineId: EngineId }) => void
  /**
   * An API key was stored or removed in the vault (a key typed in, an engine's
   * own key adopted, a provider removed or disconnected). A nudge carrying
   * neither the provider nor the key: the Usage Analytics tab re-reads
   * `openrouter:status` to learn whether its OpenRouter tab exists.
   */
  'provider:credentials-changed': () => void
  /**
   * ClaudeUI's own update state moved (a check started or ended, a download
   * advanced, at most once a second, or changed phase, a version was skipped,
   * the update settings changed). Payload-free: `app-update:state` is the shape.
   */
  'app-update:changed': () => void
  /**
   * A credential for `providerId` was successfully stored — the ONE resolution
   * signal (ADR-070 §2). Before it, nothing in the app meant "this provider's
   * credential is good now", so every auth surface invented its own clear
   * condition and none of them was "the user signed in".
   *
   * APP-LEVEL on purpose: it is a fact about a PROVIDER, not about a session, so
   * it carries no routingId. The reducer fans it across every session whose
   * `authRequired.providerId` matches and marks them resolved — one fold, so a
   * desktop sign-in clears the owed sign-in on the phone too.
   *
   * `accountId` is the VAULT account id the credential landed on — the same
   * id-space `session:auth-required` reports (`ChatgptInjectionToken.vaultAccountId`
   * on one side, `CredentialSync.keyForCredential` on the other). It narrows the
   * fan-out: a provider can hold several accounts, so adding ChatGPT account B
   * must not announce that the sessions broken on account A are fixed. The
   * reducer skips a session only when BOTH ids are present and differ, so absent
   * on either side still matches — which is what Anthropic (one credential, no
   * id) and every older emitter rely on.
   *
   * Emitted by Anthropic's own success transition (`AuthManager.finalize`) and
   * by the vault's one post-completion tail
   * (`CredentialSync.applyCompletedLogin`, which covers the desktop loopback,
   * the ADR-057 paste-back and the device-code flow alike).
   *
   * Still no token, no URL and no flow state: it is replicated to every remote
   * client, and a vault account id is an opaque local handle.
   */
  'provider:auth-resolved': (data: { providerId: string; accountId?: string }) => void

  // -------------------------------------------------------------------------
  // Automation
  // -------------------------------------------------------------------------
  'automation:changed': (automations: Automation[]) => void
  'automation:run-update': (data: { automationId: string; run: AutomationRun }) => void
  'automation:run-message': (data: { automationId: string; message: ChatMessage }) => void
  'automation:stream-event': (data: { automationId: string; type: string; text: string }) => void
  'automation:processing': (data: { automationId: string; isProcessing: boolean }) => void

  // -------------------------------------------------------------------------
  // Anomaly, recorded not fixed
  // -------------------------------------------------------------------------
  /**
   * `voice:error` is host-local in nature but was once raised through
   * `BaseSession.send`, so it rings and reaches every subscriber (channels.ts
   * records the anomaly). Kept in this map for the sync path; the desktop's
   * `window.api.onVoiceError` is gone with the per-channel preload surface.
   *
   * Despite the name it carries every voice MESSAGE for the mic's notice pill,
   * outcomes included; `tone` says how it reads (`info` grey, `warn` amber).
   * Optional on the wire so an older emitter's two-argument frame stays valid —
   * absent means `warn`.
   */
  'voice:error': (
    routingId: string,
    error: string,
    tone?: VoiceNoticeTone,
    action?: VoiceNoticeAction
  ) => void
}

/** Every channel a client may subscribe to through the sync transport. */
export type SyncChannel = keyof SyncEventMap

/**
 * Channels the host emits that never reach a channel listener, so they are kept
 * out of the subscription map above. An item delta rides the volatile lane as an
 * item-stream frame, and the replica folds it into the open item.
 */
export interface EmitOnlyEventMap {
  'session:item-delta': (routingId: string, data: ItemStreamDelta) => void
}

/**
 * Every channel `emitEvent` takes, with the positional args it sends. The sync
 * half of `CHANNEL_SPECS` (`channels.ts`) must have exactly these keys, so a
 * replicated or volatile channel cannot be classified without being typed here,
 * or typed here without being classified. Host-local channels are not in it:
 * they are sent straight to the owning window and never through the funnel.
 */
export type EmitEventMap = SyncEventMap & EmitOnlyEventMap
export type EmitChannel = keyof EmitEventMap
export type EmitArgs<C extends EmitChannel> = Parameters<EmitEventMap[C]>

/**
 * The channels whose args are exactly `(routingId, data)`: what a session sends
 * about itself, with the routing id supplied by the sender (`BaseSession.send`).
 */
export type SessionEventChannel = {
  [C in EmitChannel]: EmitArgs<C> extends [string, unknown] ? C : never
}[EmitChannel]
export type SessionEventData<C extends SessionEventChannel> = EmitArgs<C>[1]

/** The shape of `emitEvent`, for code that takes the emitter as a dependency. */
export type EmitEvent = <C extends EmitChannel>(channel: C, args: EmitArgs<C>) => void
/** The shape of a session-scoped emitter whose owner supplies the routing id. */
export type EmitSessionEvent = <C extends SessionEventChannel>(
  channel: C,
  data: SessionEventData<C>
) => void

/**
 * A payload as received. The host that produced it may be older than this build
 * and a fixture may be hand-written, so no field is guaranteed present: an object
 * type becomes `Partial` of itself, an array type stays as declared (the reader
 * still checks `Array.isArray`), anything else stays as declared.
 */
export type Wire<T> = T extends readonly unknown[] ? T : T extends object ? Partial<T> : T

type WireTuple<A extends unknown[]> = { [K in keyof A]?: Wire<A[K]> }

/** The args of channel `C` as received: every position optional, every payload `Wire`. */
export type WireArgs<C extends EmitChannel> = WireTuple<EmitArgs<C>>

/**
 * View raw args as channel `C`'s declared args. This is a cast, by design, and the
 * one place that makes it: the caller must still guard every position it reads.
 */
export function wireArgs<C extends EmitChannel>(_channel: C, args: unknown[]): WireArgs<C> {
  return args as WireArgs<C>
}
