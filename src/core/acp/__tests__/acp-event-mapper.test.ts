/**
 * @vitest-environment node
 *
 * The ACP session-update mapper over frames shaped like live `agy acp` 1.5.22 captures (paths,
 * ids and text scrubbed): streamed text and thinking as items, the tool-call lifecycle with agy's
 * out-of-order statuses, duplicate announcements, diffs, `{output, exit_code}` outputs, failed
 * calls, a child agent's calls, and the kinds it reports or ignores.
 */
import { describe, expect, it } from 'vitest'
import {
  acpSelectValue,
  createAcpMapperState,
  finishAcpTurn,
  mapAcpUpdate,
  toolFileDiffs,
  toolResultText,
  type AcpMapperOutput,
  type AcpMapperState
} from '../acp-event-mapper'
import type { AcpSessionUpdate } from '../acp-protocol'

const WS = '/workspace/demo'

function run(state: AcpMapperState, updates: object[], now = 1_000): AcpMapperOutput[] {
  return updates.flatMap((u, i) => mapAcpUpdate(u as AcpSessionUpdate, state, now + i))
}

const kinds = (outputs: AcpMapperOutput[]): string[] => outputs.map((o) => o.kind)
const visible = (outputs: AcpMapperOutput[]): AcpMapperOutput[] =>
  outputs.filter((o) => o.kind !== 'ignore')

const text = (t: string): object => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text: t }
})
const thought = (t: string): object => ({
  sessionUpdate: 'agent_thought_chunk',
  content: { type: 'text', text: t }
})

/** agy's `run_command` call: announced in_progress, then pending, then (after approval) its end. */
function runCommand(id: string, status: string, extra: object = {}): object {
  const input = {
    CommandLine: 'ls -la',
    WaitMsBeforeAsync: 5000,
    toolSummary: 'List directory contents'
  }
  return {
    toolCallId: id,
    name: 'run_command',
    args: input,
    rawInput: input,
    status,
    kind: 'execute',
    title: 'ls -la',
    ...extra
  }
}

describe('text and thinking', () => {
  it('streams a text block as open, deltas and a field seal at turn end', () => {
    const state = createAcpMapperState()
    const out = run(state, [text('Hello'), text(', world')])
    expect(kinds(out)).toEqual(['item_open', 'item_delta', 'item_delta'])
    const open = out[0] as Extract<AcpMapperOutput, { kind: 'item_open' }>
    expect(open.target).toEqual({ messageId: open.message.id, blockIndex: 0, kind: 'text' })
    // The open's scaffold holds the empty block the deltas fill.
    expect(open.message.content).toEqual([{ type: 'text', text: '' }])
    expect(open.message.role).toBe('assistant')
    expect(open.startedAt).toBeUndefined()
    expect(out.slice(1).map((o) => (o as { chunk: string }).chunk)).toEqual(['Hello', ', world'])

    const end = finishAcpTurn(state)
    expect(kinds(end)).toEqual(['item_seal'])
    const seal = end[0] as Extract<AcpMapperOutput, { kind: 'item_seal' }>
    expect(seal.target).toEqual(open.target)
    expect(seal.message.content).toEqual([{ type: 'text', text: 'Hello, world' }])
    expect(state.current).toBeNull()
  })

  it('gives a thought its own block, a start time and a duration when it ends', () => {
    const state = createAcpMapperState()
    const out = [
      ...mapAcpUpdate(thought('Considering') as AcpSessionUpdate, state, 1_000),
      ...mapAcpUpdate(text('Answer') as AcpSessionUpdate, state, 1_400)
    ]
    expect(kinds(out)).toEqual(['item_open', 'item_delta', 'item_seal', 'item_open', 'item_delta'])
    expect((out[0] as { startedAt?: number }).startedAt).toBe(1_000)
    const seal = out[2] as Extract<AcpMapperOutput, { kind: 'item_seal' }>
    expect(seal.target.kind).toBe('thinking')
    expect(seal.message.content[0]).toEqual({
      type: 'thinking',
      text: 'Considering',
      durationMs: 400
    })
    // Same message: the text is the next block.
    const textOpen = out[3] as Extract<AcpMapperOutput, { kind: 'item_open' }>
    expect(textOpen.target).toEqual({ messageId: seal.message.id, blockIndex: 1, kind: 'text' })
  })

  it('never mutates a published message', () => {
    const state = createAcpMapperState()
    const [open, delta] = run(state, [text('a')]) as Array<{ message: { content: unknown[] } }>
    const before = JSON.stringify([open.message, delta.message])
    run(state, [text('b'), runCommand('call_1', 'in_progress'), text('c')])
    finishAcpTurn(state)
    expect(JSON.stringify([open.message, delta.message])).toBe(before)
  })

  it('ignores empty and non-text chunks and replayed user chunks', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      text(''),
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', data: 'x', mimeType: 'image/png' }
      },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } }
    ])
    expect(kinds(out)).toEqual(['ignore', 'ignore', 'ignore'])
    expect(state.current).toBeNull()
  })
})

describe('tool calls', () => {
  it('runs a gated call through agy’s out-of-order statuses to one result', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      text('Listing.'),
      { sessionUpdate: 'tool_call', ...runCommand('call_1', 'in_progress') },
      { sessionUpdate: 'tool_call_update', ...runCommand('call_1', 'pending') },
      { sessionUpdate: 'tool_call_update', ...runCommand('call_1', 'in_progress') },
      {
        sessionUpdate: 'tool_call_update',
        ...runCommand('call_1', 'completed', {
          rawOutput: { output: 'Command exited with code 0.\n\ntotal 8\n', exit_code: 0 },
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'Command exited with code 0.\n\ntotal 8\n' }
            }
          ]
        })
      },
      // A late duplicate of the terminal status changes nothing.
      { sessionUpdate: 'tool_call_update', ...runCommand('call_1', 'completed') }
    ])
    expect(kinds(visible(out))).toEqual([
      'item_open',
      'item_delta',
      'item_seal',
      'message',
      'tool_result'
    ])
    const shown = visible(out)
    const message = (shown[3] as Extract<AcpMapperOutput, { kind: 'message' }>).message
    expect(message.content).toEqual([
      { type: 'text', text: 'Listing.' },
      {
        type: 'tool_use',
        toolUseId: 'call_1',
        toolName: 'run_command',
        toolInput: {
          CommandLine: 'ls -la',
          WaitMsBeforeAsync: 5000,
          toolSummary: 'List directory contents'
        }
      }
    ])
    expect(shown[4]).toEqual({
      kind: 'tool_result',
      toolUseId: 'call_1',
      result: 'Command exited with code 0.\n\ntotal 8\n',
      isError: false
    })
  })

  it('treats a second tool_call for a known id as an update, not a second card', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      { sessionUpdate: 'tool_call', ...runCommand('call_1', 'in_progress') },
      { sessionUpdate: 'tool_call', ...runCommand('call_1', 'pending') }
    ])
    expect(kinds(visible(out))).toEqual(['message'])
    expect(state.current?.content).toHaveLength(1)
  })

  it('re-publishes a call whose input changed', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        name: 'read_file',
        title: 'File',
        status: 'pending'
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_1',
        rawInput: { Path: `${WS}/a.txt` }
      }
    ])
    expect(kinds(visible(out))).toEqual(['message', 'message'])
    const last = (out[1] as Extract<AcpMapperOutput, { kind: 'message' }>).message
    expect(last.content[0]).toEqual({
      type: 'tool_use',
      toolUseId: 'call_1',
      toolName: 'read_file',
      toolInput: { Path: `${WS}/a.txt` }
    })
  })

  it('reports a failed call as an error with agy’s string output', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_2',
        name: 'read_file',
        rawInput: { Path: `${WS}/README.md` },
        status: 'in_progress',
        kind: 'read',
        title: 'File README.md'
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_2',
        name: 'read_file',
        status: 'failed',
        rawOutput: 'file does not exist'
      }
    ])
    expect(visible(out).at(-1)).toEqual({
      kind: 'tool_result',
      toolUseId: 'call_2',
      result: 'file does not exist',
      isError: true
    })
  })

  it('turns a diff into a FileDiff: a new file is an add, an edit an update', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_3',
        name: 'write_file',
        rawInput: { Content: 'hi', Overwrite: true, Path: `${WS}/hello.txt` },
        status: 'in_progress',
        kind: 'edit',
        title: 'File hello.txt'
      },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_3',
        name: 'write_file',
        status: 'completed',
        rawOutput: {},
        content: [{ type: 'diff', path: `${WS}/hello.txt`, newText: 'hi' }]
      }
    ])
    const result = visible(out).at(-1) as Extract<AcpMapperOutput, { kind: 'tool_result' }>
    expect(result.result).toBe('')
    expect(result.isError).toBe(false)
    expect(result.fileDiffs).toHaveLength(1)
    expect(result.fileDiffs![0]).toMatchObject({
      path: `${WS}/hello.txt`,
      changeType: 'add',
      additions: 1,
      deletions: 0
    })
    expect(result.fileDiffs![0].patch).toMatch(
      /^--- \/dev\/null\n\+\+\+ \/workspace\/demo\/hello\.txt\n@@ -0,0 \+1,1 @@\n\+hi\n/
    )

    const edit = toolFileDiffs({
      toolCallId: 'call_4',
      content: [{ type: 'diff', path: `${WS}/notes.md`, oldText: 'x', newText: 'y' }]
    })
    expect(edit).toHaveLength(1)
    expect(edit![0]).toMatchObject({ changeType: 'update', additions: 1, deletions: 1 })
    expect(edit![0].patch).toMatch(
      /^--- \/workspace\/demo\/notes\.md\n\+\+\+ \/workspace\/demo\/notes\.md\n@@ -1,1 \+1,1 @@\n-x\n/
    )
    expect(edit![0].patch).toContain('\n+y\n')
  })

  it('maps a child agent’s call (announced pending) like the agent’s own', () => {
    const state = createAcpMapperState()
    const id = '0f6b2c1e-0000-4000-8000-000000000001:call_7'
    const out = run(state, [
      { sessionUpdate: 'tool_call', ...runCommand(id, 'pending') },
      { sessionUpdate: 'tool_call_update', ...runCommand(id, 'in_progress') },
      {
        sessionUpdate: 'tool_call_update',
        ...runCommand(id, 'completed', { rawOutput: { output: 'from-child' } })
      }
    ])
    expect(kinds(visible(out))).toEqual(['message', 'tool_result'])
    expect((visible(out)[1] as { toolUseId: string }).toolUseId).toBe(id)
    expect((visible(out)[1] as { result: string }).result).toBe('from-child')
  })

  it('adopts an update for an unannounced call only when it names the call', () => {
    const state = createAcpMapperState()
    expect(
      kinds(
        run(state, [{ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' }])
      )
    ).toEqual(['ignore'])
    const named = run(state, [
      {
        sessionUpdate: 'tool_call_update',
        ...runCommand('call_9', 'completed', { rawOutput: 'ok' })
      }
    ])
    expect(kinds(named)).toEqual(['message', 'tool_result'])
  })

  it('starts a new message for text after a tool call, and seals the open text before a call', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      text('First.'),
      { sessionUpdate: 'tool_call', ...runCommand('call_1', 'in_progress') },
      {
        sessionUpdate: 'tool_call_update',
        ...runCommand('call_1', 'completed', { rawOutput: 'ok' })
      },
      text('Second.')
    ])
    const firstOpen = out.find((o) => o.kind === 'item_open') as { message: { id: string } }
    const opens = out.filter((o) => o.kind === 'item_open') as Array<{ message: { id: string } }>
    expect(opens).toHaveLength(2)
    expect(opens[1].message.id).not.toBe(firstOpen.message.id)
    expect(out[2]).toMatchObject({ kind: 'item_seal', target: { kind: 'text', blockIndex: 0 } })
  })

  it('forgets settled calls at turn end but keeps a running one', () => {
    const state = createAcpMapperState()
    run(state, [
      { sessionUpdate: 'tool_call', ...runCommand('done', 'in_progress') },
      {
        sessionUpdate: 'tool_call_update',
        ...runCommand('done', 'completed', { rawOutput: 'ok' })
      },
      { sessionUpdate: 'tool_call', ...runCommand('running', 'in_progress') }
    ])
    finishAcpTurn(state)
    expect([...state.tools.keys()]).toEqual(['running'])
    // Its late result still lands once.
    const late = run(state, [
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'running',
        status: 'failed',
        rawOutput: { output: '' }
      }
    ])
    expect(kinds(late)).toEqual(['tool_result'])
  })
})

describe('tool results', () => {
  it.each([
    [
      'text content wins',
      { content: [{ type: 'content', content: { type: 'text', text: 'a' } }], rawOutput: 'b' },
      'a'
    ],
    [
      'several text contents join with newlines',
      {
        content: [
          { type: 'content', content: { type: 'text', text: 'a' } },
          { type: 'content', content: { type: 'text', text: 'b' } }
        ]
      },
      'a\nb'
    ],
    ['a string rawOutput', { rawOutput: 'plain' }, 'plain'],
    ['{output, exit_code}', { rawOutput: { output: 'out', exit_code: 2 } }, 'out'],
    ['an empty object', { rawOutput: {} }, ''],
    ['another object, as JSON', { rawOutput: { items: [1] } }, '{"items":[1]}'],
    ['nothing at all', {}, '']
  ])('%s', (_name, update, expected) => {
    expect(toolResultText({ toolCallId: 'c', ...update } as never)).toBe(expected)
  })
})

describe('the other updates', () => {
  it('reports the context window, commands, config, mode and title', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      { sessionUpdate: 'usage_update', used: 10190, size: 1048576 },
      {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'goal', description: 'Run until done.' },
          { name: 'compact', description: '' },
          { description: 'nameless' }
        ]
      },
      {
        sessionUpdate: 'config_option_update',
        configOptions: [
          { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [] }
        ]
      },
      { sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' },
      { sessionUpdate: 'session_info_update', title: 'Create And Read Files' }
    ])
    expect(out).toEqual([
      { kind: 'context', used: 10190, size: 1048576 },
      {
        kind: 'commands',
        commands: [{ name: '/goal', description: 'Run until done.' }, { name: '/compact' }]
      },
      {
        kind: 'config',
        configOptions: [
          { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [] }
        ]
      },
      { kind: 'mode', modeId: 'accept-edits' },
      { kind: 'title', title: 'Create And Read Files' }
    ])
  })

  it('ignores unknown kinds and the unmodelled plan', () => {
    const state = createAcpMapperState()
    const out = run(state, [
      { sessionUpdate: 'subagent_update', anything: 1 },
      { sessionUpdate: 'plan', entries: [] }
    ])
    expect(out).toEqual([
      { kind: 'ignore', reason: 'unknown session update "subagent_update"' },
      { kind: 'ignore', reason: 'plan (not modelled)' }
    ])
  })
})

describe('acpSelectValue', () => {
  const options = [
    { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-hydrogen', options: [] },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'low',
      options: []
    },
    { id: 'flag', name: 'Flag', type: 'boolean', currentValue: true }
  ] as never

  it('reads a select by id, then by category; never a boolean', () => {
    expect(acpSelectValue(options, 'model')).toBe('gemini-4-hydrogen')
    expect(acpSelectValue(options, 'thought_level')).toBe('low')
    expect(acpSelectValue(options, 'flag')).toBeNull()
    expect(acpSelectValue(options, 'mode')).toBeNull()
    expect(acpSelectValue(undefined, 'model')).toBeNull()
  })
})
