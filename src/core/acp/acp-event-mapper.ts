/**
 * The pure mapper from standard ACP `session/update`s to ClaudeUI's engine-neutral session
 * outputs. Engine-agnostic: nothing here knows an agent's tool names or config ids; the
 * session decides what to do with each output (agy specifics: `src/core/antigravity/`).
 *
 * `mapAcpUpdate(update, state)` mutates only the caller-owned `state` and returns zero or more
 * outputs (pi's `event-mapper.ts` contract).
 *
 * Messages. ACP streams text and thought chunks without message boundaries, so the mapper builds
 * the assistant messages itself: one message gathers the thinking, text and tool calls of a
 * stretch, and the first text or thought chunk after a tool call starts the next message (an
 * agent answers a tool result in a new model call). Text and thinking stream as items
 * (`item-open`, `item-delta`, a field `item-seal` when the block ends); a tool call is published
 * as a whole-message upsert (`session:message`), its result as `session:tool-result`.
 *
 * Tool calls. Statuses arrive out of the spec's order (agy announces a gated call `in_progress`
 * before `pending`) and a call can be announced twice: everything is keyed by `toolCallId`, a
 * second `tool_call` for a known id is an update, and only the first terminal status
 * (`completed`/`failed`) emits a result. A child agent's calls (agy: `<childConversationId>:call_n`)
 * map like the agent's own.
 *
 * Published objects are never mutated afterwards (the sync funnel keeps references): every change
 * builds a new content array and new blocks.
 */
import { v4 as uuid } from 'uuid'
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff'
import type {
  ChatMessage,
  ContentBlock,
  FileDiff,
  SlashCommandInfo,
  ToolResultImage
} from '../../shared/types'
import type { ItemStreamTarget } from '../shared/sync/item-stream'
import {
  isKnownSessionUpdate,
  type AcpContentChunk,
  type AcpSessionConfigOption,
  type AcpSessionUpdate,
  type AcpToolCallDiff,
  type AcpToolCallUpdate
} from './acp-protocol'

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** What the mapper remembers of one tool call. */
interface AcpToolRecord {
  /** The message holding its `tool_use` block. */
  messageId: string
  /** Its terminal status was seen: later updates change nothing. */
  done: boolean
}

export interface AcpMapperState {
  /** The assistant message being built, or null between messages. */
  current: { id: string; timestamp: number; content: ContentBlock[] } | null
  /** The text or thinking block streaming now (an index into `current.content`). */
  open: { blockIndex: number; kind: 'text' | 'thinking'; startedAt: number } | null
  /** Tool calls by `toolCallId`. Settled ones are dropped at turn end ({@link finishAcpTurn}). */
  tools: Map<string, AcpToolRecord>
}

export function createAcpMapperState(): AcpMapperState {
  return { current: null, open: null, tools: new Map() }
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

export type AcpMapperOutput =
  | { kind: 'item_open'; target: ItemStreamTarget; message: ChatMessage; startedAt?: number }
  | { kind: 'item_delta'; target: ItemStreamTarget; chunk: string; message: ChatMessage }
  | { kind: 'item_seal'; target: ItemStreamTarget; message: ChatMessage }
  /** A whole-message upsert: a tool call was added to (or changed in) the message. */
  | { kind: 'message'; message: ChatMessage }
  | {
      kind: 'tool_result'
      toolUseId: string
      result: string
      isError: boolean
      fileDiffs?: FileDiff[]
      /** Images the result showed (an engine's own wrapper fills it: agy's `mapAgyUpdate`). */
      images?: ToolResultImage[]
    }
  /** `usage_update`: the context window, `used` of `size` tokens. */
  | { kind: 'context'; used: number; size: number }
  /** `available_commands_update`, as slash-menu rows (`/name`). */
  | { kind: 'commands'; commands: SlashCommandInfo[] }
  /** `config_option_update`: the session's options as the agent now reports them. */
  | { kind: 'config'; configOptions: AcpSessionConfigOption[] }
  /** `current_mode_update`. */
  | { kind: 'mode'; modeId: string }
  /** `session_info_update` with a title. */
  | { kind: 'title'; title: string }
  /** Nothing to show; `reason` is for the debug log. */
  | { kind: 'ignore'; reason: string }

const ignore = (reason: string): AcpMapperOutput => ({ kind: 'ignore', reason })

// ---------------------------------------------------------------------------
// Mapper
// ---------------------------------------------------------------------------

export function mapAcpUpdate(
  update: AcpSessionUpdate,
  state: AcpMapperState,
  now: number = Date.now()
): AcpMapperOutput[] {
  if (!isKnownSessionUpdate(update)) {
    return [ignore(`unknown session update "${update.sessionUpdate}"`)]
  }
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return mapChunk(update, 'text', state, now)
    case 'agent_thought_chunk':
      return mapChunk(update, 'thinking', state, now)
    case 'tool_call':
      return mapToolCall(update, state, now, true)
    case 'tool_call_update':
      return mapToolCall(update, state, now, false)
    case 'usage_update':
      return typeof update.used === 'number' && typeof update.size === 'number'
        ? [{ kind: 'context', used: update.used, size: update.size }]
        : [ignore('usage_update without numbers')]
    case 'available_commands_update':
      return Array.isArray(update.availableCommands)
        ? [{ kind: 'commands', commands: slashCommands(update.availableCommands) }]
        : [ignore('available_commands_update without a list')]
    case 'config_option_update':
      return Array.isArray(update.configOptions)
        ? [{ kind: 'config', configOptions: update.configOptions }]
        : [ignore('config_option_update without options')]
    case 'current_mode_update':
      return typeof update.currentModeId === 'string'
        ? [{ kind: 'mode', modeId: update.currentModeId }]
        : [ignore('current_mode_update without a mode')]
    case 'session_info_update':
      return typeof update.title === 'string' && update.title
        ? [{ kind: 'title', title: update.title }]
        : [ignore('session_info_update without a title')]
    case 'user_message_chunk':
      // A replay (`session/load`) only: the live prompt is the session's own record.
      return [ignore('user_message_chunk (replay only)')]
    case 'plan':
      return [ignore('plan (not modelled)')]
  }
}

/**
 * Seal the streaming item and close the current message: what a turn's end, a cancel or a lost
 * connection does. Settled tool calls are forgotten; one still running keeps its record, so its
 * late result still lands once.
 */
export function finishAcpTurn(state: AcpMapperState, now: number = Date.now()): AcpMapperOutput[] {
  const outputs = sealOpen(state, now)
  state.current = null
  for (const [id, record] of state.tools) if (record.done) state.tools.delete(id)
  return outputs
}

/** The `currentValue` of a select config option, by its id (or, failing that, its category). */
export function acpSelectValue(
  options: readonly AcpSessionConfigOption[] | null | undefined,
  id: string
): string | null {
  if (!Array.isArray(options)) return null
  const option =
    options.find((o) => o?.id === id && o.type === 'select') ??
    options.find((o) => o?.category === id && o.type === 'select')
  return option && typeof option.currentValue === 'string' ? option.currentValue : null
}

// ---------------------------------------------------------------------------
// Text and thinking
// ---------------------------------------------------------------------------

function mapChunk(
  chunk: AcpContentChunk,
  kind: 'text' | 'thinking',
  state: AcpMapperState,
  now: number
): AcpMapperOutput[] {
  const content = chunk.content
  if (content?.type !== 'text') return [ignore(`non-text ${kind} chunk`)]
  const text = content.text
  if (typeof text !== 'string' || text === '') return [ignore(`empty ${kind} chunk`)]

  const outputs: AcpMapperOutput[] = []
  let open = state.open
  if (!open || open.kind !== kind) {
    outputs.push(...sealOpen(state, now))
    // A tool call ends a model call: what the agent says next is a new message.
    if (state.current?.content.some((block) => block.type === 'tool_use')) state.current = null
    const message = ensureMessage(state, now)
    message.content = [...message.content, { type: kind, text: '' }]
    open = { blockIndex: message.content.length - 1, kind, startedAt: now }
    state.open = open
    outputs.push({
      kind: 'item_open',
      target: targetOf(message.id, open),
      message: snapshot(message),
      ...(kind === 'thinking' ? { startedAt: now } : {})
    })
  }
  const message = state.current!
  const block = message.content[open.blockIndex] as { type: 'text' | 'thinking'; text: string }
  message.content = replaceAt(message.content, open.blockIndex, {
    ...block,
    text: block.text + text
  } as ContentBlock)
  outputs.push({
    kind: 'item_delta',
    target: targetOf(message.id, open),
    chunk: text,
    message: snapshot(message)
  })
  return outputs
}

/** Seal the streaming block (a thinking block gets its duration), if one is open. */
function sealOpen(state: AcpMapperState, now: number): AcpMapperOutput[] {
  const open = state.open
  const message = state.current
  state.open = null
  if (!open || !message) return []
  if (open.kind === 'thinking') {
    const block = message.content[open.blockIndex] as { type: 'thinking'; text: string }
    message.content = replaceAt(message.content, open.blockIndex, {
      ...block,
      durationMs: Math.max(0, now - open.startedAt)
    })
  }
  return [{ kind: 'item_seal', target: targetOf(message.id, open), message: snapshot(message) }]
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

function mapToolCall(
  update: AcpToolCallUpdate,
  state: AcpMapperState,
  now: number,
  announced: boolean
): AcpMapperOutput[] {
  const id = update.toolCallId
  if (typeof id !== 'string' || id === '') return [ignore('tool call without an id')]
  const outputs: AcpMapperOutput[] = []
  let record = state.tools.get(id)

  if (!record) {
    // An update for a call never announced is adopted when it says what the call is.
    if (!announced && !update.name && !update.title) {
      return [ignore(`update for unknown tool call ${id}`)]
    }
    outputs.push(...sealOpen(state, now))
    const message = ensureMessage(state, now)
    message.content = [...message.content, toolUseBlock(id, update)]
    record = { messageId: message.id, done: false }
    state.tools.set(id, record)
    outputs.push({ kind: 'message', message: snapshot(message) })
  } else if (!record.done && state.current?.id === record.messageId && hasInput(update)) {
    // A changed input re-publishes the call (only while its message is the one being built).
    const message = state.current
    const index = message.content.findIndex((b) => b.type === 'tool_use' && b.toolUseId === id)
    const before = message.content[index]
    const after = toolUseBlock(id, update, before)
    if (index >= 0 && JSON.stringify(before) !== JSON.stringify(after)) {
      outputs.push(...sealOpen(state, now))
      message.content = replaceAt(message.content, index, after)
      outputs.push({ kind: 'message', message: snapshot(message) })
    }
  }

  if (!record.done && (update.status === 'completed' || update.status === 'failed')) {
    record.done = true
    const fileDiffs = toolFileDiffs(update)
    outputs.push({
      kind: 'tool_result',
      toolUseId: id,
      result: toolResultText(update),
      isError: update.status === 'failed',
      ...(fileDiffs ? { fileDiffs } : {})
    })
  }
  return outputs.length > 0 ? outputs : [ignore(`tool call ${id}: nothing new`)]
}

function hasInput(update: AcpToolCallUpdate): boolean {
  return update.rawInput !== undefined || update.args !== undefined || !!update.name
}

/** The call as a `tool_use` block: its own name (else its title), its raw input. */
function toolUseBlock(
  id: string,
  update: AcpToolCallUpdate,
  previous?: ContentBlock
): Extract<ContentBlock, { type: 'tool_use' }> {
  const prior = previous?.type === 'tool_use' ? previous : undefined
  const input = toolInput(update) ?? prior?.toolInput ?? {}
  return {
    type: 'tool_use',
    toolUseId: id,
    toolName: update.name || prior?.toolName || update.title || 'tool',
    toolInput: input
  }
}

/** `rawInput`, else agy's duplicate `args`; a non-object input is wrapped as `{value}`. */
function toolInput(update: AcpToolCallUpdate): Record<string, unknown> | undefined {
  const raw = update.rawInput !== undefined ? update.rawInput : update.args
  if (raw === undefined || raw === null) return undefined
  return isRecord(raw) ? raw : { value: raw }
}

/**
 * What the call returned, as text: its text content blocks, else `rawOutput` (a string, or an
 * object's `output` string, agy's `{output, exit_code}` for a command). Empty when it said nothing.
 */
export function toolResultText(update: AcpToolCallUpdate): string {
  const texts: string[] = []
  for (const item of update.content ?? []) {
    if (item?.type === 'content' && item.content?.type === 'text') texts.push(item.content.text)
  }
  if (texts.length > 0) return texts.join('\n')
  const raw = update.rawOutput
  if (typeof raw === 'string') return raw
  if (isRecord(raw)) {
    if (typeof raw.output === 'string') return raw.output
    return Object.keys(raw).length === 0 ? '' : JSON.stringify(raw)
  }
  return raw === undefined || raw === null ? '' : String(raw)
}

/** The call's `diff` content as unified-diff `FileDiff`s (one per diff; a new file has no `oldText`). */
export function toolFileDiffs(update: AcpToolCallUpdate): FileDiff[] | undefined {
  const diffs = (update.content ?? []).filter(
    (item): item is AcpToolCallDiff =>
      item?.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string'
  )
  if (diffs.length === 0) return undefined
  return diffs.map((diff) => {
    const added = diff.oldText === undefined || diff.oldText === null
    // A new file's patch comes from /dev/null, as git writes it (the diff view reads that as an add).
    const patch = createTwoFilesPatch(
      added ? '/dev/null' : diff.path,
      diff.path,
      diff.oldText ?? '',
      diff.newText,
      undefined,
      undefined,
      { headerOptions: FILE_HEADERS_ONLY }
    )
    let additions = 0
    let deletions = 0
    for (const line of patch.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue
      if (line.startsWith('+')) additions++
      else if (line.startsWith('-')) deletions++
    }
    return { path: diff.path, patch, additions, deletions, changeType: added ? 'add' : 'update' }
  })
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function slashCommands(list: readonly unknown[]): SlashCommandInfo[] {
  const commands: SlashCommandInfo[] = []
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name === '') continue
    commands.push({
      name: '/' + entry.name,
      ...(typeof entry.description === 'string' && entry.description
        ? { description: entry.description }
        : {})
    })
  }
  return commands
}

function ensureMessage(state: AcpMapperState, now: number): NonNullable<AcpMapperState['current']> {
  if (!state.current) state.current = { id: uuid(), timestamp: now, content: [] }
  return state.current
}

function snapshot(message: NonNullable<AcpMapperState['current']>): ChatMessage {
  return {
    id: message.id,
    role: 'assistant',
    content: message.content,
    timestamp: message.timestamp
  }
}

function targetOf(messageId: string, open: NonNullable<AcpMapperState['open']>): ItemStreamTarget {
  return { messageId, blockIndex: open.blockIndex, kind: open.kind }
}

function replaceAt(blocks: ContentBlock[], index: number, block: ContentBlock): ContentBlock[] {
  const next = [...blocks]
  next[index] = block
  return next
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
