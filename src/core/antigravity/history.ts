/**
 * The cold converter for an agy conversation: what `session/load` replays, as ClaudeUI
 * transcript messages (S6 Part B). The live session and the cold load render through the SAME
 * mapper (`acp-event-mapper.ts`): the replay is folded over its outputs the way the session
 * publishes them and the reducer folds them, so a reopened conversation looks as it did live
 * (`__tests__/history-parity.test.ts` holds the two together on real captures).
 *
 * What agy 1.5.22 replays (P-H1, caps 07/119/120), per turn: the user's text
 * (`user_message_chunk`), the thoughts (`agent_thought_chunk`), every tool call once in its final
 * state (`tool_call`, with the keys of the live terminal update) and the answer
 * (`agent_message_chunk`); then, after `session/load` answers, `usage_update` and
 * `session_info_update`. No timestamps and no per-turn usage.
 *
 *  - `user_message_chunk` is the one kind the live mapper ignores (the live prompt is the
 *    session's own record): here it ends the turn (`finishAcpTurn`) and opens a user message;
 *    consecutive chunks join it. A non-text chunk is a `[image]`/`[audio]`/`[resource]` text
 *    placeholder (the replay carries no bytes ClaudeUI could show).
 *  - The agent's kinds go through `mapAcpUpdate`. Its message outputs upsert the message by id;
 *    a `tool_result` attaches to the message holding that `tool_use`, first result wins (the
 *    reducer's `session:tool-result` rule), placed right after its call. A call that never
 *    reached a final status (the process died mid-tool) keeps its `tool_use` and gets no result:
 *    nothing is invented.
 *  - A thinking block carries no duration: the replay has no timing to measure.
 *  - Timestamps: every message gets `baseTimestamp` (the conversation's `updatedAt`) plus its
 *    index in ms, so the order is stable.
 */
import type { ChatMessage, ContentBlock } from '../../shared/types'
import {
  SESSION_MESSAGE_TAG,
  SESSION_MESSAGE_TRAILER,
  X_AGENT_MESSAGE_TRAILER,
  X_AGENT_RESULT_TRAILER,
  MEDIA_JOB_TRAILER
} from '../../shared/session-message-wrapper'
import type { AcpContentBlock, AcpSessionUpdate } from '../acp/acp-protocol'
import {
  createAcpMapperState,
  finishAcpTurn,
  mapAcpUpdate,
  type AcpMapperOutput
} from '../acp/acp-event-mapper'
import { wrappedUserRowAsNote } from '../services/agent-note'
import { parseSkillInvocationEnvelope } from '../services/claude-skill-invoke'
import { v4 as uuid } from 'uuid'

type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>

const DELIVERY_ENDINGS = [
  SESSION_MESSAGE_TRAILER,
  X_AGENT_MESSAGE_TRAILER,
  X_AGENT_RESULT_TRAILER,
  MEDIA_JOB_TRAILER
].map((trailer) => `</${SESSION_MESSAGE_TAG}>\n${trailer}`)

/** Mapper outputs that put the agent's content in the transcript (they end a user message). */
const AGENT_CONTENT: ReadonlySet<AcpMapperOutput['kind']> = new Set([
  'item_open',
  'item_delta',
  'message',
  'tool_result'
])

export interface AgyReplayConversion {
  messages: ChatMessage[]
  /** The last `usage_update`: `used` of `size` tokens; null when none arrived. */
  context: { used: number; size: number } | null
  /** The last `session_info_update` title; null when none arrived. */
  title: string | null
}

/** The text a user chunk shows: its text, or a placeholder for content the replay cannot show. */
function userChunkText(content: AcpContentBlock | null | undefined): string | null {
  if (!content || typeof content !== 'object') return null
  switch (content.type) {
    case 'text':
      return typeof content.text === 'string' && content.text !== '' ? content.text : null
    case 'image':
      return '[image]'
    case 'audio':
      return '[audio]'
    case 'resource':
    case 'resource_link':
      return '[resource]'
    default:
      return '[attachment]'
  }
}

/** Fold a `session/load` replay (in arrival order) into transcript messages. Pure. */
export function convertAgyReplay(
  updates: readonly AcpSessionUpdate[],
  opts: { baseTimestamp: number }
): AgyReplayConversion {
  const base = Number.isFinite(opts.baseTimestamp) ? opts.baseTimestamp : 0
  const state = createAcpMapperState()
  const messages: ChatMessage[] = []
  const positions = new Map<string, number>()
  const results = new Map<string, ToolResultBlock>()
  let user = null as ChatMessage | null
  /** The open user message ends in a text chunk (not a placeholder) that more text continues. */
  let userEndsInText = false
  let context: AgyReplayConversion['context'] = null
  let title: string | null = null

  const upsert = (message: ChatMessage): void => {
    const at = positions.get(message.id)
    if (at === undefined) {
      positions.set(message.id, messages.length)
      messages.push(message)
    } else {
      messages[at] = message
    }
  }

  const apply = (outputs: readonly AcpMapperOutput[]): void => {
    for (const output of outputs) {
      switch (output.kind) {
        case 'item_open':
        case 'item_delta':
        case 'item_seal':
        case 'message':
          upsert(output.message)
          break
        case 'tool_result':
          if (!results.has(output.toolUseId)) {
            results.set(output.toolUseId, {
              type: 'tool_result',
              toolUseId: output.toolUseId,
              toolResult: output.result,
              isError: output.isError,
              ...(output.fileDiffs ? { fileDiffs: output.fileDiffs } : {})
            })
          }
          break
        case 'context':
          context = { used: output.used, size: output.size }
          break
        case 'title':
          title = output.title
          break
        default:
          // commands, config, mode, ignore: nothing a transcript shows.
          break
      }
    }
  }

  for (const update of updates) {
    if (!update || typeof update !== 'object') continue
    if (update.sessionUpdate === 'user_message_chunk') {
      const text = userChunkText((update as { content?: AcpContentBlock }).content)
      if (text === null) continue
      const isText = (update as { content?: AcpContentBlock }).content?.type === 'text'
      // A delivered prompt is its own message even when a steer sits directly beside a
      // user prompt, with no intervening agent output. Its envelope may span several chunks.
      const open = isText && text.startsWith(`<${SESSION_MESSAGE_TAG} `) ? null : user
      if (open) {
        // The same message, continued: text joins its text, a placeholder is a block of its own.
        // agy 1.5.22 replays one chunk per prompt (P-H1), so two text chunks in a row could also
        // be two prompts with no answer between them (a turn that failed before any output);
        // no capture shows that shape yet, so they are kept as one message until one does.
        const last = open.content[open.content.length - 1]
        const content: ContentBlock[] =
          isText && userEndsInText && last?.type === 'text'
            ? [...open.content.slice(0, -1), { type: 'text', text: last.text + text }]
            : [...open.content, { type: 'text', text }]
        user = { ...open, content }
      } else {
        apply(finishAcpTurn(state, base))
        user = { id: uuid(), role: 'user', content: [{ type: 'text', text }], timestamp: base }
      }
      userEndsInText = isText
      upsert(user)
      // Only the complete trailer ends the delivery, not a closing tag at a chunk boundary.
      const block = user.content[0]
      if (
        user.content.length === 1 &&
        block.type === 'text' &&
        block.text.startsWith(`<${SESSION_MESSAGE_TAG} `) &&
        DELIVERY_ENDINGS.some((end) => block.text.endsWith(end))
      )
        user = null
      continue
    }
    const outputs = mapAcpUpdate(update, state, base)
    // The agent answered: the user's message is complete.
    if (outputs.some((o) => AGENT_CONTENT.has(o.kind))) user = null
    apply(outputs)
  }
  apply(finishAcpTurn(state, base))

  return {
    messages: messages.map((message, index) => finalize(message, base + index, results)),
    context,
    title
  }
}

/** The message as the transcript holds it: results after their calls, no replay durations. */
function finalize(
  message: ChatMessage,
  timestamp: number,
  results: ReadonlyMap<string, ToolResultBlock>
): ChatMessage {
  if (message.role === 'user') {
    // A wrapper split across text chunks was reassembled above. A typed shared skill came
    // back as its expansion: show the command the user typed, not its expanded instructions.
    const note = wrappedUserRowAsNote(message)
    if (note) return { ...note, timestamp }
    const block = message.content[0]
    const typed =
      message.content.length === 1 &&
      block.type === 'text' &&
      parseSkillInvocationEnvelope(block.text)
    if (typed)
      return { ...message, timestamp, role: 'system', content: [{ type: 'cli_command', ...typed }] }
  }
  if (message.role !== 'assistant') return { ...message, timestamp }
  const content: ContentBlock[] = []
  for (const block of message.content) {
    if (block.type === 'thinking') {
      content.push({ type: 'thinking', text: block.text })
      continue
    }
    content.push(block)
    if (block.type === 'tool_use') {
      const result = results.get(block.toolUseId)
      if (result) content.push(result)
    }
  }
  return { ...message, content, timestamp }
}
