/**
 * The opencode 2.x cold-history converter (ADR-097 S4) and the 2.x status-line
 * seed: stored `Session.Message` rows → the transcript and accounting a
 * reopened chat shows. Parity with the live mapper is `history-parity.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Session_Message_Info } from '../protocol-v2/openapi'
import { buildSessionMessageWrapper } from '../../../shared/session-message-wrapper'
import { slimTranscript } from '../../automode/classifier'
import {
  childSessionsOf,
  convertOpencodeHistory,
  HISTORY_READ_CONCURRENCY,
  MAX_HISTORY_CHILDREN,
  readOpencodeHistory
} from '../history'

vi.mock('../../auth/OpencodeAuthProvider', () => ({
  opencodeAuthProvider: { buildAccountRef: () => ({ billingType: 'api' }) }
}))
vi.mock('../model-discovery', () => ({ getOpencodeModelContextWindow: () => 1_000 }))

import {
  lastOpencodeModel,
  opencodeActiveDurationMs,
  opencodeHistorySeed,
  opencodeHistoryStatusLine
} from '../history-status-line'

type Assistant = Extract<Session_Message_Info, { type: 'assistant' }>
type Part = Assistant['content'][number]

const MODEL = { providerID: 'openai', id: 'gpt-x' }
const TOKENS = { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } }

const user = (id: string, created: number, text: string): Session_Message_Info => ({
  id,
  type: 'user',
  text,
  time: { created }
})
const assistant = (
  id: string,
  created: number,
  content: Part[],
  extra: Partial<Assistant> = {}
): Session_Message_Info => ({
  id,
  type: 'assistant',
  agent: 'build',
  model: MODEL,
  content,
  time: { created, completed: created + 10 },
  ...extra
})
const idle = (
  id: string,
  created: number,
  outcome: 'succeeded' | 'failed' | 'interrupted' = 'succeeded'
): Session_Message_Info => ({ id, type: 'idle', outcome, time: { created } })
const subagent = (id: string, state: Extract<Part, { type: 'tool' }>['state']): Part => ({
  type: 'tool',
  id,
  name: 'subagent',
  state,
  time: { created: 1 }
})

describe('convertOpencodeHistory', () => {
  it('a stored user row that is a delivered session message is a note, like it was live (slice 1a)', () => {
    const wrapped = buildSessionMessageWrapper(
      { key: 'sess-sender-1', title: 'Triage assistant' },
      'ticket 12 is yours'
    )
    const { messages } = convertOpencodeHistory([
      user('msg_u', 1, 'go'),
      user('msg_claudeui_x', 2, wrapped),
      user('msg_mention', 3, 'what does <session-message> mean?')
    ])
    expect(messages.map((m) => [m.id, m.role])).toEqual([
      ['msg_u', 'user'],
      ['msg_claudeui_x', 'system'],
      ['msg_mention', 'user']
    ])
    expect(messages[1].content).toEqual([
      {
        type: 'context_note',
        title: 'Message from Triage assistant',
        fragments: [{ text: 'ticket 12 is yours', label: 'from another session, not from you' }],
        source: 'session-message',
        from: 'sess-sender-1'
      }
    ])
    expect(slimTranscript(messages)).toBe(
      ['User: go', 'User: what does <session-message> mean?'].join('\n')
    )
  })

  it('a step row carries the model it ran on as providerID/id, the variant dropped', () => {
    const { messages } = convertOpencodeHistory([
      user('msg_u', 1, 'go'),
      assistant('msg_a', 2, [{ type: 'text', text: 'ok' }], {
        model: { providerID: 'openrouter', id: 'anthropic/claude-haiku-4.5', variant: 'high' }
      })
    ])
    expect(messages.find((m) => m.id === 'msg_a')?.model).toBe(
      'openrouter/anthropic/claude-haiku-4.5'
    )
    expect(messages.find((m) => m.id === 'msg_u')).not.toHaveProperty('model')
  })

  it('a step is one row: text / thinking / tool_use in order, then its results in call order', () => {
    const { messages } = convertOpencodeHistory([
      user('msg_u', 1, 'go'),
      assistant('msg_a', 2, [
        { type: 'reasoning', text: 'plan', time: { created: 2, completed: 7 } },
        { type: 'text', text: 'ok' },
        {
          type: 'tool',
          id: 'c1',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'ls' },
            content: [{ type: 'text', text: 'a' }]
          },
          time: { created: 3 }
        },
        {
          type: 'tool',
          id: 'c2',
          name: 'edit',
          state: {
            status: 'error',
            input: { path: 'x' },
            error: { type: 'permission.rejected', message: 'User denied' }
          },
          time: { created: 4 }
        }
      ])
    ])
    expect(messages).toEqual([
      { id: 'msg_u', role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: 1 },
      {
        id: 'msg_a',
        role: 'assistant',
        timestamp: 2,
        model: 'openai/gpt-x',
        content: [
          { type: 'thinking', text: 'plan', durationMs: 5 },
          { type: 'text', text: 'ok' },
          { type: 'tool_use', toolUseId: 'c1', toolName: 'shell', toolInput: { command: 'ls' } },
          { type: 'tool_use', toolUseId: 'c2', toolName: 'edit', toolInput: { path: 'x' } },
          { type: 'tool_result', toolUseId: 'c1', toolResult: 'a', isError: false },
          { type: 'tool_result', toolUseId: 'c2', toolResult: 'User denied', isError: true }
        ]
      }
    ])
  })

  it('goal synthetic rows are compact notes, numbered per goal; other synthetic rows stay out (D9)', () => {
    const goal = { source: 'goal', goalID: 'g1' }
    const { messages } = convertOpencodeHistory([
      {
        id: 'k',
        type: 'synthetic',
        text: 'kickoff',
        description: 'Goal: ship it',
        metadata: goal,
        time: { created: 1 }
      },
      { id: 'c1', type: 'synthetic', text: 'tests fail', metadata: goal, time: { created: 2 } },
      {
        id: 'o',
        type: 'synthetic',
        text: 'plain',
        metadata: { source: 'plan' },
        time: { created: 3 }
      },
      { id: 'c2', type: 'synthetic', text: 'lint fails', metadata: goal, time: { created: 4 } }
    ])
    expect(messages.map((m) => m.id)).toEqual(['k', 'c1', 'c2'])
    expect(messages.map((m) => m.content[0])).toEqual([
      { type: 'context_note', title: 'Goal set', fragments: [{ text: 'ship it' }] },
      {
        type: 'context_note',
        title: 'Goal round 1',
        fragments: [{ text: 'tests fail' }]
      },
      { type: 'context_note', title: 'Goal round 2', fragments: [{ text: 'lint fails' }] }
    ])
  })

  it('drops empty text/thinking, empty steps, and rows that carry no transcript', () => {
    const { messages } = convertOpencodeHistory([
      assistant('msg_e', 1, [
        { type: 'reasoning', text: '', time: { created: 1, completed: 2 } },
        { type: 'text', text: '' }
      ]),
      { id: 's', type: 'synthetic', text: 'note', time: { created: 2 } },
      { id: 'y', type: 'system', text: 'sys', time: { created: 3 } },
      { id: 'm', type: 'model-switched', model: MODEL, time: { created: 4 } },
      idle('i', 5, 'interrupted'),
      {
        id: 'c',
        type: 'compaction',
        status: 'failed',
        reason: 'auto',
        error: { type: 'x', message: 'y' },
        time: { created: 6 }
      },
      {
        id: 'r',
        type: 'compaction',
        status: 'running',
        reason: 'auto',
        summary: '',
        time: { created: 7 }
      }
    ])
    expect(messages).toEqual([])
  })

  it('a completed compaction is a separator row with its summary', () => {
    expect(
      convertOpencodeHistory([
        {
          id: 'msg_k',
          type: 'compaction',
          status: 'completed',
          reason: 'manual',
          summary: '## Objective',
          time: { created: 9 }
        }
      ]).messages
    ).toEqual([
      {
        id: 'msg_k',
        role: 'system',
        content: [{ type: 'compact_separator', text: '## Objective' }],
        timestamp: 9
      }
    ])
  })

  it('a still-streaming tool shows its card with no input and no result', () => {
    const { messages } = convertOpencodeHistory([
      assistant('msg_a', 1, [
        {
          type: 'tool',
          id: 'c',
          name: 'write',
          state: { status: 'streaming', input: '{"pa' },
          time: { created: 1 }
        }
      ])
    ])
    expect(messages[0].content).toEqual([
      { type: 'tool_use', toolUseId: 'c', toolName: 'write', toolInput: {} }
    ])
  })

  it('a subagent call: the child transcript under the call (no child prompt), one notification', () => {
    const rows = [
      assistant('msg_a', 1, [
        subagent('call_1', {
          status: 'completed',
          input: { agent: 'general' },
          content: [
            {
              type: 'text',
              text: '<subagent sessionID="ses_c" state="completed">\nfine\n</subagent>'
            }
          ],
          metadata: { sessionID: 'ses_c', status: 'completed' }
        })
      ])
    ]
    const child = [
      user('msg_cu', 2, 'You are a subagent'),
      assistant('msg_c', 3, [{ type: 'text', text: 'fine' }])
    ]
    const history = convertOpencodeHistory(rows, new Map([['ses_c', child]]))
    expect(history.messages[0].content.at(-1)).toEqual({
      type: 'tool_result',
      toolUseId: 'call_1',
      toolResult: 'fine',
      isError: false
    })
    expect(history.subagentMessages).toEqual({
      call_1: [
        {
          id: 'msg_c',
          role: 'assistant',
          content: [{ type: 'text', text: 'fine' }],
          timestamp: 3,
          model: 'openai/gpt-x'
        }
      ]
    })
    // No usage: this fixture's call carries no end time and its child's step no tokens (nothing is invented).
    expect(history.taskNotifications).toEqual([
      {
        taskId: 'ses_c',
        toolUseId: 'call_1',
        status: 'completed',
        outputFile: '',
        summary: 'fine',
        runIndex: 1
      }
    ])
  })

  it('a notification carries the run’s usage, summary and index as the mapper counts them live', () => {
    const call = (extra: Partial<Extract<Part, { type: 'tool' }>> = {}): Part => ({
      type: 'tool',
      id: 'call_1',
      name: 'subagent',
      state: {
        status: 'completed',
        input: { agent: 'general' },
        content: [
          {
            type: 'text',
            text: `<subagent sessionID="ses_c" state="completed">
${'x'.repeat(150)}
</subagent>`
          }
        ],
        metadata: { sessionID: 'ses_c', status: 'completed' }
      },
      time: { created: 1, ran: 2, completed: 20 },
      ...extra
    })
    const child = [
      assistant(
        'msg_c1',
        3,
        [
          {
            type: 'tool',
            id: 'call_r',
            name: 'read',
            state: {
              status: 'completed',
              input: {},
              content: [{ type: 'text', text: 'x' }],
              metadata: {}
            },
            time: { created: 3 }
          }
        ],
        { cost: 0.01, tokens: TOKENS }
      ),
      // A step with no figures (still running when read) counts for nothing.
      assistant('msg_c2', 5, [{ type: 'text', text: 'done' }], { cost: 0.02, tokens: TOKENS }),
      assistant('msg_c3', 7, [{ type: 'text', text: 'unmetered' }])
    ]
    const [note] = convertOpencodeHistory(
      [assistant('msg_a', 1, [call()])],
      new Map([['ses_c', child]])
    ).taskNotifications
    expect(note).toMatchObject({
      runIndex: 1,
      // input + output + reasoning of the two metered steps; cache is not part of it.
      usage: { totalTokens: 2 * 125, toolUses: 1, durationMs: 18 }
    })
    expect(note.summary).toBe('x'.repeat(100))
    // A foreground run says nothing of the background.
    expect(note).not.toHaveProperty('isBackgrounded')
  })

  it('a background call is marked, summarised by its child’s last text, timed to the child’s idle', () => {
    const rows = [
      assistant('msg_a', 1, [
        {
          type: 'tool',
          id: 'call_1',
          name: 'subagent',
          state: {
            status: 'completed',
            input: { background: true },
            content: [{ type: 'text', text: 'working in the background' }],
            metadata: { sessionID: 'ses_c', status: 'running' }
          },
          time: { created: 1, ran: 2, completed: 3 }
        }
      ])
    ]
    const child = [
      assistant('msg_c', 4, [{ type: 'text', text: 'all done' }], { cost: 0.01, tokens: TOKENS }),
      idle('i', 50)
    ]
    const [note] = convertOpencodeHistory(rows, new Map([['ses_c', child]])).taskNotifications
    expect(note).toMatchObject({
      status: 'completed',
      isBackgrounded: true,
      summary: 'all done',
      runIndex: 1,
      usage: { totalTokens: 125, toolUses: 0, durationMs: 48 }
    })
  })

  it('a root move’s move-only wake of the child (a `location-switched` + `idle` pair, no assistant row) ends no run', () => {
    const rows = [
      assistant('msg_a', 1, [
        {
          type: 'tool',
          id: 'call_1',
          name: 'subagent',
          state: {
            status: 'completed',
            input: { background: true },
            content: [{ type: 'text', text: 'working in the background' }],
            metadata: { sessionID: 'ses_c', status: 'running' }
          },
          time: { created: 1, ran: 2, completed: 3 }
        }
      ])
    ]
    const child = [
      assistant('msg_c', 4, [{ type: 'text', text: 'all done' }], { cost: 0.01, tokens: TOKENS }),
      idle('i', 50),
      { id: 'msg_loc', type: 'location-switched', time: { created: 900 } },
      idle('i_move', 901)
    ] as unknown as Session_Message_Info[]
    // Timed to the idle that closed the work (50), not the wake's (901): what live sends.
    const [note] = convertOpencodeHistory(rows, new Map([['ses_c', child]])).taskNotifications
    expect(note).toMatchObject({
      status: 'completed',
      summary: 'all done',
      usage: { durationMs: 48 }
    })
    // A wake that FAILED is reported live, so it still ends the run.
    const failedWake = [...child.slice(0, 2), idle('i_fail', 901, 'failed')]
    expect(
      convertOpencodeHistory(rows, new Map([['ses_c', failedWake]])).taskNotifications[0]
    ).toMatchObject({ status: 'failed', usage: { durationMs: 899 } })
  })

  it.each([
    [{ type: 'aborted', message: 'Tool execution aborted (sessionID: ses_c)' }, 'stopped'],
    [{ type: 'tool.execution', message: 'Subagent failed (sessionID: ses_c): boom' }, 'failed']
  ] as const)(
    'a subagent call that errored (%j) is `%s`, its child found from the message',
    (error, status) => {
      const rows = [
        assistant('msg_a', 1, [subagent('call_1', { status: 'error', input: {}, error })])
      ]
      expect(childSessionsOf(rows)).toEqual(['ses_c'])
      const [note] = convertOpencodeHistory(rows).taskNotifications
      expect(note).toMatchObject({ taskId: 'ses_c', status })
      // The call itself failed: no background run, the error is what the card shows (as live).
      expect(note).not.toHaveProperty('isBackgrounded')
    }
  )

  it('2.3.0: a run whose child woke for a later round reads as ONE run; the `<subagent>` reports show nothing', () => {
    const report = (id: string, created: number, state: string, text: string) =>
      ({
        id,
        type: 'synthetic',
        text: `<subagent sessionID="ses_c" state="${state}" description="d">\n${text}\n</subagent>`,
        description: 'd',
        metadata: { source: 'subagent', childID: 'ses_c', agent: 'general', state: 'completed' },
        time: { created }
      }) as unknown as Session_Message_Info
    const rows = [
      user('msg_u', 1, 'go'),
      assistant('msg_a', 2, [
        {
          type: 'tool',
          id: 'call_1',
          name: 'subagent',
          state: {
            status: 'completed',
            input: { agent: 'general', description: 'd', prompt: 'p' },
            content: [{ type: 'text', text: 'The subagent is working in the background' }],
            metadata: { sessionID: 'ses_c', status: 'running' }
          },
          time: { created: 2, ran: 3, completed: 4 }
        }
      ]),
      idle('i_own1', 6),
      // Round one ended with the child's background shell still running.
      report('msg_r1', 20, 'running', 'first round\n\nBackground work still running:\n- shell'),
      assistant('msg_w1', 21, [{ type: 'text', text: 'noted' }]),
      idle('i_own2', 25),
      report('msg_r2', 60, 'completed', 'second round'),
      assistant('msg_w2', 61, [{ type: 'text', text: 'all done' }]),
      idle('i_own3', 65)
    ]
    const child = [
      user('msg_cu', 5, 'You are a subagent spawned by another session.\np'),
      assistant('msg_c1', 7, [{ type: 'text', text: 'first round' }], {
        cost: 0.01,
        tokens: TOKENS
      }),
      idle('i_c1', 19),
      { id: 'msg_cn', type: 'synthetic', text: 'shell finished', time: { created: 50 } },
      assistant('msg_c2', 51, [{ type: 'text', text: 'second round' }], {
        cost: 0.01,
        tokens: TOKENS
      }),
      idle('i_c2', 59)
    ] as Session_Message_Info[]
    const history = convertOpencodeHistory(rows, new Map([['ses_c', child]]))
    // The reports (and the child's own notice) are synthetic rows: nothing a transcript shows.
    expect(history.messages.map((m) => [m.id, m.role])).toEqual([
      ['msg_u', 'user'],
      ['msg_a', 'assistant'],
      ['msg_w1', 'assistant'],
      ['msg_w2', 'assistant']
    ])
    expect(history.subagentMessages.call_1.map((m) => m.id)).toEqual(['msg_c1', 'msg_c2'])
    // The run's one notification: the last round's outcome and words, every round's usage,
    // timed from the call's start to the last idle (what the live mapper sends at that end).
    expect(history.taskNotifications).toEqual([
      {
        taskId: 'ses_c',
        toolUseId: 'call_1',
        status: 'completed',
        outputFile: '',
        summary: 'second round',
        usage: { totalTokens: 250, toolUses: 0, durationMs: 56 },
        runIndex: 1,
        isBackgrounded: true
      }
    ])

    // Reopened between the rounds (its last report still says `running`): the child may
    // still be working, and nothing follows it after a reopen — `unfinished`, not `completed`.
    const between = convertOpencodeHistory(
      rows.filter((row) => row.time.created < 50),
      new Map([['ses_c', child.filter((row) => row.time.created < 50)]])
    )
    expect(between.taskNotifications).toMatchObject([
      { toolUseId: 'call_1', status: 'unfinished', summary: 'first round', isBackgrounded: true }
    ])
  })

  it('a child RESUMED by a second call: each call shows its own run (as live re-links it)', () => {
    const call = (id: string, ran: number): Part => ({
      type: 'tool',
      id,
      name: 'subagent',
      state: {
        status: 'completed',
        input: { agent: 'general' },
        content: [{ type: 'text', text: 'ok' }],
        metadata: { sessionID: 'ses_c', status: 'completed' }
      },
      time: { created: ran - 1, ran }
    })
    const rows = [
      assistant('msg_a', 1, [call('call_1', 2)]),
      assistant('msg_b', 10, [call('call_2', 11)])
    ]
    const child = [
      user('msg_cu1', 3, 'first prompt'),
      assistant('msg_c1', 4, [{ type: 'text', text: 'first run' }]),
      idle('i1', 5),
      user('msg_cu2', 12, 'second prompt'),
      assistant('msg_c2', 13, [{ type: 'text', text: 'second run' }]),
      idle('i2', 14)
    ]
    const history = convertOpencodeHistory(rows, new Map([['ses_c', child]]))
    const texts = (call: string) =>
      history.subagentMessages[call]?.map((m) => (m.content[0] as { text: string }).text)
    expect(texts('call_1')).toEqual(['first run'])
    expect(texts('call_2')).toEqual(['second run'])
    expect(history.taskNotifications.map((n) => n.toolUseId)).toEqual(['call_1', 'call_2'])
    // The second call is the child's second run.
    expect(history.taskNotifications.map((n) => n.runIndex)).toEqual([1, 2])
  })

  it('a background call takes its child’s stored outcome, or `unfinished`', () => {
    const rows = [
      assistant('msg_a', 1, [
        subagent('call_1', {
          status: 'completed',
          input: { background: true },
          content: [{ type: 'text', text: 'working in the background' }],
          metadata: { sessionID: 'ses_c', status: 'running' }
        })
      ])
    ]
    expect(convertOpencodeHistory(rows).taskNotifications[0].status).toBe('unfinished')
    expect(
      convertOpencodeHistory(rows, new Map([['ses_c', [idle('i', 5, 'failed')]]]))
        .taskNotifications[0].status
    ).toBe('failed')
  })

  describe('a background call a later call took over while its child ran (live: SUPERSEDED_SUMMARY)', () => {
    const call = (id: string, ran: number): Part => ({
      type: 'tool',
      id,
      name: 'subagent',
      state: {
        status: 'completed',
        input: { agent: 'general', background: true },
        content: [{ type: 'text', text: 'working in the background' }],
        metadata: { sessionID: 'ses_c', status: 'running' }
      },
      time: { created: ran - 1, ran, completed: ran + 1 }
    })
    const rows = [
      assistant('msg_a', 1, [call('call_1', 2)]),
      assistant('msg_b', 20, [call('call_2', 21)])
    ]

    it('reads `completed` with the superseded summary, keeping runIndex and isBackgrounded', () => {
      // One idle row, at the end of the later run: the steered run has none of its own.
      const child = [
        user('msg_cu1', 3, 'first prompt'),
        assistant('msg_c1', 4, [{ type: 'text', text: 'first run so far' }], {
          cost: 0.01,
          tokens: TOKENS
        }),
        user('msg_cu2', 22, 'second prompt'),
        assistant('msg_c2', 23, [{ type: 'text', text: 'both done' }]),
        idle('i', 40)
      ]
      const { taskNotifications } = convertOpencodeHistory(rows, new Map([['ses_c', child]]))
      expect(taskNotifications).toMatchObject([
        {
          toolUseId: 'call_1',
          status: 'completed',
          summary: 'continued by a later call',
          runIndex: 1,
          isBackgrounded: true,
          // Ends where the later call starts.
          usage: { totalTokens: 125, durationMs: 19 }
        },
        {
          toolUseId: 'call_2',
          status: 'completed',
          summary: 'both done',
          runIndex: 2,
          isBackgrounded: true
        }
      ])
    })

    it('a run that has its own idle row keeps that outcome even with a later call', () => {
      const child = [
        user('msg_cu1', 3, 'first prompt'),
        assistant('msg_c1', 4, [{ type: 'text', text: 'first done' }]),
        idle('i1', 5, 'failed'),
        user('msg_cu2', 22, 'second prompt'),
        idle('i2', 40)
      ]
      const { taskNotifications } = convertOpencodeHistory(rows, new Map([['ses_c', child]]))
      expect(taskNotifications[0]).toMatchObject({ status: 'failed', summary: 'first done' })
    })

    it('the LAST call with no idle row is still `unfinished` (the app quit while it ran)', () => {
      const child = [
        user('msg_cu1', 3, 'first prompt'),
        idle('i1', 5),
        user('msg_cu2', 22, 'second prompt'),
        assistant('msg_c2', 23, [{ type: 'text', text: 'halfway' }])
      ]
      const { taskNotifications } = convertOpencodeHistory(rows, new Map([['ses_c', child]]))
      expect(taskNotifications[1]).toMatchObject({ status: 'unfinished', runIndex: 2 })
      expect(taskNotifications[1].summary).toBe('halfway')
    })

    it('a child whose rows could not be read is `unfinished`, not superseded', () => {
      const { taskNotifications } = convertOpencodeHistory(rows)
      expect(taskNotifications.map((n) => n.status)).toEqual(['unfinished', 'unfinished'])
    })
  })

  it('a session migrated from 1.x keeps `task` + `metadata.sessionId` and `apply_patch` files', () => {
    const rows = [
      assistant('msg_a', 1, [
        {
          type: 'tool',
          id: 'call_t',
          name: 'task',
          state: {
            status: 'completed',
            input: { subagent_type: 'general' },
            content: [{ type: 'text', text: 'task_id: ses_old' }],
            metadata: { sessionId: 'ses_old' }
          },
          time: { created: 1 }
        },
        {
          type: 'tool',
          id: 'call_p',
          name: 'apply_patch',
          state: {
            status: 'completed',
            input: {},
            content: [{ type: 'text', text: 'ok' }],
            metadata: {
              files: [
                { relativePath: 'a.ts', patch: '@@', type: 'update', additions: 1, deletions: 0 }
              ]
            }
          },
          time: { created: 2 }
        }
      ])
    ]
    expect(childSessionsOf(rows)).toEqual(['ses_old'])
    expect(convertOpencodeHistory(rows).messages[0].content.at(-1)).toMatchObject({
      toolUseId: 'call_p',
      fileDiffs: [{ path: 'a.ts', patch: '@@', changeType: 'update', additions: 1, deletions: 0 }]
    })
  })
})

describe('readOpencodeHistory', () => {
  const call = (child: string): Part =>
    subagent(`call_${child}`, {
      status: 'completed',
      input: {},
      content: [{ type: 'text', text: 'x' }],
      metadata: { sessionID: child }
    })

  it('reads children breadth-first, nested ones too, and skips one it cannot read', async () => {
    const store: Record<string, Session_Message_Info[]> = {
      ses_root: [assistant('a', 1, [call('ses_1'), call('ses_gone')])],
      ses_1: [assistant('b', 2, [call('ses_2')])],
      ses_2: [assistant('c', 3, [{ type: 'text', text: 'deep' }])]
    }
    const list = vi.fn(async (id: string) => {
      if (!store[id]) throw new Error('404')
      return store[id]
    })
    const { rows, children } = await readOpencodeHistory(list, 'ses_root')
    expect(rows).toBe(store.ses_root)
    expect([...children.keys()]).toEqual(['ses_1', 'ses_2'])
    const history = convertOpencodeHistory(rows, children)
    expect(Object.keys(history.subagentMessages).sort()).toEqual(['call_ses_1', 'call_ses_2'])
  })

  it('reads siblings in parallel, bounded, and keeps call order whatever answers first', async () => {
    const kids = Array.from({ length: 20 }, (_, i) => `ses_${i}`)
    let inFlight = 0
    let peak = 0
    const list = vi.fn(async (id: string) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      // Later siblings answer first.
      const delay = id === 'root' ? 0 : 20 - Number(id.slice(4))
      await new Promise((r) => setTimeout(r, delay))
      inFlight--
      return id === 'root'
        ? [assistant('a', 1, kids.map(call))]
        : [assistant(`m_${id}`, 2, [{ type: 'text', text: id }])]
    })
    const { children } = await readOpencodeHistory(list, 'root')
    expect([...children.keys()]).toEqual(kids)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(HISTORY_READ_CONCURRENCY)
  })

  it('stops at MAX_HISTORY_CHILDREN', async () => {
    const many = Array.from({ length: MAX_HISTORY_CHILDREN + 5 }, (_, i) => call(`ses_${i}`))
    const list = vi.fn(async (id: string) =>
      id === 'root'
        ? [assistant('a', 1, many)]
        : [assistant(`m_${id}`, 2, [{ type: 'text', text: id }])]
    )
    const { children } = await readOpencodeHistory(list, 'root')
    expect(children.size).toBe(MAX_HISTORY_CHILDREN)
  })
})

describe('the 2.x status-line seed', () => {
  const rows: Session_Message_Info[] = [
    user('u1', 1_000, 'a'),
    assistant('a1', 1_100, [], { cost: 0.5, tokens: TOKENS }),
    idle('i1', 2_000),
    user('u2', 5_000, 'b'),
    assistant('a2', 5_100, [], {
      cost: 0.25,
      tokens: { input: 300, output: 10, reasoning: 0, cache: { read: 50, write: 0 } },
      model: { providerID: 'anthropic', id: 'claude-x' }
    }),
    // The compaction's own request is billed, but its prompt is not the context.
    {
      id: 'k',
      type: 'compaction',
      status: 'completed',
      reason: 'auto',
      summary: 's',
      cost: 0.1,
      tokens: { input: 900, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 5_200 }
    },
    idle('i2', 5_600)
  ]

  it('sums steps and compactions, prices each on its own model, keeps the last step’s context', () => {
    const seed = opencodeHistorySeed(rows, { providerID: 'openai', modelID: 'gpt-x' })
    expect(seed.engineReportedCostUsd).toBeCloseTo(0.85, 10)
    expect(seed.tokens).toEqual({ input: 1_300, output: 40, cacheWrite: 2, cacheRead: 60 })
    expect(seed.lastContextLength).toBe(350)
    expect([...seed.modelCosts.keys()].sort()).toEqual(['claude-x', 'gpt-x'])
    expect(seed.totalDurationMs).toBe(1_000 + 600)
  })

  it('active time runs from a turn’s first row to its idle; an open turn to its last step', () => {
    expect(
      opencodeActiveDurationMs([
        user('u', 0, 'x'),
        assistant('a', 10, []),
        idle('i', 50),
        user('v', 100, 'y'),
        assistant('b', 110, [])
      ])
    ).toBe(50 + 20)
  })

  it('the line reports the seed; the last step names the model', () => {
    const line = opencodeHistoryStatusLine(rows, lastOpencodeModel(rows))
    expect(line).toMatchObject({
      totalInputTokens: 1_300,
      totalOutputTokens: 40,
      contextWindow: { used: 350, size: 1_000 },
      usedPercentage: 35,
      turnStartedAtMs: null
    })
    expect(lastOpencodeModel(rows)).toEqual({ providerID: 'anthropic', modelID: 'claude-x' })
    expect(lastOpencodeModel([user('u', 1, 'x')])).toEqual({ providerID: '', modelID: '' })
  })
})
