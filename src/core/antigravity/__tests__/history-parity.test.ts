/**
 * @vitest-environment node
 *
 * Live/cold parity of the Antigravity transcript (S6 Part B) on sequences RECORDED from agy
 * 1.5.22 (`fixtures/agy-history/*.json`, scrubbed from the arc's captures): the updates a
 * conversation streamed live, fed through the session's mapper (`mapAcpUpdate`) and folded the
 * way the session publishes them and the reducer folds them (a message upserted by id, keeping
 * the results already attached; a tool result appended to the message holding its call, first
 * wins), must equal `convertAgyReplay`'s reading of the same conversation's `session/load`
 * replay. Ids, timestamps and thinking durations are dropped; text, thinking, tool names and
 * inputs, result text, `isError` and `fileDiffs` presence are compared.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatMessage, ContentBlock } from '../../../shared/types'
import type { AcpSessionUpdate } from '../../acp/acp-protocol'
import {
  createAcpMapperState,
  finishAcpTurn,
  mapAcpUpdate,
  type AcpMapperOutput
} from '../../acp/acp-event-mapper'
import { convertAgyReplay } from '../history'
import { buildSessionMessageWrapper } from '../../../shared/session-message-wrapper'
import { sessionMessageNote } from '../../services/agent-note'

interface Recording {
  scenario: string
  source: string
  sessionId: string
  /** One entry per live `session/prompt`: its text and the updates until it was answered. */
  live: Array<{ prompt: string; updates: AcpSessionUpdate[] }>
  /** The conversation's updates from `session/load` through its trailing updates. */
  replay: AcpSessionUpdate[]
}

const DIR = join(__dirname, 'fixtures', 'agy-history')
const recordings: Recording[] = readdirSync(DIR)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => JSON.parse(readFileSync(join(DIR, file), 'utf8')) as Recording)

/** The live transcript: the session's user rows, then its mapper outputs folded as the reducer does. */
function live(recording: Recording): ChatMessage[] {
  const messages: ChatMessage[] = []
  const upsert = (message: ChatMessage): void => {
    const index = messages.findIndex((m) => m.id === message.id)
    if (index < 0) {
      messages.push(structuredClone(message))
      return
    }
    const kept = messages[index].content.filter((b) => b.type === 'tool_result')
    messages[index] = { ...structuredClone(message), content: [...message.content, ...kept] }
  }
  const fold = (outputs: readonly AcpMapperOutput[]): void => {
    for (const output of outputs) {
      if (output.kind === 'tool_result') {
        const holder = messages.find((m) =>
          m.content.some((b) => b.type === 'tool_use' && b.toolUseId === output.toolUseId)
        )
        if (!holder) throw new Error(`a result with no call: ${output.toolUseId}`)
        if (
          holder.content.some((b) => b.type === 'tool_result' && b.toolUseId === output.toolUseId)
        )
          throw new Error(`a second result for ${output.toolUseId}`)
        holder.content = [
          ...holder.content,
          {
            type: 'tool_result',
            toolUseId: output.toolUseId,
            toolResult: output.result,
            isError: output.isError,
            ...(output.fileDiffs ? { fileDiffs: output.fileDiffs } : {})
          }
        ]
      } else if ('message' in output) {
        upsert(output.message)
      }
    }
  }
  for (const turn of recording.live) {
    // What `AntigravitySession.run` records for a text prompt (`userMessageContent`).
    messages.push({
      id: `user-${messages.length}`,
      role: 'user',
      content: [{ type: 'text', text: turn.prompt }],
      timestamp: 0
    })
    const state = createAcpMapperState()
    for (const update of turn.updates) fold(mapAcpUpdate(update, state))
    fold(finishAcpTurn(state))
  }
  return messages
}

type Normal =
  | { type: 'text' | 'thinking'; text: string }
  | { type: 'tool_use'; toolUseId: string; toolName: string; toolInput: unknown }
  | { type: 'other'; block: string }

/** One comparable shape: no ids or times; results keyed by their call. */
function normalize(messages: readonly ChatMessage[]): Array<{
  role: string
  blocks: Normal[]
  results: Record<string, { text: string; isError: boolean; fileDiffs: boolean }>
}> {
  return messages.map((message) => {
    const blocks: Normal[] = []
    const results: Record<string, { text: string; isError: boolean; fileDiffs: boolean }> = {}
    for (const block of message.content as ContentBlock[]) {
      if (block.type === 'text' || block.type === 'thinking')
        blocks.push({ type: block.type, text: block.text })
      else if (block.type === 'tool_use')
        blocks.push({
          type: 'tool_use',
          toolUseId: block.toolUseId,
          toolName: block.toolName,
          toolInput: block.toolInput ?? {}
        })
      else if (block.type === 'tool_result')
        results[block.toolUseId] = {
          text: block.toolResult,
          isError: block.isError === true,
          fileDiffs: (block.fileDiffs?.length ?? 0) > 0
        }
      else blocks.push({ type: 'other', block: block.type })
    }
    return { role: message.role, blocks, results }
  })
}

describe('Antigravity history: live equals cold on recorded agy 1.5.22 sequences', () => {
  it.each([false, true])(
    'a delivery beside a user prompt reopens as the same note as live (split: %s)',
    (split) => {
      const from = { key: 'x-agent:abc', title: 'reviewer' }
      const text = 'Finished.\nLiteral </session-message> in the report.'
      const wrapper = buildSessionMessageWrapper(from, text)
      const trailer = wrapper.lastIndexOf('\n')
      const chunks = split ? [wrapper.slice(0, trailer), wrapper.slice(trailer)] : [wrapper]
      const content = ['Question', ...chunks, 'Follow-up']
      const { messages } = convertAgyReplay(
        content.map((t) => ({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: t }
        })),
        { baseTimestamp: 100 }
      )
      expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'user'])
      expect(messages[1]).toEqual(
        sessionMessageNote({
          id: messages[1].id,
          timestamp: 101,
          fromKey: from.key,
          fromTitle: from.title,
          text
        })
      )
    }
  )

  it('has the recordings', () => {
    expect(recordings.map((r) => r.scenario)).toEqual(['basic', 'subagent-two-turns'])
  })

  for (const recording of recordings) {
    it(`${recording.scenario}: the replay converts to the transcript the live turns built`, () => {
      const cold = convertAgyReplay(recording.replay, { baseTimestamp: 1_000 })
      expect(normalize(cold.messages)).toEqual(normalize(live(recording)))
    })
  }

  it('basic: a write with its diff, a failed read and a command, then the answer', () => {
    const cold = normalize(convertAgyReplay(recordings[0].replay, { baseTimestamp: 0 }).messages)
    expect(cold.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant'])
    const calls = cold[1].blocks.filter((b) => b.type === 'tool_use')
    expect(calls.map((b) => (b as { toolName: string }).toolName)).toEqual([
      'write_file',
      'read_file',
      'run_command'
    ])
    const results = Object.values(cold[1].results)
    expect(results.map((r) => r.isError)).toEqual([false, true, false])
    expect(results.map((r) => r.fileDiffs)).toEqual([true, false, false])
    // The trailing updates give the context meter and the title.
    const { context, title } = convertAgyReplay(recordings[0].replay, { baseTimestamp: 0 })
    expect(context).toEqual({ used: 10584, size: 1048576 })
    expect(title).toBe('Create And Read Files')
  })

  it('subagent-two-turns: thoughts are replayed (P-H1) and two turns stay two', () => {
    const cold = normalize(convertAgyReplay(recordings[1].replay, { baseTimestamp: 0 }).messages)
    expect(cold.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'assistant',
      'user',
      'assistant',
      'assistant'
    ])
    expect(cold[1].blocks[0]).toMatchObject({ type: 'thinking' })
    expect(cold[1].blocks[1]).toMatchObject({ type: 'tool_use', toolName: 'invoke_subagent' })
  })
})
