/**
 * Pure event mapper: `mapPiEvent(ev, state)` turns one pi RPC event into zero
 * or more engine-neutral `PiMapperOutput`s. Mirrors `src/main/opencode/event-mapper.ts`'s
 * shape (pure function, caller-owned state) with one difference: pi's events
 * carry NO stable message id and are strictly sequential per process (pi has
 * no server/subagent-interleaving concept in M1), so `state` needs only ONE
 * in-flight message slot rather than opencode's Map keyed by message id.
 *
 * Within that single slot the mapper DOES accumulate per content block: since
 * pi 0.84.0 `message_update` carries deltas only (no cumulative `message`, no
 * `assistantMessageEvent.partial`), so the mid-turn upsert must be assembled
 * from the `*_end` events keyed by `contentIndex` — see `PiMapperState.blocks`.
 *
 * Event order relied on (verified — docs/protocol-pi/README.md):
 *   agent_start → turn_start → message_start(assistant) → message_update* →
 *   message_end(assistant) → tool_execution_* → message_end(role=toolResult) →
 *   turn_end → … → agent_end → agent_settled (the real turn-complete signal).
 */
import { v4 as uuid } from 'uuid'
import type { ChatMessage, FileDiff, ToolResultImage } from '../../shared/types'
import type { ItemStreamTarget } from '../shared/sync/item-stream'
import type {
  PiAssistantContentBlock,
  PiAssistantMessage,
  PiEvent,
  PiToolExecutionPartialResult,
  PiUsage
} from './pi-protocol'
import { piCustomMessageToChat, type PiCustomMessageInput } from './pi-custom-message'
import { GOAL_ENTRY_TYPE, parseGoalMessageDetails } from './pi-goal'
import { piAgentDeliveryDetails } from './pi-delivery'
import { isPiAuthStatus, piErrorStatusCode } from './pi-error-status'
import { piAssistantBlock, piToolResultBlock } from './pi-blocks'

// ---------------------------------------------------------------------------
// Caller-owned state
// ---------------------------------------------------------------------------

export interface PiMapperState {
  /** Set on assistant message_start; cleared once its message_end lands. Lets
   *  message_update/message_end reuse the same synthesized ChatMessage id —
   *  pi's wire events carry no stable message id of their own. */
  currentMessageId: string | null
  /** Content blocks of the in-flight assistant message, keyed by the wire's
   *  `contentIndex`. Fed by `message_update`'s `text_end`/`thinking_end`/
   *  `toolcall_end` (pi 0.84+ sends no cumulative snapshot), read to build the
   *  mid-turn upsert. Reset with `currentMessageId` at both ends of the
   *  message's life so nothing bleeds into the next one. */
  blocks: Map<number, PiAssistantContentBlock>
  /** Text accumulated from deltas for each native contentIndex. */
  blockValues: Map<number, string>
  /** First meaningful thinking delta time, keyed by native contentIndex. */
  thinkingStartedAt: Map<number, number>
  /** Completed thinking durations retained for the authoritative full-message seal. */
  thinkingDurationMs: Map<number, number>
  /** Native block indexes with an active item-open already emitted. */
  openedBlocks: Set<number>
  /** Completed block indexes; late deltas for them are discarded. */
  sealedBlocks: Set<number>
  /** Stable presentation timestamp for the current synthesized message. */
  currentMessageTimestamp: number | null
  /** `provider/model` the in-flight assistant message runs on, from its message_start. */
  currentMessageModel: string | null
  /** Rejects late updates after a terminal message_end until the next message_start. */
  messageEnded: boolean
  /** Wall-clock run start (ms), set by the caller (PiSession) when a prompt is
   *  sent; read at agent_settled to compute `result.durationMs`. */
  startTimeMs: number
  /** Running total cost across assistant message_end events seen on THIS
   *  client-process lifetime (mirrors opencode's totalCostUsd ref). Reported
   *  verbatim in the `result` output — PiSession adds its seeded historical
   *  base on top when reporting totalCostUsd to the renderer (mirrors
   *  OpencodeSession's costBaseUsd/liveTotalCostUsd split). */
  totalCostUsd: number
  /** The pi backend's own session id (from `get_state`), set by the caller
   *  once known. Echoed verbatim into the `result` output at agent_settled. */
  sessionId: string | null
  /** The ledger ignores duplicate keys; live headline sums must do the same. */
  seenUsageEntries: Set<string>
  /** Extension startup can emit usage before get_state supplies its namespace. */
  pendingUsageEntries: Map<string, unknown>
  /** M2 rich diff — `toolCallId → input.path` for in-flight `edit`/`write` tool
   *  calls, captured from the ASSISTANT message's `tool_use` blocks (pi's
   *  toolResult carries no path of its own — see `buildPiEditFileDiffs`).
   *  Entries are consumed (deleted) by the matching toolResult in the SAME
   *  turn, so this stays bounded to one turn's edit/write calls; an aborted
   *  turn whose toolResult never arrives would leak its entry, but pi's
   *  verified event order always pairs them, so no guard is added for that
   *  theoretical case (per M2 kickoff spec). */
  pendingEditPaths: Map<string, string>
}

export function createPiMapperState(): PiMapperState {
  return {
    currentMessageId: null,
    blocks: new Map(),
    blockValues: new Map(),
    thinkingStartedAt: new Map(),
    thinkingDurationMs: new Map(),
    openedBlocks: new Set(),
    sealedBlocks: new Set(),
    currentMessageTimestamp: null,
    currentMessageModel: null,
    messageEnded: false,
    startTimeMs: 0,
    totalCostUsd: 0,
    sessionId: null,
    seenUsageEntries: new Set(),
    pendingUsageEntries: new Map(),
    pendingEditPaths: new Map()
  }
}

// ---------------------------------------------------------------------------
// Mapper output union
// ---------------------------------------------------------------------------

export interface PiUsageTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** Reasoning/thinking tokens — mirrors opencode's MessageTokens.reasoning slot. */
  reasoning?: number
}

export type PiMapperOutput =
  | { kind: 'item_open'; target: ItemStreamTarget; message: ChatMessage; startedAt?: number }
  | { kind: 'item_delta'; target: ItemStreamTarget; chunk: string; message: ChatMessage }
  | { kind: 'item_seal'; target?: ItemStreamTarget; message: ChatMessage }
  | {
      kind: 'message'
      message: ChatMessage
      /** Set when the message IS one of ClaudeUI's own deliveries (its custom message_end). */
      deliveryId?: string
    }
  | {
      kind: 'tool_result'
      toolUseId: string
      result: string
      isError: boolean
      fileDiffs?: FileDiff[]
      /** Images the tool returned (pi `image` content blocks). Omitted when none. */
      images?: ToolResultImage[]
    }
  | {
      kind: 'usage'
      provider: string
      modelId: string
      tokens: PiUsageTokens
      /**
       * pi's `usage.cost`, verbatim: `total` is either a catalog list price or —
       * when `totalFromProvider` (pi 1.5.0, OpenRouter) — the BILLED figure,
       * while the components stay list prices. `undefined` for a usage snapshot
       * that carried none (an errored or aborted turn).
       */
      cost: PiUsage['cost'] | undefined
      messageId: string
      /** Present only for non-conversation spend: cache_warm or any extension kind. */
      usageEntryKind?: string
    }
  | { kind: 'result'; totalCostUsd: number; durationMs: number; sessionId: string | null }
  | { kind: 'error'; message: string }
  /**
   * A turn that died on a REJECTED CREDENTIAL (401/403) rather than on an
   * ordinary failure. Mirrors opencode/event-mapper.ts's identical variant:
   * `vendorId` is pi's own id for the provider (`msg.provider`), which only the
   * session can translate into the provider the sign-in dialog acts on, and
   * `message` is the vendor's verbatim words so the session can keep them.
   */
  | { kind: 'auth-required'; vendorId: string; message: string }
  | { kind: 'bash_output'; toolUseId: string; output: string }
  /** pi started a run (`agent_start`), possibly one it started on its own for a delivery (ADR-089 S3). */
  | { kind: 'turn_start' }
  /** One of ClaudeUI's own agent messages reached the session (its custom message_end). */
  | { kind: 'agent_delivery'; deliveryId: string }
  /** The bridge's `cui-deliver` handler refused a payload (pi reports it as an extension error; the ack still succeeds, P-S4). */
  | { kind: 'delivery_error'; message: string }
  /**
   * An extension's `pi.sendMessage` failed ASYNCHRONOUSLY: pi catches it and
   * reports `extension_error` from `<runtime>` / `send_message`
   * (agent-session.ts bindCore). Ours (a delivery) or another extension's —
   * the consumer decides by whether a delivery of its own is pending.
   */
  | { kind: 'send_message_error'; message: string }
  /**
   * A warning pi's MCP extension (or the bridge's MCP block) raised with
   * `ctx.ui.notify` — servers that failed or need a sign-in, a catalog server
   * pi refused (ADR-096). RPC mode has no other channel for them.
   */
  | { kind: 'mcp_notice'; message: string }
  | { kind: 'ignore' }

// ---------------------------------------------------------------------------
// Mapper
// ---------------------------------------------------------------------------

/**
 * Pure function: map a single pi RPC event to zero or more MapperOutputs.
 * `state` is mutated in place (message-id bookkeeping, running cost total) —
 * "pure" here means no I/O and no hidden side channel, matching
 * opencode/event-mapper.ts's identical contract with its `accumulators` Map.
 */
export function mapPiEvent(ev: PiEvent, state: PiMapperState): PiMapperOutput[] {
  switch (ev.type) {
    case 'message_start': {
      const msg = (ev as Extract<PiEvent, { type: 'message_start' }>).message
      if (msg.role === 'assistant') {
        state.currentMessageId = uuid()
        state.blocks.clear()
        state.blockValues.clear()
        state.thinkingStartedAt.clear()
        state.thinkingDurationMs.clear()
        state.openedBlocks.clear()
        state.sealedBlocks.clear()
        state.currentMessageTimestamp = msg.timestamp ?? Date.now()
        state.currentMessageModel = piModelLabel(msg)
        state.messageEnded = false
      }
      // user/bashExecution (and any other role) → ignore: the renderer already
      // renders the user's prompt optimistically; bashExecution messages never
      // reach the live event stream anyway (README.md "Behavior gotchas").
      return [{ kind: 'ignore' }]
    }

    case 'message_update': {
      if (state.messageEnded) return [{ kind: 'ignore' }]
      const { assistantMessageEvent: amEvent } = ev as Extract<PiEvent, { type: 'message_update' }>
      const messageId = ensureMessageId(state)

      if (amEvent.type === 'text_delta' || amEvent.type === 'thinking_delta') {
        const delta = amEvent.delta ?? ''
        if (!delta) return [{ kind: 'ignore' }]
        const kind = amEvent.type === 'text_delta' ? 'text' : 'thinking'
        const index = normalizedContentIndex(state, amEvent.contentIndex)
        if (state.sealedBlocks.has(index)) return [{ kind: 'ignore' }]
        const previous = state.blockValues.get(index)
        const value = (previous ?? '') + delta
        state.blockValues.set(index, value)
        setPiBlock(
          state,
          index,
          kind === 'text' ? { type: 'text', text: value } : { type: 'thinking', thinking: value }
        )
        if (kind === 'thinking' && previous === undefined)
          state.thinkingStartedAt.set(index, Date.now())
        const blockIndex = renderedBlockIndex(state, index)
        if (blockIndex === null) return [{ kind: 'ignore' }]
        const target: ItemStreamTarget = { messageId, blockIndex, kind }
        const outputs: PiMapperOutput[] = []
        if (!state.openedBlocks.has(index)) {
          const scaffold = buildInFlightMessage(state, messageId)
          if (scaffold) {
            const block = scaffold.content[blockIndex]
            if (block?.type === kind)
              scaffold.content[blockIndex] = { ...block, text: previous ?? '' }
            const startedAt = state.thinkingStartedAt.get(index)
            outputs.push({
              kind: 'item_open',
              target,
              message: scaffold,
              // Thinking only — `thinkingStartedAt` was just set above for the
              // first delta of this block; text blocks never enter that map.
              ...(startedAt === undefined ? {} : { startedAt })
            })
            state.openedBlocks.add(index)
          }
        }
        const message = buildInFlightMessage(state, messageId)
        if (state.openedBlocks.has(index) && message)
          outputs.push({ kind: 'item_delta', target, chunk: delta, message })
        return outputs
      }

      if (amEvent.type === 'text_start' || amEvent.type === 'thinking_start') {
        const index = normalizedContentIndex(state, amEvent.contentIndex)
        if (!state.blocks.has(index))
          setPiBlock(
            state,
            index,
            amEvent.type === 'text_start'
              ? { type: 'text', text: '' }
              : { type: 'thinking', thinking: '' }
          )
        return [{ kind: 'ignore' }]
      }

      // The `*_end` events carry the block's FULL accumulated value, so each
      // simply overwrites its slot — no string concatenation, and replaying one
      // is idempotent.
      if (amEvent.type === 'text_end') {
        return sealEndedBlock(state, messageId, amEvent.contentIndex, 'text', amEvent.content ?? '')
      }

      if (amEvent.type === 'thinking_end') {
        return sealEndedBlock(
          state,
          messageId,
          amEvent.contentIndex,
          'thinking',
          amEvent.content ?? ''
        )
      }

      if (amEvent.type === 'toolcall_end') {
        // A completed tool call is the one mid-turn moment the renderer needs a
        // whole message for (the tool card can't be drawn from text deltas), so
        // this is where the accumulated blocks are published. Upsert-by-id makes
        // it safe to emit once per completed tool call in the turn; the
        // following message_end replaces the approximation wholesale.
        if (!amEvent.toolCall) return [{ kind: 'ignore' }]
        setPiBlock(state, amEvent.contentIndex, amEvent.toolCall)
        const content = orderedPiBlocks(state)
        recordPiEditToolPaths(state, content)
        return [
          {
            kind: 'message',
            message: withThinkingDurations(
              {
                ...buildPiChatMessage(messageId, content, state.currentMessageModel),
                timestamp: state.currentMessageTimestamp ?? Date.now()
              },
              state.thinkingDurationMs
            )
          }
        ]
      }

      if (amEvent.type === 'toolcall_start' && amEvent.id && amEvent.toolName) {
        setPiBlock(state, amEvent.contentIndex, {
          type: 'toolCall',
          id: amEvent.id,
          name: amEvent.toolName,
          arguments: {}
        })
        return [{ kind: 'ignore' }]
      }

      // start/text_start/thinking_start/toolcall_start/toolcall_delta/done/
      // error: no visible output needed — text/thinking rendering is driven
      // purely by the `stream` deltas above, partial tool arguments are never
      // streamed, and the terminal state (success or error/aborted) is fully
      // captured by the following message_end event's stopReason.
      return [{ kind: 'ignore' }]
    }

    case 'message_end': {
      const msg = (ev as Extract<PiEvent, { type: 'message_end' }>).message

      if (msg.role === 'assistant') {
        if (state.messageEnded) return [{ kind: 'ignore' }]
        const messageId = ensureMessageId(state)
        finalizeActiveThinking(state)
        const fallbackMessage = buildInFlightMessage(state, messageId)
        const fallback = fallbackMessage
          ? withThinkingDurations(fallbackMessage, state.thinkingDurationMs)
          : null
        const message = withThinkingDurations(
          {
            ...buildPiChatMessage(
              messageId,
              msg.content,
              piModelLabel(msg) ?? state.currentMessageModel
            ),
            timestamp: state.currentMessageTimestamp ?? msg.timestamp ?? Date.now()
          },
          state.thinkingDurationMs
        )
        state.currentMessageId = null
        state.blocks.clear()
        state.blockValues.clear()
        state.thinkingStartedAt.clear()
        state.thinkingDurationMs.clear()
        state.openedBlocks.clear()
        state.sealedBlocks.clear()
        state.currentMessageTimestamp = null
        state.currentMessageModel = null
        state.messageEnded = true
        recordPiEditToolPaths(state, msg.content)
        // `usage` is guarded defensively: an errored/aborted turn (M-PI2) may
        // carry a partial or absent usage snapshot, and this branch now runs for
        // those too.
        const usage = msg.usage as PiAssistantMessage['usage'] | undefined
        const cost = usage?.cost?.total ?? 0
        state.totalCostUsd += cost

        const outputs: PiMapperOutput[] = []

        // M-PI4: only surface a message that has content. An instant Esc-abort
        // ends the turn with an EMPTY assistant message; the persisted converter
        // (pi/history.ts `convertPiEntryMessage`) drops empty-content
        // assistant messages, so the LIVE stream must too — otherwise the
        // store's message array (which feeds POSITION-based pi fork anchoring in
        // fork-anchor.ts) drifts one ahead of the on-disk transcript and every
        // later fork silently drops the wrong turn.
        if (message.content.length > 0) {
          outputs.push({ kind: 'item_seal', message })
        } else if (fallback?.content.length) {
          outputs.push({ kind: 'item_seal', message: fallback })
        }

        if (usage) {
          outputs.push({
            kind: 'usage',
            provider: msg.provider,
            modelId: msg.model,
            tokens: piUsageTokens(usage),
            cost: usage.cost,
            messageId
          })
        }

        // M-PI2: surface a failed turn (parity with Claude/opencode). pi ends an
        // errored turn — expired token, exhausted rate limit — with
        // stopReason:'error' and an errorMessage, previously swallowed into an
        // empty assistant message with no banner. 'aborted' is a user Stop, NOT
        // an error, so it never raises a banner.
        if (msg.stopReason === 'error') {
          const message = msg.errorMessage || 'pi reported a turn error'
          // A REJECTED CREDENTIAL is not an ordinary turn error — it needs a
          // sign-in, not a banner (ADR-068 §4). 401/403 only: a 429 is a quota
          // the same credential will serve again, and a 5xx is the vendor's.
          outputs.push(
            isPiAuthStatus(piErrorStatusCode(msg.errorMessage))
              ? { kind: 'auth-required', vendorId: msg.provider, message }
              : { kind: 'error', message }
          )
        }

        return outputs
      }

      if (msg.role === 'toolResult') {
        const block = piToolResultBlock(msg)
        // Images the tool RETURNED (pi's read on a .png, screenshot tools) ride in
        // the block. NOTE: only the FINAL result carries them through — the
        // in-flight `tool_execution_update` path (extractPartialResultText) stays
        // text-only by design, so a long-running image tool shows its image
        // once it completes.

        // M2: rich diff — pi's `edit` tool result carries a ready-made unified
        // diff at msg.details.patch, but (unlike opencode's apply_patch/edit)
        // it carries NO file path of its own (verified against the compiled
        // pi binary's dist/core/tools/edit.js execute(): returns
        // `details: { diff, patch, firstChangedLine }` where `patch` comes
        // from `generateUnifiedPatch` — a real createTwoFilesPatch unified
        // diff; `diff` is a custom line-numbered ASCII view, not what
        // FileDiff.patch wants). The path is threaded through from the
        // ORIGINAL toolCall's `arguments.path`, captured by
        // recordPiEditToolPaths above when the preceding assistant message
        // was built. Never fabricated: fileDiffs is only set when BOTH a path
        // was recorded for this exact toolCallId AND a non-empty
        // `details.patch` string is present (write's execute() always returns
        // `details: undefined`, so this never fires for write today).
        const path = state.pendingEditPaths.get(msg.toolCallId)
        state.pendingEditPaths.delete(msg.toolCallId)
        const fileDiffs = buildPiEditFileDiffs(msg.toolName, path, msg.details)

        const outputs: PiMapperOutput[] = [
          {
            kind: 'tool_result',
            toolUseId: block.toolUseId,
            result: block.toolResult,
            isError: block.isError,
            ...(fileDiffs ? { fileDiffs } : {}),
            ...(block.images ? { images: block.images } : {})
          }
        ]
        return outputs
      }

      if (msg.role === 'custom') {
        // An extension's pi.sendMessage (probe P-S1: a message_start/end pair
        // with role 'custom'). The SAME converter as history, so the row is
        // identical live and on reload (ADR-089 S3, Q10). ClaudeUI's own
        // deliveries are recognised by customType + details, never by text;
        // their `agent_delivery` is what confirms a delivery (the RPC ack of
        // the /cui-deliver prompt does not, P-S4).
        // A goal check row comes from its `entry_appended` (keyed by the entry id): ignore a
        // message echo of it so the row cannot appear twice.
        const goalDetails =
          msg.customType === GOAL_ENTRY_TYPE ? parseGoalMessageDetails(msg.details) : null
        if (goalDetails?.kind === 'check') return [{ kind: 'ignore' }]
        const message = piCustomMessageToChat({
          id: uuid(),
          customType: msg.customType,
          content: msg.content,
          display: msg.display,
          details: msg.details,
          timestamp: Date.now()
        })
        const ours = piAgentDeliveryDetails(msg.customType, msg.details)
        const outputs: PiMapperOutput[] = []
        if (message)
          outputs.push({
            kind: 'message',
            message,
            ...(ours ? { deliveryId: ours.deliveryId } : {})
          })
        if (ours) outputs.push({ kind: 'agent_delivery', deliveryId: ours.deliveryId })
        return outputs.length > 0 ? outputs : [{ kind: 'ignore' }]
      }

      // user/bashExecution message_end: pi's own user prompt is rendered from
      // run() (PiSession) — ignored here, as before.
      return [{ kind: 'ignore' }]
    }

    case 'compaction_end': {
      const { result } = ev as Extract<PiEvent, { type: 'compaction_end' }>
      if (!result) return [{ kind: 'ignore' }] // aborted or failed — nothing to show
      const message: ChatMessage = {
        id: uuid(),
        role: 'system',
        // The WHOLE summary (F20). `CompactSeparator` collapses it to a header
        // and reveals the body on click, so keeping only the first line threw
        // away the one real compaction summary any harness gives us.
        content: [{ type: 'compact_separator', text: result.summary }],
        timestamp: Date.now()
      }
      return [{ kind: 'message', message }]
    }

    case 'agent_settled': {
      return [
        {
          kind: 'result',
          totalCostUsd: state.totalCostUsd,
          // startTimeMs === 0 means the caller never set it (e.g. a settle
          // with no preceding run() — shouldn't happen, but Date.now() - 0
          // would otherwise report a multi-decade "duration") — report 0
          // rather than a bogus near-epoch span.
          durationMs: state.startTimeMs > 0 ? Math.max(0, Date.now() - state.startTimeMs) : 0,
          sessionId: state.sessionId
        }
      ]
    }

    case 'extension_error': {
      const { error, extensionPath } = ev as Extract<PiEvent, { type: 'extension_error' }>
      // ClaudeUI's own delivery command failing is not a turn error: no turn
      // ran, and the host undoes what it set up for one (ADR-089 S3).
      if (extensionPath === 'command:cui-deliver')
        return [{ kind: 'delivery_error', message: error }]
      const { event } = ev as Extract<PiEvent, { type: 'extension_error' }>
      if (extensionPath === '<runtime>' && event === 'send_message') {
        return [{ kind: 'send_message_error', message: error }]
      }
      return [{ kind: 'error', message: error }]
    }

    case 'tool_execution_update': {
      // Live bash output streaming (M2b) — mirrors opencode's live tool
      // output pattern (src/main/opencode/event-mapper.ts's own
      // state.metadata.output handling): only the `bash` tool republishes a
      // meaningful ACCUMULATED text preview here; every other tool's
      // partialResult (or one carrying no text content) is not surfaced in
      // M2b. Caller (PiSession) decides whether/how to throttle via
      // BashStreamGate — this mapper only extracts the text, unconditionally.
      const { toolCallId, toolName, partialResult } = ev as Extract<
        PiEvent,
        { type: 'tool_execution_update' }
      >
      if (toolName !== 'bash') return [{ kind: 'ignore' }]
      return [
        {
          kind: 'bash_output',
          toolUseId: toolCallId,
          output: extractPartialResultText(partialResult)
        }
      ]
    }

    case 'extension_ui_request': {
      // Fire-and-forget notifies only (dialogs need a response ClaudeUI never
      // sends). Of those, only MCP's warnings: pi's MCP extension reports
      // failed / needs-sign-in servers this way and nowhere else in RPC mode,
      // and the bridge reports a catalog server pi refused the same way
      // (ADR-096). Every MCP message starts "MCP " (extensions/mcp/index.ts).
      const req = ev as Record<string, unknown>
      if (
        req.method === 'notify' &&
        (req.notifyType === 'warning' || req.notifyType === 'error') &&
        typeof req.message === 'string' &&
        req.message.startsWith('MCP ')
      ) {
        return [{ kind: 'mcp_notice', message: req.message }]
      }
      return [{ kind: 'ignore' }]
    }

    case 'agent_start':
      // A run began. PiSession knows of the runs it starts itself (run()), but
      // a woken delivery starts one inside pi (ADR-089 S3), and the session
      // must not read as idle through it.
      return [{ kind: 'turn_start' }]

    // Cache warms and extension appendUsage records can arrive even between runs.
    case 'entry_appended': {
      const entry = (ev as { entry?: unknown }).entry
      return mapGoalEntry(entry) ?? mapUsageEntry(entry, state)
    }

    // agent_end, turn_start/turn_end, tool_execution_start/end
    // (start carries nothing new — the arguments are already in the
    // toolcall_end message_update above; end is fully covered by the
    // following toolResult message_end), queue_update, compaction_start,
    // auto_retry_*, and any unrecognised future
    // event type.
    default:
      return [{ kind: 'ignore' }]
  }
}

function piUsageTokens(usage: PiUsage): PiUsageTokens {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.reasoning != null ? { reasoning: usage.reasoning } : {})
  }
}

/**
 * A goal continuation (`agent_before_settle` draft) reaches the RPC client only as an
 * `entry_appended` event, never as a message (ADR-123): its row is built here, keyed by the
 * entry id so the cold load of the same entry agrees. Anything else → null.
 */
function mapGoalEntry(entry: unknown): PiMapperOutput[] | null {
  const e = entry as
    | { type?: unknown; id?: unknown; customType?: unknown; content?: unknown; details?: unknown }
    | null
    | undefined
  if (!e || e.type !== 'custom_message' || e.customType !== GOAL_ENTRY_TYPE) return null
  if (typeof e.id !== 'string') return [{ kind: 'ignore' }]
  const message = piCustomMessageToChat({
    id: e.id,
    customType: e.customType,
    content: e.content as PiCustomMessageInput['content'],
    display: false,
    details: e.details,
    timestamp: Date.now()
  })
  return message ? [{ kind: 'message', message }] : [{ kind: 'ignore' }]
}

/** Bind a new process/session before releasing any of its session-local entry ids. */
export function bindPiSessionId(state: PiMapperState, sessionId: string): PiMapperOutput[] {
  state.sessionId = sessionId
  const pending = [...state.pendingUsageEntries.values()]
  state.pendingUsageEntries.clear()
  return pending.flatMap((entry) => mapUsageEntry(entry, state))
}

/** A `{type:'usage'}` session entry → its ledger output; anything else, or a malformed one, → ignore. */
function mapUsageEntry(entry: unknown, state: PiMapperState): PiMapperOutput[] {
  const e = entry as
    | {
        type?: unknown
        kind?: unknown
        id?: unknown
        provider?: unknown
        model?: unknown
        usage?: unknown
      }
    | null
    | undefined
  if (!e || e.type !== 'usage') return [{ kind: 'ignore' }]
  const u = e.usage as PiUsage | null | undefined
  if (
    typeof e.id !== 'string' ||
    typeof e.kind !== 'string' ||
    typeof e.provider !== 'string' ||
    typeof e.model !== 'string' ||
    !u ||
    typeof u !== 'object' ||
    ![u.input, u.output, u.cacheRead, u.cacheWrite].every((n) => typeof n === 'number')
  ) {
    return [{ kind: 'ignore' }]
  }
  if (!state.sessionId) {
    state.pendingUsageEntries.set(e.id, entry)
    return []
  }
  // Entry ids are session-local. Preserve existing warm ledger keys and keep
  // arbitrary extension names out of the globally unique message id.
  const prefix = e.kind === 'cache_warm' ? 'pi-warm' : 'pi-usage'
  const messageId = `${prefix}:${state.sessionId}:${e.id}`
  if (state.seenUsageEntries.has(messageId)) return [{ kind: 'ignore' }]
  state.seenUsageEntries.add(messageId)
  return [
    {
      kind: 'usage',
      provider: e.provider,
      modelId: e.model,
      tokens: piUsageTokens(u),
      cost: u.cost,
      messageId,
      usageEntryKind: e.kind
    }
  ]
}

/** Seal a received partial when the native process ends before message_end. */
export function finishPiMessage(state: PiMapperState): PiMapperOutput[] {
  if (!state.currentMessageId || state.messageEnded) return []
  finalizeActiveThinking(state)
  const inFlight = buildInFlightMessage(state, state.currentMessageId)
  const message = inFlight ? withThinkingDurations(inFlight, state.thinkingDurationMs) : null
  state.currentMessageId = null
  state.blocks.clear()
  state.blockValues.clear()
  state.thinkingStartedAt.clear()
  state.thinkingDurationMs.clear()
  state.openedBlocks.clear()
  state.sealedBlocks.clear()
  state.currentMessageTimestamp = null
  state.currentMessageModel = null
  state.messageEnded = true
  return message?.content.length ? [{ kind: 'item_seal', message }] : []
}

function finalizeActiveThinking(state: PiMapperState): void {
  const now = Date.now()
  for (const [index, startedAt] of state.thinkingStartedAt) {
    state.thinkingDurationMs.set(index, Math.max(0, now - startedAt))
  }
  state.thinkingStartedAt.clear()
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Get the in-flight message id, minting (and storing) one defensively if a
 *  message_start was somehow missed — keeps the upsert-by-id contract intact
 *  for any events that follow. */
function ensureMessageId(state: PiMapperState): string {
  if (!state.currentMessageId) {
    state.currentMessageId = uuid()
    state.currentMessageTimestamp = Date.now()
  }
  return state.currentMessageId
}

function normalizedContentIndex(state: PiMapperState, index: number | undefined): number {
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
    ? index
    : state.blocks.size
}

function buildInFlightMessage(state: PiMapperState, messageId: string): ChatMessage | null {
  const entries = [...state.blocks.entries()].sort(([a], [b]) => a - b)
  if (!entries.length) return null
  if (entries.some(([index], position) => index !== position)) return null
  const visible = entries.map(([, block]) => block)
  return withThinkingDurations(
    {
      ...buildPiChatMessage(messageId, visible, state.currentMessageModel),
      timestamp: state.currentMessageTimestamp ?? Date.now()
    },
    state.thinkingDurationMs
  )
}

function renderedBlockIndex(state: PiMapperState, nativeIndex: number): number | null {
  for (let index = 0; index <= nativeIndex; index += 1) {
    if (!state.blocks.has(index)) return null
  }
  return nativeIndex
}

function sealEndedBlock(
  state: PiMapperState,
  messageId: string,
  contentIndex: number | undefined,
  kind: 'text' | 'thinking',
  authoritative: string
): PiMapperOutput[] {
  const index = normalizedContentIndex(state, contentIndex)
  if (state.sealedBlocks.has(index)) return [{ kind: 'ignore' }]
  const previous = state.blockValues.get(index)
  const value = authoritative || previous || ''
  if (!value) {
    state.blockValues.delete(index)
    setPiBlock(
      state,
      index,
      kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' }
    )
    state.thinkingStartedAt.delete(index)
    state.sealedBlocks.add(index)
    return [{ kind: 'ignore' }]
  }
  state.blockValues.set(index, value)
  setPiBlock(
    state,
    index,
    kind === 'text' ? { type: 'text', text: value } : { type: 'thinking', thinking: value }
  )
  const message = buildInFlightMessage(state, messageId)
  if (!message) return [{ kind: 'ignore' }]
  const blockIndex = renderedBlockIndex(state, index)
  if (blockIndex === null) return [{ kind: 'ignore' }]
  if (kind === 'thinking') {
    const started = state.thinkingStartedAt.get(index)
    const block = message.content[blockIndex]
    if (started !== undefined)
      state.thinkingDurationMs.set(index, Math.max(0, Date.now() - started))
    const durationMs = state.thinkingDurationMs.get(index)
    if (durationMs !== undefined && block?.type === 'thinking')
      message.content[blockIndex] = { ...block, durationMs }
    state.thinkingStartedAt.delete(index)
  }
  const target: ItemStreamTarget = { messageId, blockIndex, kind }
  const outputs: PiMapperOutput[] = []
  if (!state.openedBlocks.has(index)) {
    const scaffold = { ...message, content: [...message.content] }
    const block = scaffold.content[blockIndex]
    if (block?.type === kind) scaffold.content[blockIndex] = { ...block, text: '' }
    outputs.push({ kind: 'item_open', target, message: scaffold })
    state.openedBlocks.add(index)
  }
  outputs.push({ kind: 'item_seal', target, message })
  state.openedBlocks.delete(index)
  state.sealedBlocks.add(index)
  return outputs
}

function withThinkingDurations(message: ChatMessage, durations: Map<number, number>): ChatMessage {
  if (!durations.size) return message
  return {
    ...message,
    content: message.content.map((block, index) =>
      block.type === 'thinking' && durations.has(index)
        ? { ...block, durationMs: durations.get(index) }
        : block
    )
  }
}

/**
 * Store one completed content block of the in-flight assistant message.
 * `contentIndex` is documented and always present on the real wire, but a
 * malformed event must never crash the mapper — an absent/non-numeric index
 * appends past the current slots instead.
 */
function setPiBlock(
  state: PiMapperState,
  contentIndex: number | undefined,
  block: PiAssistantContentBlock
): void {
  const index = typeof contentIndex === 'number' ? contentIndex : state.blocks.size
  state.blocks.set(index, block)
}

/**
 * The in-flight message's blocks in wire order. Sorting rather than relying on
 * Map insertion order: a provider that interleaves blocks (finishing a later
 * one first) would otherwise render them out of order.
 */
function orderedPiBlocks(state: PiMapperState): PiAssistantContentBlock[] {
  return [...state.blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block)
}

/**
 * M2 rich diff — record `{toolCallId → input.path}` for every `edit`/`write`
 * tool_use block in an assistant message's content. This is the ONLY place a
 * path is ever captured: pi's toolResult (message_end role==='toolResult')
 * carries no path of its own (see `buildPiEditFileDiffs`). Called from BOTH
 * sites that build an assistant message's content — message_update's
 * toolcall_end branch AND message_end's assistant branch — since either may
 * be the one visible to a given caller; upserting by toolCallId makes calling
 * it repeatedly for the same tool_use harmless.
 */
function recordPiEditToolPaths(state: PiMapperState, content: PiAssistantContentBlock[]): void {
  for (const block of content) {
    if (block.type !== 'toolCall') continue
    if (block.name !== 'edit' && block.name !== 'write') continue
    const path = block.arguments?.path
    if (typeof path === 'string' && path.length > 0) {
      state.pendingEditPaths.set(block.id, path)
    }
  }
}

/**
 * Build the `fileDiffs` array for a completed `edit` (or `write`, if it ever
 * carries a diff — see the toolResult branch's comment) toolResult. Never
 * fabricates: returns undefined unless BOTH a recorded `path` is given AND
 * `details.patch` is a non-empty string.
 *
 * additions/deletions are derived by counting `+`/`-` body lines in the
 * unified diff (skipping the `---`/`+++` file-header lines, which also start
 * with `-`/`+`) — pi's `patch` carries no ready-made counts the way
 * opencode's apply_patch/edit metadata does, but counting is cheap enough to
 * do unconditionally rather than omit.
 */
function buildPiEditFileDiffs(
  toolName: string,
  path: string | undefined,
  details:
    { diff?: string; patch?: string; firstChangedLine?: number; [key: string]: unknown } | undefined
): FileDiff[] | undefined {
  if (!path) return undefined
  const patch = details?.patch
  if (typeof patch !== 'string' || patch.length === 0) return undefined

  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }

  return [
    { path, patch, changeType: toolName === 'write' ? 'add' : 'update', additions, deletions }
  ]
}

/**
 * Join the text blocks of a `tool_execution_update.partialResult` (the same
 * `{content: [{type,text}]}` shape as a toolResult message's content — see
 * the toolResult branch of `message_end` above). Non-text blocks (images) are
 * dropped; a malformed/empty shape yields ''.
 */
function extractPartialResultText(partialResult: PiToolExecutionPartialResult): string {
  if (!partialResult || !Array.isArray(partialResult.content)) return ''
  return partialResult.content
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

/** Map pi's AssistantMessage content blocks to ClaudeUI's ContentBlock[] (see `piAssistantBlock`). */
export function buildPiChatMessage(
  messageId: string,
  content: PiAssistantContentBlock[],
  model?: string | null
): ChatMessage {
  const blocks = content.map(piAssistantBlock)
  return {
    id: messageId,
    role: 'assistant',
    content: blocks,
    timestamp: Date.now(),
    ...(model ? { model } : {})
  }
}

/** The model an assistant message ran on, as `provider/model`; null when pi reported neither. */
export function piModelLabel(message: { provider?: string; model?: string }): string | null {
  return message.provider && message.model ? `${message.provider}/${message.model}` : null
}
