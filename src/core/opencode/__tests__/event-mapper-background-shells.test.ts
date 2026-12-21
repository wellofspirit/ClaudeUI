/**
 * opencode background shells as `local_bash` roster tasks (ADR-073 §7). Wire shapes from the
 * 2.6.5 live probe: a backgrounded `shell` call settles with `metadata.status: 'running'` and its
 * `shellID`; its end is the session-less `shell.exited`.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { OpencodeEvent } from '../protocol-v2/events'
import type { Session_Message_Info } from '../protocol-v2/openapi'
import { OpencodeEventMapper, type OpencodeMapperOutput } from '../event-mapper'
import { shellSummary, terminalStatus } from '../background-shells'

const SID = 'ses_own'
const CHILD = 'ses_child'
const MSG = 'msg_a1'
const DIR = '/ws/main'
const MODEL = { providerID: 'openai', id: 'gpt-x' }

let clock = 1_000
let seq = 0
function ev(type: string, data: Record<string, unknown>, directory: string | null = DIR) {
  clock += 1
  return {
    id: `evt_${++seq}`,
    type,
    created: clock,
    ...(directory ? { location: { directory } } : {}),
    data
  } as unknown as OpencodeEvent
}
const of = <K extends OpencodeMapperOutput['kind']>(
  outputs: readonly OpencodeMapperOutput[],
  kind: K
) => outputs.filter((o): o is Extract<OpencodeMapperOutput, { kind: K }> => o.kind === kind)

let mapper: OpencodeEventMapper
const map = (...events: OpencodeEvent[]) => events.flatMap((event) => mapper.map(event))

const step = (id = MSG, session = SID) =>
  ev('session.step.started', {
    sessionID: session,
    assistantMessageID: id,
    agent: 'build',
    model: MODEL,
    started: clock + 1
  })
const call = (id: string, input: Record<string, unknown>, session = SID, msg = MSG) => [
  ev('session.tool.input.started', {
    sessionID: session,
    assistantMessageID: msg,
    id,
    name: 'shell'
  }),
  ev('session.tool.called', {
    sessionID: session,
    assistantMessageID: msg,
    id,
    input,
    executed: false
  })
]
const settled = (
  id: string,
  metadata: Record<string, unknown>,
  session = SID,
  msg = MSG,
  directory: string | null = DIR
) =>
  ev(
    'session.tool.success',
    {
      sessionID: session,
      assistantMessageID: msg,
      id,
      content: [{ type: 'text', text: 'Command moved to the background (shell ID: x).' }],
      metadata,
      executed: false
    },
    directory
  )
const BG = (shellID: string) => ({ status: 'running', truncated: false, shellID, pid: 42 })
const exited = (id: string, status: string, exit?: number) =>
  ev('shell.exited', { id, status, ...(exit !== undefined ? { exit } : {}) }, null)

/** A shell call of the own session that settles backgrounded. */
const backgrounded = (callID = 'call_s', shellID = 'sh_1', command = 'npm run dev') => [
  step(),
  ...call(callID, { command, background: true }),
  settled(callID, BG(shellID))
]

beforeEach(() => {
  mapper = new OpencodeEventMapper({ sessionID: SID })
})

describe('a backgrounded shell call', () => {
  it('registers a background local_bash task at its settle, keyed by the call', () => {
    const out = map(...backgrounded())
    expect(of(out, 'tool-result')).toHaveLength(1)
    expect(of(out, 'task-started')).toEqual([
      {
        kind: 'task-started',
        data: {
          toolUseId: 'call_s',
          taskId: 'sh_1',
          taskType: 'local_bash',
          runIndex: 1,
          startedAt: expect.any(Number),
          isBackgrounded: true,
          wakesParent: true,
          description: 'npm run dev'
        }
      }
    ])
    expect(mapper.hasLiveBackgroundShell()).toBe(true)
    expect(mapper.backgroundShell('call_s')).toMatchObject({ shellID: 'sh_1', directory: DIR })
  })

  it('a call moved to the background at its timeout settles the same way', () => {
    const out = map(
      step(),
      ...call('call_t', { command: 'make', timeout: 1000 }),
      settled('call_t', BG('sh_t'))
    )
    expect(of(out, 'task-started')[0].data).toMatchObject({ taskId: 'sh_t', isBackgrounded: true })
  })

  it('a shell call that finished in the foreground registers nothing', () => {
    const out = map(
      step(),
      ...call('call_f', { command: 'ls' }),
      settled('call_f', { truncated: false, exit: 0, outputLength: 3 })
    )
    expect(of(out, 'task-started')).toEqual([])
    expect(mapper.hasLiveBackgroundShell()).toBe(false)
  })

  it('a non-shell call with the same metadata is not a shell', () => {
    const out = map(
      step(),
      ev('session.tool.input.started', {
        sessionID: SID,
        assistantMessageID: MSG,
        id: 'c',
        name: 'read'
      }),
      settled('c', BG('sh_x'))
    )
    expect(of(out, 'task-started')).toEqual([])
  })
})

describe('its end (shell.exited)', () => {
  it.each([
    ['exited', 0, 'completed', 'Background command "npm run dev" completed (exit code 0)'],
    ['exited', 2, 'failed', 'Background command "npm run dev" failed with exit code 2'],
    ['killed', undefined, 'stopped', 'Background command "npm run dev" was stopped'],
    ['timeout', undefined, 'failed', 'Background command "npm run dev" was stopped at its timeout']
  ] as const)('%s (exit %s) → %s', (status, exit, expected, summary) => {
    map(...backgrounded())
    expect(map(exited('sh_1', status, exit))).toEqual([
      {
        kind: 'task-notification',
        notification: {
          taskId: 'sh_1',
          toolUseId: 'call_s',
          status: expected,
          outputFile: '',
          summary,
          runIndex: 1,
          isBackgrounded: true
        }
      }
    ])
    expect(mapper.hasLiveBackgroundShell()).toBe(false)
  })

  it('is told once; a running status, another server shell and a repeat are ignored', () => {
    map(...backgrounded())
    expect(map(exited('sh_1', 'running'))).toEqual([])
    expect(map(exited('sh_other', 'exited', 0))).toEqual([])
    expect(map(exited('sh_1', 'exited', 0))).toHaveLength(1)
    expect(map(exited('sh_1', 'killed'))).toEqual([])
  })

  it('an end that raced ahead of the settle still ends the task at registration', () => {
    map(step(), ...call('call_s', { command: 'true', background: true }))
    expect(map(exited('sh_1', 'exited', 0))).toEqual([])
    const out = map(settled('call_s', BG('sh_1')))
    expect(out.map((o) => o.kind)).toEqual(['tool-result', 'task-started', 'task-notification'])
    expect(mapper.hasLiveBackgroundShell()).toBe(false)
  })

  it('a still-running shell is announced again after a gap; an ended one is not', () => {
    map(...backgrounded())
    expect(of(mapper.shellStillRunning('sh_1'), 'task-started')).toHaveLength(1)
    map(exited('sh_1', 'exited', 0))
    expect(mapper.shellStillRunning('sh_1')).toEqual([])
    expect(mapper.liveShells()).toEqual([])
  })
})

describe('a subagent’s shell', () => {
  it('registers under the child’s call, so the roster nests it under the agent', () => {
    map(
      step(),
      ev('session.tool.input.started', {
        sessionID: SID,
        assistantMessageID: MSG,
        id: 'call_sub',
        name: 'subagent'
      }),
      ev('session.tool.called', {
        sessionID: SID,
        assistantMessageID: MSG,
        id: 'call_sub',
        input: { agent: 'general', description: 'd', prompt: 'p' },
        executed: false
      }),
      ev('session.created', {
        sessionID: CHILD,
        parentID: SID,
        projectID: 'p',
        location: { directory: DIR },
        slug: 's',
        version: '2.6.5'
      }),
      ev('session.tool.progress', {
        sessionID: SID,
        assistantMessageID: MSG,
        id: 'call_sub',
        metadata: { sessionID: CHILD, status: 'running' }
      })
    )
    const out = map(
      step('msg_c1', CHILD),
      ...call('call_child_sh', { command: 'sleep 9', background: true }, CHILD, 'msg_c1'),
      settled('call_child_sh', BG('sh_c'), CHILD, 'msg_c1')
    )
    const shell = of(out, 'task-started').find((o) => o.data.taskType === 'local_bash')
    expect(shell?.data).toMatchObject({ toolUseId: 'call_child_sh', taskId: 'sh_c' })
    expect(of(map(exited('sh_c', 'killed')), 'task-notification')[0].notification).toMatchObject({
      toolUseId: 'call_child_sh',
      status: 'stopped'
    })
  })
})

describe('history and re-reads', () => {
  const storedShell = (shellID: string, created: number): Session_Message_Info =>
    ({
      id: MSG,
      type: 'assistant',
      agent: 'build',
      model: MODEL,
      content: [
        {
          type: 'tool',
          id: 'call_s',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'npm run dev', background: true },
            content: [{ type: 'text', text: 'Command moved to the background.' }],
            metadata: BG(shellID)
          },
          time: { created, ran: created, completed: created + 1 }
        }
      ],
      time: { created, completed: created + 5 },
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      finish: 'tool-calls'
    }) as unknown as Session_Message_Info
  const snapshot = (messages: Session_Message_Info[]) => ({
    sessions: { [SID]: { messages, permissions: [], forms: [], inbox: [] } },
    active: {}
  })

  it('a resumed chat (seed) lists no shell, and its re-read registers none', () => {
    const rows = [storedShell('sh_old', 5)]
    mapper.seed(rows)
    expect(mapper.hasLiveBackgroundShell()).toBe(false)
    expect(of(mapper.reconcile(snapshot(rows)), 'task-started')).toEqual([])
  })

  it('a shell backgrounded during a feed gap registers from the re-read, with no location', () => {
    const out = mapper.reconcile(snapshot([storedShell('sh_gap', 5)]))
    expect(of(out, 'task-started')[0].data).toMatchObject({ toolUseId: 'call_s', taskId: 'sh_gap' })
    expect(mapper.backgroundShell('call_s')?.directory).toBeUndefined()
  })

  it('a live-settled shell is not registered twice by a later re-read', () => {
    map(...backgrounded('call_s', 'sh_gap'))
    expect(of(mapper.reconcile(snapshot([storedShell('sh_gap', 5)])), 'task-started')).toEqual([])
  })
})

describe('shell-started carries the event location', () => {
  it('so the live output poll reads the shell where it runs', () => {
    const out = map(
      step(),
      ...call('call_s', { command: 'ls' }),
      ev(
        'session.tool.progress',
        {
          sessionID: SID,
          assistantMessageID: MSG,
          id: 'call_s',
          metadata: { shellID: 'sh_1' }
        },
        '/ws/moved'
      )
    )
    expect(of(out, 'shell-started')).toEqual([
      { kind: 'shell-started', toolUseId: 'call_s', shellID: 'sh_1', directory: '/ws/moved' }
    ])
  })
})

describe('status and summary', () => {
  it('a signal end without an exit code fails without a code', () => {
    expect(terminalStatus({ id: 's', status: 'exited' })).toBe('failed')
    expect(shellSummary('x', { id: 's', status: 'exited' })).toBe('Background command "x" failed')
  })
})
