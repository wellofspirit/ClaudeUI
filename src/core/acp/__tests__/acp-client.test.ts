/**
 * @vitest-environment node
 *
 * AcpClient over a scripted agent (in-memory streams, no process): the initialize payload, the
 * method names on the wire, prompt usage, session-update delivery and the permission/elicitation
 * handlers. Frame shapes follow live `agy acp` captures, with synthetic values.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { logger } = vi.hoisted(() => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    isEnabled: vi.fn(() => false)
  }
}))
vi.mock('../../services/logger', () => ({ logger }))

import { setHostAppVersion } from '../../host'
import { AcpClient } from '../AcpClient'
import type { AcpConnection } from '../AcpConnection'
import { isKnownSessionUpdate, type AcpSessionUpdate } from '../acp-protocol'
import { connect, tick, type FakeAgent } from './fake-agent'

let agent: FakeAgent
let conn: AcpConnection
let client: AcpClient

beforeEach(() => {
  for (const fn of Object.values(logger)) fn.mockClear()
  ;({ agent, conn } = connect())
  client = new AcpClient(conn)
})

afterEach(async () => {
  setHostAppVersion(null)
  agent.end()
  await conn.dispose(0)
})

/** Answer the next request the client sent with `result`, returning that request. */
async function answerNext(result: unknown): Promise<Record<string, any>> {
  const request = await agent.next()
  agent.send({ jsonrpc: '2.0', id: request.id, result })
  return request
}

const INITIALIZE_RESULT = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
    auth: { logout: {} }
  },
  agentInfo: { name: 'Test Agent', version: '0.0.1' },
  authMethods: [{ id: 'method-a', name: 'Sign in', description: 'A test method' }]
}

describe('AcpClient.initialize', () => {
  it('sends protocol 1, fs and terminal off, and clientInfo without a version when none is published', async () => {
    const pending = client.initialize()
    const request = await answerNext(INITIALIZE_RESULT)
    expect(request).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'ClaudeUI' }
      }
    })
    await expect(pending).resolves.toEqual(INITIALIZE_RESULT)
  })

  it("reports the host's version when it has one", async () => {
    setHostAppVersion('9.8.7')
    const pending = client.initialize()
    const request = await answerNext(INITIALIZE_RESULT)
    expect(request.params.clientInfo).toEqual({ name: 'ClaudeUI', version: '9.8.7' })
    await pending
  })

  it('rejects an agent that answers another protocol version', async () => {
    const pending = client.initialize()
    await answerNext({ ...INITIALIZE_RESULT, protocolVersion: 2 })
    await expect(pending).rejects.toThrow(/protocol version 2/)
  })
})

describe('AcpClient — agent methods', () => {
  it.each([
    ['authenticate', 'authenticate', { methodId: 'method-a' }],
    ['logout', 'logout', {}],
    ['newSession', 'session/new', { cwd: '/workspace/demo', mcpServers: [] }],
    [
      'loadSession',
      'session/load',
      { sessionId: 'sess-1', cwd: '/workspace/demo', mcpServers: [] }
    ],
    ['resumeSession', 'session/resume', { sessionId: 'sess-1', cwd: '/workspace/demo' }],
    ['listSessions', 'session/list', {}],
    ['closeSession', 'session/close', { sessionId: 'sess-1' }],
    ['setMode', 'session/set_mode', { sessionId: 'sess-1', modeId: 'plan' }],
    [
      'setConfigOption',
      'session/set_config_option',
      { sessionId: 'sess-1', configId: 'model', value: 'model-b' }
    ]
  ] as const)('%s sends %s', async (name, method, params) => {
    const call = (client[name] as (p: unknown) => Promise<unknown>).call(client, params)
    const request = await answerNext({ ok: name })
    expect(request).toMatchObject({ method, params })
    await expect(call).resolves.toEqual({ ok: name })
  })

  it('logout and listSessions default their params to {}', async () => {
    const out = client.logout()
    expect((await answerNext({})).params).toEqual({})
    await out
    const list = client.listSessions()
    expect((await answerNext({ sessions: [] })).params).toEqual({})
    await list
  })

  it('prompt resolves with the stop reason and the per-turn usage', async () => {
    const usage = {
      inputTokens: 1200,
      outputTokens: 35,
      cachedReadTokens: 800,
      cachedWriteTokens: 0,
      thoughtTokens: 12,
      totalTokens: 2047
    }
    const pending = client.prompt({
      sessionId: 'sess-1',
      prompt: [{ type: 'text', text: 'Say hello.' }]
    })
    const request = await answerNext({ stopReason: 'end_turn', usage })
    expect(request).toMatchObject({
      method: 'session/prompt',
      params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'Say hello.' }] }
    })
    await expect(pending).resolves.toEqual({ stopReason: 'end_turn', usage })
  })

  it('cancel sends session/cancel as a notification', async () => {
    await client.cancel({ sessionId: 'sess-1' })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 'sess-1' }
    })
  })
})

describe('AcpClient.onSessionUpdate', () => {
  it('delivers updates in order, an unknown kind included, and drops a malformed one loudly', async () => {
    const seen: Array<[string, AcpSessionUpdate]> = []
    client.onSessionUpdate((sessionId, update) => seen.push([sessionId, update]))

    const updates: AcpSessionUpdate[] = [
      {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Thinking.' }
      },
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_1',
        name: 'run_command',
        args: { CommandLine: 'echo hi' },
        rawInput: { CommandLine: 'echo hi' },
        kind: 'execute',
        title: 'echo hi',
        status: 'in_progress'
      },
      { sessionUpdate: 'some_future_kind', detail: { anything: true } },
      { sessionUpdate: 'usage_update', used: 5120, size: 1048576 },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }
    ]
    for (const update of updates) {
      agent.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'sess-1', update }
      })
    }
    agent.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1' } })
    agent.send({ jsonrpc: '2.0', method: 'other/notification', params: {} })
    await tick()

    expect(seen).toEqual(updates.map((u) => ['sess-1', u]))
    expect(seen.map(([, u]) => isKnownSessionUpdate(u))).toEqual([true, true, false, true, true])
    expect(logger.warn).toHaveBeenCalledWith('AcpClient', expect.stringContaining('Malformed'))
  })

  it('stops delivering after unsubscribe', async () => {
    const seen: string[] = []
    const off = client.onSessionUpdate((_s, u) => seen.push(u.sessionUpdate))
    const frame = (kind: string) => ({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-1', update: { sessionUpdate: kind, title: 't' } }
    })
    agent.send(frame('session_info_update'))
    await tick()
    off()
    agent.send(frame('session_info_update'))
    await tick()
    expect(seen).toEqual(['session_info_update'])
  })
})

describe('AcpClient — agent → client requests', () => {
  it('answers a permission request with the outcome the handler chose', async () => {
    const handler = vi.fn(async () => ({ outcome: 'selected' as const, optionId: 'allow' }))
    client.onPermissionRequest(handler)
    const params = {
      sessionId: 'sess-1',
      toolCall: {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_2',
        name: 'write_file',
        kind: 'edit',
        title: 'Write notes.txt',
        status: 'pending',
        rawInput: { path: '/workspace/demo/notes.txt' },
        content: [{ type: 'diff', path: '/workspace/demo/notes.txt', newText: 'hello\n' }]
      },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
      ]
    }
    agent.send({ jsonrpc: '2.0', id: '1', method: 'session/request_permission', params })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } }
    })
    expect(handler).toHaveBeenCalledWith(params, expect.objectContaining({ id: '1' }))
  })

  it('answers an elicitation with the response the handler returned', async () => {
    client.onElicitation(async () => ({ action: 'accept', content: { choice: 'b' } }))
    agent.send({
      jsonrpc: '2.0',
      id: 'e1',
      method: 'elicitation/create',
      params: {
        mode: 'form',
        sessionId: 'sess-1',
        message: 'Pick one',
        requestedSchema: {
          type: 'object',
          properties: { choice: { type: 'string', enum: ['a', 'b'] } },
          required: ['choice']
        }
      }
    })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: 'e1',
      result: { action: 'accept', content: { choice: 'b' } }
    })
  })

  it('leaves permission requests unanswered by a handler to the connection (-32601)', async () => {
    const off = client.onPermissionRequest(async () => ({ outcome: 'cancelled' }))
    off()
    agent.send({ jsonrpc: '2.0', id: '9', method: 'session/request_permission', params: {} })
    expect(await agent.next()).toMatchObject({ id: '9', error: { code: -32601 } })
  })
})
