/**
 * @vitest-environment node
 *
 * The cold converter for an agy `session/load` replay (S6 Part B, §3.3–3.5): synthetic replays
 * shaped like agy 1.5.22's (caps 07/119/120). The recorded live/cold parity is
 * `history-parity.test.ts`.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../../shared/types'
import type { AcpSessionUpdate } from '../../acp/acp-protocol'
import { convertAgyReplay } from '../history'

const user = (text: string): AcpSessionUpdate => ({
  sessionUpdate: 'user_message_chunk',
  content: { type: 'text', text }
})
const said = (text: string): AcpSessionUpdate => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text }
})
const thought = (text: string): AcpSessionUpdate => ({
  sessionUpdate: 'agent_thought_chunk',
  content: { type: 'text', text }
})
const call = (
  toolCallId: string,
  status: string,
  extra: Record<string, unknown> = {}
): AcpSessionUpdate =>
  ({
    sessionUpdate: 'tool_call',
    toolCallId,
    name: 'run_command',
    title: 'Run',
    kind: 'execute',
    status,
    rawInput: { CommandLine: 'ls' },
    ...extra
  }) as AcpSessionUpdate

const convert = (updates: AcpSessionUpdate[], baseTimestamp = 5_000) =>
  convertAgyReplay(updates, { baseTimestamp })

function blocks(message: ChatMessage): string[] {
  return message.content.map((b) =>
    b.type === 'text' || b.type === 'thinking'
      ? `${b.type}:${b.text}`
      : b.type === 'tool_use'
        ? `tool_use:${b.toolUseId}`
        : b.type === 'tool_result'
          ? `tool_result:${b.toolUseId}${b.isError ? ':error' : ''}`
          : b.type
  )
}

describe('convertAgyReplay', () => {
  it('orders a turn as replayed: the user, the thinking and calls, then the answer in a new message', () => {
    const { messages } = convert([
      user('list files'),
      thought('let me look'),
      call('call_1', 'completed', { rawOutput: { output: 'a\nb', exit_code: 0 } }),
      said('two files')
    ])
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant'])
    expect(blocks(messages[0])).toEqual(['text:list files'])
    expect(blocks(messages[1])).toEqual([
      'thinking:let me look',
      'tool_use:call_1',
      'tool_result:call_1'
    ])
    expect(blocks(messages[2])).toEqual(['text:two files'])
    const result = messages[1].content[2]
    expect(result).toMatchObject({ type: 'tool_result', toolResult: 'a\nb', isError: false })
  })

  it('starts a new turn at each user message and keeps consecutive user chunks in one message', () => {
    const { messages } = convert([
      user('first '),
      user('question'),
      said('answer one'),
      user('second'),
      said('answer '),
      said('two')
    ])
    expect(messages.map((m) => [m.role, blocks(m)])).toEqual([
      ['user', ['text:first question']],
      ['assistant', ['text:answer one']],
      ['user', ['text:second']],
      ['assistant', ['text:answer two']]
    ])
  })

  it('a failed call is an error result; a call’s diff becomes fileDiffs', () => {
    const { messages } = convert([
      user('edit'),
      call('call_r', 'failed', { name: 'read_file', rawOutput: 'no such file' }),
      call('call_w', 'completed', {
        name: 'write_file',
        content: [{ type: 'diff', path: '/w/hello.txt', oldText: null, newText: 'hi\n' }]
      })
    ])
    const [read, readResult, write, writeResult] = messages[1].content
    expect(read).toMatchObject({ type: 'tool_use', toolName: 'read_file' })
    expect(readResult).toMatchObject({
      toolUseId: 'call_r',
      toolResult: 'no such file',
      isError: true
    })
    expect(write).toMatchObject({ type: 'tool_use', toolName: 'write_file' })
    expect(writeResult).toMatchObject({ toolUseId: 'call_w', isError: false })
    const diffs = (writeResult as { fileDiffs?: Array<{ path: string; changeType: string }> })
      .fileDiffs
    expect(diffs).toEqual([expect.objectContaining({ path: '/w/hello.txt', changeType: 'add' })])
  })

  it('maps a child agent’s call (`<child>:call_n`) like the agent’s own', () => {
    const child = '41573bc6-0000-4000-8000-000000000001:call_3'
    const { messages } = convert([user('delegate'), call(child, 'completed', { rawOutput: 'ok' })])
    expect(blocks(messages[1])).toEqual([`tool_use:${child}`, `tool_result:${child}`])
  })

  it('a non-text user chunk is a placeholder (the replay carries no bytes to show)', () => {
    const { messages } = convert([
      user('look at this'),
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'image', mimeType: 'image/png', data: 'AAAA' }
      } as AcpSessionUpdate,
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'resource_link', uri: 'file:///w/a.txt', name: 'a.txt' }
      } as AcpSessionUpdate,
      user('and this'),
      said('seen')
    ])
    expect(blocks(messages[0])).toEqual([
      'text:look at this',
      'text:[image]',
      'text:[resource]',
      'text:and this'
    ])
    expect(JSON.stringify(messages)).not.toContain('AAAA')
  })

  it('an unfinished call (the process died mid-tool) keeps its call and gets no invented result', () => {
    const { messages } = convert([user('run it'), call('call_x', 'in_progress'), user('again')])
    expect(blocks(messages[1])).toEqual(['tool_use:call_x'])
    expect(messages[2].role).toBe('user')
  })

  it('a call replayed twice gets one result: the first', () => {
    const { messages } = convert([
      user('go'),
      call('call_1', 'completed', { rawOutput: 'first' }),
      call('call_1', 'failed', { rawOutput: 'second' })
    ])
    const results = messages[1].content.filter((b) => b.type === 'tool_result')
    expect(results).toEqual([expect.objectContaining({ toolResult: 'first', isError: false })])
  })

  it('captures the last context reading and the title; commands, config and modes are ignored', () => {
    const replay: AcpSessionUpdate[] = [
      user('hi'),
      said('hello'),
      { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal' }] },
      { sessionUpdate: 'usage_update', used: 100, size: 1000 },
      { sessionUpdate: 'usage_update', used: 10584, size: 1048576 },
      { sessionUpdate: 'session_info_update', title: 'Greeting' },
      { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
      { sessionUpdate: 'config_option_update', configOptions: [] },
      { sessionUpdate: 'some_future_kind', x: 1 } as AcpSessionUpdate
    ]
    const result = convert(replay)
    expect(result.context).toEqual({ used: 10584, size: 1048576 })
    expect(result.title).toBe('Greeting')
    expect(result.messages).toHaveLength(2)
  })

  it('no trailing updates: no context and no title', () => {
    expect(convert([user('hi'), said('hello')])).toMatchObject({ context: null, title: null })
  })

  it('stamps messages with the conversation’s time plus their index, and thinking with no duration', () => {
    const { messages } = convert(
      [user('q'), thought('hmm'), said('a'), user('q2'), said('b')],
      9_000
    )
    expect(messages.map((m) => m.timestamp)).toEqual([9_000, 9_001, 9_002, 9_003])
    const thinking = messages[1].content[0]
    expect(thinking).toEqual({ type: 'thinking', text: 'hmm' })
  })

  it('gives every message its own id', () => {
    const { messages } = convert([user('q'), said('a'), user('q2'), said('b')])
    expect(new Set(messages.map((m) => m.id)).size).toBe(4)
  })

  it('an empty replay is an empty transcript', () => {
    expect(convert([])).toEqual({ messages: [], context: null, title: null })
  })
})

describe('H2: the live session never loads a conversation (S6 §3.4 edge 5)', () => {
  it('AntigravitySession sends no session/load: replays run only in the auxiliary process', () => {
    const source = readFileSync(join(__dirname, '..', 'AntigravitySession.ts'), 'utf8')
    expect(source).not.toMatch(/\.loadSession\(/)
    expect(source).not.toMatch(/['"]session\/load['"]/)
  })
})
