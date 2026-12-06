/**
 * @vitest-environment node
 *
 * AcpConnection against a scripted agent over in-memory streams (no process is spawned): framing,
 * correlation, agent → client requests, cancellation both ways, close and dispose.
 */
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { killProcessTree, logger, tree } = vi.hoisted(() => ({
  killProcessTree: vi.fn(),
  /** The process-tree reads and kills (`kill-tree.ts`): no real process is read or signalled. */
  tree: {
    readProcessTable: vi.fn(),
    treeFromTable: vi.fn(),
    killVerified: vi.fn(),
    stopProcess: vi.fn(),
    mergeSnapshots: vi.fn((_a: unknown, b: unknown) => b)
  },
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    isEnabled: vi.fn(() => true)
  }
}))
vi.mock('../../services/logger', () => ({ logger }))
vi.mock('../../services/process-tree', () => ({ killProcessTree }))
vi.mock('../kill-tree', () => tree)

import {
  AcpAbortError,
  AcpConnectionClosedError,
  AcpRpcError,
  AcpTimeoutError,
  acpSpawnSpec,
  type AcpConnection,
  type AcpResponseFrame
} from '../AcpConnection'
import { ACP_ERROR_CODES } from '../acp-protocol'
import { FakeAgent, FakeChild, connect, tick } from './fake-agent'

const open: Array<{ agent: FakeAgent; conn: AcpConnection }> = []

function setup(child?: FakeChild, writable?: Writable): { agent: FakeAgent; conn: AcpConnection } {
  // This fake models POSIX stop/read/kill/reap, regardless of the test host.
  const pair = connect(child, writable, 'linux')
  open.push(pair)
  return pair
}

/** Collect every notification the connection delivers. */
function notifications(conn: AcpConnection): Array<[string, unknown]> {
  const seen: Array<[string, unknown]> = []
  conn.onNotification((method, params) => seen.push([method, params]))
  return seen
}

beforeEach(() => {
  killProcessTree.mockReset()
  tree.readProcessTable.mockReset()
  tree.readProcessTable.mockResolvedValue([])
  tree.treeFromTable.mockReset()
  tree.treeFromTable.mockImplementation((pid: number, leadsGroup: boolean) => ({
    pid,
    leadsGroup,
    members: []
  }))
  tree.killVerified.mockReset()
  tree.stopProcess.mockReset()
  for (const fn of Object.values(logger)) fn.mockClear()
})

afterEach(async () => {
  for (const { agent, conn } of open.splice(0)) {
    agent.end()
    await conn.dispose(0)
  }
})

describe('AcpConnection — framing', () => {
  it('reassembles a frame split across chunks', async () => {
    const { agent, conn } = setup()
    const seen = notifications(conn)
    const line = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { n: 1 } })
    agent.raw(line.slice(0, 7))
    agent.raw(line.slice(7, 30))
    agent.raw(line.slice(30) + '\n')
    await tick()
    expect(seen).toEqual([['session/update', { n: 1 }]])
  })

  it('delivers several frames from one chunk, in order', async () => {
    const { agent, conn } = setup()
    const seen = notifications(conn)
    agent.raw(
      [1, 2, 3]
        .map((n) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { n } }))
        .join('\n') + '\n'
    )
    await tick()
    expect(seen.map(([, p]) => p)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }])
  })

  it('strips a trailing \\r (CRLF framing)', async () => {
    const { agent, conn } = setup()
    const seen = notifications(conn)
    agent.raw(JSON.stringify({ jsonrpc: '2.0', method: 'm', params: { ok: true } }) + '\r\n')
    await tick()
    expect(seen).toEqual([['m', { ok: true }]])
  })

  it('does not split on U+2028/U+2029 inside a JSON string (readline would)', async () => {
    const { agent, conn } = setup()
    const seen = notifications(conn)
    const text = 'before middle after'
    // JSON.stringify leaves both separators raw, exactly as an agent may send them.
    agent.raw(JSON.stringify({ jsonrpc: '2.0', method: 'm', params: { text } }) + '\n')
    await tick()
    expect(seen).toEqual([['m', { text }]])
  })

  it('skips a non-JSON line and keeps going', async () => {
    const { agent, conn } = setup()
    const seen = notifications(conn)
    agent.raw('agent log noise, not json\n')
    agent.raw('[1,2]\n')
    agent.send({ jsonrpc: '2.0', method: 'm', params: { after: true } })
    await tick()
    expect(seen).toEqual([['m', { after: true }]])
    expect(logger.warn).toHaveBeenCalledWith('AcpConnection', expect.stringContaining('Non-JSON'))
    expect(logger.warn).toHaveBeenCalledWith('AcpConnection', expect.stringContaining('Non-object'))
  })

  it('reassembles a multi-megabyte frame delivered in small chunks', async () => {
    const { agent, conn } = setup()
    const seen = notifications(conn)
    const big = 'x'.repeat(3 * 1024 * 1024)
    const line = JSON.stringify({ jsonrpc: '2.0', method: 'm', params: { big } }) + '\n'
    for (let i = 0; i < line.length; i += 64 * 1024) agent.raw(line.slice(i, i + 64 * 1024))
    await tick()
    expect(seen).toHaveLength(1)
    expect((seen[0][1] as { big: string }).big.length).toBe(big.length)
  })

  it('delivers a last frame that lacks its newline at EOF', async () => {
    const { agent, conn } = setup()
    const seen = notifications(conn)
    agent.raw(JSON.stringify({ jsonrpc: '2.0', method: 'last', params: {} }))
    agent.end()
    await conn.closed
    expect(seen).toEqual([['last', {}]])
  })
})

describe('AcpConnection — requests and correlation', () => {
  it('numbers requests from 1 and resolves each by its id, in any order', async () => {
    const { agent, conn } = setup()
    const first = conn.request('session/new', { cwd: '/w', mcpServers: [] })
    const second = conn.request('session/list', {})
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/new',
      params: { cwd: '/w', mcpServers: [] }
    })
    expect(await agent.next()).toMatchObject({ id: 2, method: 'session/list' })
    agent.send({ jsonrpc: '2.0', id: 2, result: { sessions: [] } })
    agent.send({ jsonrpc: '2.0', id: 1, result: { sessionId: 's-1' } })
    await expect(first).resolves.toEqual({ sessionId: 's-1' })
    await expect(second).resolves.toEqual({ sessions: [] })
  })

  it('omits params when none are given', async () => {
    const { agent, conn } = setup()
    // Left pending: afterEach's dispose rejects it.
    conn.request('ping').catch(() => {})
    expect(await agent.next()).toEqual({ jsonrpc: '2.0', id: 1, method: 'ping' })
  })

  it('correlates a response that echoes the numeric id as a string', async () => {
    const { agent, conn } = setup()
    const pending = conn.request('session/close', { sessionId: 's' })
    await agent.next()
    agent.send({ jsonrpc: '2.0', id: '1', result: {} })
    await expect(pending).resolves.toEqual({})
  })

  it('rejects with AcpRpcError carrying code, message and data', async () => {
    const { agent, conn } = setup()
    const pending = conn.request('session/new', { cwd: '/w', mcpServers: [] })
    await agent.next()
    agent.send({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32603, message: 'must not be absolute', data: { field: 'x' } }
    })
    const err = await pending.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AcpRpcError)
    expect(err).toMatchObject({
      code: -32603,
      message: 'must not be absolute',
      data: { field: 'x' }
    })
  })

  it('drops a response with an unknown id without disturbing pending requests', async () => {
    const { agent, conn } = setup()
    const pending = conn.request('m')
    await agent.next()
    agent.send({ jsonrpc: '2.0', id: 99, result: { stray: true } })
    agent.send({ jsonrpc: '2.0', id: 'abc', result: { stray: true } })
    agent.send({ jsonrpc: '2.0', id: 1, result: { mine: true } })
    await expect(pending).resolves.toEqual({ mine: true })
    expect(logger.warn).toHaveBeenCalledWith('AcpConnection', expect.stringContaining('99'))
    expect(logger.warn).toHaveBeenCalledWith('AcpConnection', expect.stringContaining('"abc"'))
  })

  it('sends a notification without an id', async () => {
    const { agent, conn } = setup()
    await conn.notify('session/cancel', { sessionId: 's' })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 's' }
    })
  })
})

describe('AcpConnection — agent → client requests', () => {
  it('answers from the handler and echoes the string id verbatim', async () => {
    const { agent, conn } = setup()
    const handler = vi.fn(async () => ({ outcome: { outcome: 'selected', optionId: 'allow' } }))
    conn.setRequestHandler('session/request_permission', handler)
    agent.send({
      jsonrpc: '2.0',
      id: '1',
      method: 'session/request_permission',
      params: { sessionId: 's' }
    })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: '1',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } }
    })
    expect(handler).toHaveBeenCalledWith(
      { sessionId: 's' },
      expect.objectContaining({ id: '1', signal: expect.any(AbortSignal) })
    )
  })

  it('answers {} when the handler returns nothing', async () => {
    const { agent, conn } = setup()
    conn.setRequestHandler('x/y', () => undefined)
    agent.send({ jsonrpc: '2.0', id: 7, method: 'x/y' })
    expect(await agent.next()).toEqual({ jsonrpc: '2.0', id: 7, result: {} })
  })

  it("answers with the handler's AcpRpcError", async () => {
    const { agent, conn } = setup()
    conn.setRequestHandler('x/y', async () => {
      throw new AcpRpcError(ACP_ERROR_CODES.invalidParams, 'bad params', { why: 'test' })
    })
    agent.send({ jsonrpc: '2.0', id: '2', method: 'x/y' })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: '2',
      error: { code: -32602, message: 'bad params', data: { why: 'test' } }
    })
  })

  it('answers -32603 with the message when the handler throws anything else', async () => {
    const { agent, conn } = setup()
    conn.setRequestHandler('x/sync', () => {
      throw new Error('sync boom')
    })
    conn.setRequestHandler('x/async', async () => {
      throw new Error('async boom')
    })
    agent.send({ jsonrpc: '2.0', id: 1, method: 'x/sync' })
    agent.send({ jsonrpc: '2.0', id: 2, method: 'x/async' })
    const answers = [await agent.next(), await agent.next()].sort((a, b) => a.id - b.id)
    expect(answers).toEqual([
      { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'sync boom' } },
      { jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'async boom' } }
    ])
  })

  it('answers -32601 when no handler is registered (or it was removed)', async () => {
    const { agent, conn } = setup()
    const remove = conn.setRequestHandler('fs/read_text_file', () => ({ content: '' }))
    remove()
    agent.send({ jsonrpc: '2.0', id: '3', method: 'fs/read_text_file', params: { path: '/p' } })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: '3',
      error: { code: -32601, message: 'Method not found: fs/read_text_file' }
    })
  })

  it("an incoming $/cancel_request aborts that request's signal; the handler decides the answer", async () => {
    const { agent, conn } = setup()
    let signal: AbortSignal | undefined
    conn.setRequestHandler('session/request_permission', (_params, ctx) => {
      signal = ctx.signal
      return new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve({ outcome: { outcome: 'cancelled' } }))
      })
    })
    agent.send({ jsonrpc: '2.0', id: '5', method: 'session/request_permission', params: {} })
    await tick()
    expect(signal?.aborted).toBe(false)
    agent.send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: '5' } })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      id: '5',
      result: { outcome: { outcome: 'cancelled' } }
    })
    expect(signal?.aborted).toBe(true)
  })

  it('delivers notifications to every listener in order; $/cancel_request is not one', async () => {
    const { agent, conn } = setup()
    const a = notifications(conn)
    const b: string[] = []
    const off = conn.onNotification((method) => b.push(method))
    agent.send({ jsonrpc: '2.0', method: 'one' })
    agent.send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 'none' } })
    agent.send({ jsonrpc: '2.0', method: 'two' })
    await tick()
    off()
    agent.send({ jsonrpc: '2.0', method: 'three' })
    await tick()
    expect(a.map(([m]) => m)).toEqual(['one', 'two', 'three'])
    expect(b).toEqual(['one', 'two'])
  })
})

describe('AcpConnection — cancelling our own requests', () => {
  it('an aborted signal sends $/cancel_request and rejects; the late answer is dropped', async () => {
    const { agent, conn } = setup()
    const controller = new AbortController()
    const pending = conn.request('session/new', {}, { signal: controller.signal })
    await agent.next()
    controller.abort()
    const err = await pending.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AcpAbortError)
    expect(err).toMatchObject({ name: 'AbortError', method: 'session/new', id: 1 })
    expect(await agent.next()).toEqual({
      jsonrpc: '2.0',
      method: '$/cancel_request',
      params: { requestId: 1 }
    })
    agent.send({ jsonrpc: '2.0', id: 1, error: { code: -32800, message: 'cancelled' } })
    await tick()
    expect(logger.warn).toHaveBeenCalledWith('AcpConnection', expect.stringContaining('unknown id'))
  })

  it('an already-aborted signal rejects without sending anything', async () => {
    const { agent, conn } = setup()
    const err = await conn
      .request('session/new', {}, { signal: AbortSignal.abort() })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AcpAbortError)
    await tick()
    expect(agent.received).toEqual([])
  })

  it('a timeout rejects with AcpTimeoutError and sends $/cancel_request', async () => {
    const { agent, conn } = setup()
    const pending = conn.request('session/list', {}, { timeoutMs: 20 })
    await agent.next()
    const err = await pending.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AcpTimeoutError)
    expect(err).toMatchObject({ method: 'session/list', id: 1, timeoutMs: 20 })
    expect(await agent.next()).toMatchObject({
      method: '$/cancel_request',
      params: { requestId: 1 }
    })
  })

  it.each([
    ['none given', undefined],
    ['Infinity', Infinity],
    ['NaN', NaN],
    ['above 2^31-1 ms (Node would clamp it to 1 ms)', 2 ** 31]
  ])('has no timeout when timeoutMs is %s', async (_label, timeoutMs) => {
    vi.useFakeTimers()
    try {
      const { agent, conn } = setup()
      let settled = false
      const pending = conn
        .request('session/prompt', { sessionId: 's', prompt: [] }, { timeoutMs })
        .finally(() => {
          settled = true
        })
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
      expect(settled).toBe(false)
      agent.send({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })
      await vi.advanceTimersByTimeAsync(0)
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AcpConnection — close', () => {
  it('rejects pending requests with exit code, signal and the stderr tail; onClose fires once', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    const onClose = vi.fn()
    conn.onClose(onClose)
    const pending = conn.request('session/prompt', { sessionId: 's', prompt: [] })
    await agent.next()

    child.exit(3)
    // What the agent said as it died arrives after 'exit': the close waits for it.
    agent.stderr.write('\u001b[31mfatal:\u001b[0m backend unavailable\n')
    agent.end()

    const err = await pending.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AcpConnectionClosedError)
    expect(err).toMatchObject({ exitCode: 3, signal: null, disposed: false })
    expect((err as AcpConnectionClosedError).stderrTail).toContain('backend unavailable')
    expect((err as Error).message).toContain('fatal: backend unavailable')
    const info = await conn.closed
    expect(info).toEqual({
      exitCode: 3,
      signal: null,
      stderrTail: '\u001b[31mfatal:\u001b[0m backend unavailable\n',
      disposed: false
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(info)
    expect(killProcessTree).not.toHaveBeenCalled()
  })

  it("still resolves a request whose response follows the process's exit event", async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    const pending = conn.request('session/close', { sessionId: 's' })
    await agent.next()
    child.exit(0)
    agent.send({ jsonrpc: '2.0', id: 1, result: {} })
    agent.end()
    await expect(pending).resolves.toEqual({})
  })

  it('closes on stdout EOF alone (no process), rejecting pending requests', async () => {
    const { agent, conn } = setup()
    const pending = conn.request('m')
    await agent.next()
    agent.end()
    await expect(pending).rejects.toBeInstanceOf(AcpConnectionClosedError)
    expect((await conn.closed).exitCode).toBeNull()
  })

  it('kills a process that closed its stdout but kept running (SIGKILL, its tree read first)', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    agent.end()
    await conn.closed
    // Stopped, read, then killed against that reading.
    await vi.waitFor(() =>
      expect(tree.killVerified).toHaveBeenCalledWith(
        expect.objectContaining({ pid: child.pid }),
        true,
        []
      )
    )
    expect(tree.stopProcess).toHaveBeenCalledWith(child.pid)
    expect(tree.treeFromTable).toHaveBeenCalledWith(child.pid, false, [])
    expect(killProcessTree).not.toHaveBeenCalled()
  })

  it('rejects writes after close', async () => {
    const { agent, conn } = setup()
    agent.end()
    await conn.closed
    expect(conn.isClosed).toBe(true)
    await expect(conn.request('m')).rejects.toBeInstanceOf(AcpConnectionClosedError)
    await expect(conn.notify('n')).rejects.toBeInstanceOf(AcpConnectionClosedError)
  })

  it('aborts an in-flight agent request and sends no answer once closed', async () => {
    const { agent, conn } = setup()
    const answered = vi.fn()
    conn.setRequestHandler('session/request_permission', (_p, ctx) => {
      // Settles on abort, so an answer would be written if the close let it through.
      return new Promise((resolve) => {
        ctx.signal.addEventListener('abort', () => {
          answered()
          resolve({ outcome: { outcome: 'cancelled' } })
        })
      })
    })
    agent.send({ jsonrpc: '2.0', id: '1', method: 'session/request_permission', params: {} })
    await tick()
    agent.end()
    await conn.closed
    await tick()
    expect(answered).toHaveBeenCalledTimes(1)
    expect(agent.received).toEqual([])
  })

  it('a stdin write failure (EPIPE) rejects with the close error, exit code and stderr included', async () => {
    const child = new FakeChild()
    const brokenStdin = new Writable({
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
      }
    })
    const { agent, conn } = setup(child, brokenStdin)
    agent.stderr.write('panic: backend connection lost\n')
    const pending = conn.request('session/prompt', { sessionId: 's', prompt: [] })
    const notified = conn.notify('session/cancel', { sessionId: 's' })
    await tick()
    expect(conn.isClosed).toBe(true)

    // The process's 'exit' is delivered only after the EPIPE.
    child.exit(1)
    agent.end()

    const err = await pending.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AcpConnectionClosedError)
    expect(err).toMatchObject({ exitCode: 1, disposed: false })
    expect((err as Error).message).toContain('panic: backend connection lost')
    const notifyErr = await notified.catch((e: unknown) => e)
    expect(notifyErr).toBeInstanceOf(AcpConnectionClosedError)
    expect(notifyErr).toMatchObject({ exitCode: 1 })
  })

  it('calls an onClose registered after the close', async () => {
    const { agent, conn } = setup()
    agent.end()
    const info = await conn.closed
    const late = await new Promise((resolve) => conn.onClose(resolve))
    expect(late).toBe(info)
  })
})

describe('AcpConnection — dispose', () => {
  it('on Windows kills the tree after EOF and grace, with no POSIX reads or reap', async () => {
    const child = new FakeChild()
    const { agent, conn } = connect(child, undefined, 'win32')
    killProcessTree.mockImplementation(() => {
      expect(agent.stdinEnded).toBe(true)
      child.exit(1)
      agent.end()
    })
    await conn.dispose(0)
    expect(await conn.exited).toEqual({ exitCode: 1, signal: null })
    expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(child)
    expect(tree.readProcessTable).not.toHaveBeenCalled()
    expect(tree.killVerified).not.toHaveBeenCalled()
  })

  it('ends stdin, rejects pending at once, and is idempotent', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    const pending = conn.request('session/prompt', { sessionId: 's', prompt: [] })
    await agent.next()

    const first = conn.dispose(1_000)
    const second = conn.dispose(1_000)
    expect(second).toBe(first)
    const err = await pending.catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'AcpConnectionClosedError', disposed: true })
    await tick()
    expect(agent.stdinEnded).toBe(true)

    // agy exits on stdin EOF: no kill needed.
    child.exit(0)
    agent.end()
    expect(await first).toMatchObject({ exitCode: 0, disposed: true })
    expect(killProcessTree).not.toHaveBeenCalled()
  })

  it('settles once the agent exits on EOF although a descendant keeps stdout/stderr open', async () => {
    const child = new FakeChild()
    const { conn } = setup(child)
    const onClose = vi.fn()
    conn.onClose(onClose)
    // A long grace: only the post-exit flush grace can settle this in time.
    const done = conn.dispose(60_000)
    child.exit(0)
    const info = await done
    expect(info).toMatchObject({ exitCode: 0, signal: null, disposed: true })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledWith(info)
    expect(killProcessTree).not.toHaveBeenCalled()
  })

  it('SIGKILLs an agent still running after the grace, with its tree, then reaps what is left (m-9)', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    tree.killVerified.mockImplementation((_snapshot: unknown, agentAlive: boolean) => {
      if (!agentAlive) return
      child.exit(null, 'SIGKILL')
      agent.end()
    })
    const info = await conn.dispose(10)
    await conn.exited
    expect(tree.killVerified.mock.calls.map(([snap, alive]) => [snap.pid, alive])).toEqual([
      [child.pid, true],
      [child.pid, false]
    ])
    expect(tree.stopProcess).toHaveBeenCalledWith(child.pid)
    expect(killProcessTree).not.toHaveBeenCalled()
    expect(info).toMatchObject({ exitCode: null, signal: 'SIGKILL', disposed: true })
  })

  it('delivers nothing after dispose', async () => {
    const { agent, conn } = setup()
    const seen = notifications(conn)
    const handler = vi.fn()
    conn.setRequestHandler('x', handler)
    void conn.dispose(0)
    agent.send({ jsonrpc: '2.0', method: 'late' })
    agent.send({ jsonrpc: '2.0', id: 1, method: 'x' })
    await tick()
    expect(seen).toEqual([])
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('AcpConnection — the real exit (M1) and the response frame', () => {
  it('settles `exited` on the child’s exit, never on a close the agent survived', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    let exited = false
    void conn.exited.then(() => (exited = true))
    // The kill after the grace is "ignored": `closed` still settles (S1's contract).
    const info = await conn.dispose(0)
    expect(info.disposed).toBe(true)
    await tick()
    expect(exited).toBe(false)
    child.exit(null, 'SIGKILL')
    agent.end()
    await expect(conn.exited).resolves.toEqual({ exitCode: null, signal: 'SIGKILL' })
  })

  it('settles `exited` at once when there is no process, and on a failed spawn', async () => {
    const { conn } = setup()
    await expect(conn.exited).resolves.toEqual({ exitCode: null, signal: null })
    const child = new FakeChild()
    child.pid = undefined
    const failed = setup(child)
    child.emit('error', new Error('spawn ENOENT'))
    await expect(failed.conn.exited).resolves.toEqual({ exitCode: null, signal: null })
  })

  it('tells onResponseFrame before the next frame of the same chunk is delivered', async () => {
    const { agent, conn } = setup()
    const order: string[] = []
    conn.onNotification((method) => order.push(`notification ${method}`))
    const frames: AcpResponseFrame[] = []
    const ok = conn.request(
      'session/load',
      {},
      {
        onResponseFrame: (frame) => {
          frames.push(frame)
          order.push('response frame')
        }
      }
    )
    const failing = conn.request(
      'session/load',
      {},
      {
        onResponseFrame: (frame) => {
          frames.push(frame)
          order.push('error frame')
        }
      }
    )
    void ok.then(() => order.push('promise settled'))
    failing.catch(() => {})
    await agent.next()
    await agent.next()
    agent.raw(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { a: 1 } }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', method: 'after' }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32002, message: 'gone' } }) +
        '\n'
    )
    await expect(ok).resolves.toEqual({ a: 1 })
    await expect(failing).rejects.toBeInstanceOf(AcpRpcError)
    expect(order.slice(0, 3)).toEqual(['response frame', 'notification after', 'error frame'])
    expect(order).toContain('promise settled')
    expect(frames[0]).toEqual({ result: { a: 1 } })
    expect((frames[1] as { error: AcpRpcError }).error.code).toBe(-32002)
  })

  it('does not call onResponseFrame on a timeout', async () => {
    const { conn } = setup()
    const onResponseFrame = vi.fn()
    await expect(
      conn.request('slow', {}, { timeoutMs: 5, onResponseFrame })
    ).rejects.toBeInstanceOf(AcpTimeoutError)
    expect(onResponseFrame).not.toHaveBeenCalled()
  })
})

describe('acpSpawnSpec', () => {
  it('lays the site env over the base, the launch env over both, and removes undefined keys', () => {
    const spec = acpSpawnSpec(
      { command: '/agy', args: ['--x'], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
      { args: ['acp'], env: { SITE: 's', DROP_ME: undefined } },
      { PATH: '/bin', DROP_ME: 'inherited', KEEP: 'k' }
    )
    expect(spec).toEqual({
      command: '/agy',
      args: ['--x', 'acp'],
      env: { PATH: '/bin', KEEP: 'k', SITE: 's', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
    })
    expect('DROP_ME' in spec.env).toBe(false)
  })

  it('composes a bare executable path as a native launch', () => {
    expect(acpSpawnSpec('/agy', { args: ['acp'] }, { HOME: '/h' })).toEqual({
      command: '/agy',
      args: ['acp'],
      env: { HOME: '/h' }
    })
  })
})

describe('AcpConnection — the end sequence (S6.0: M-1, m-7, m-9; re-check N-1, N-3)', () => {
  it('reads the tree (asynchronously) before stdin EOF; a clean exit is not killed, what it left is reaped', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    const order: string[] = []
    const table = [{ pid: 5, ppid: child.pid!, pgid: 5, start: 'Wed Dec 3 22:48:07 2026' }]
    tree.readProcessTable.mockImplementation(async () => {
      order.push('read tree')
      return table
    })
    tree.treeFromTable.mockImplementation((pid: number, leadsGroup: boolean) => ({
      pid,
      leadsGroup,
      members: [{ pid: 5, pgid: 5, start: 'Wed Dec 3 22:48:07 2026' }]
    }))
    const end = agent.stdin.end.bind(agent.stdin)
    vi.spyOn(agent.stdin, 'end').mockImplementation(((...args: unknown[]) => {
      order.push('EOF')
      return (end as (...a: unknown[]) => unknown)(...args)
    }) as typeof agent.stdin.end)
    const done = conn.dispose(60_000)
    // Nothing synchronous: the read is under way, EOF waits for it.
    expect(order).toEqual(['read tree'])
    await vi.waitFor(() => expect(order).toEqual(['read tree', 'EOF']))
    child.exit(0)
    agent.end()
    await done
    await conn.exited
    // Once, after the exit, against a fresh reading, with the agent no longer alive.
    expect(tree.killVerified).toHaveBeenCalledTimes(1)
    expect(tree.killVerified).toHaveBeenCalledWith(
      {
        pid: child.pid,
        leadsGroup: false,
        members: [{ pid: 5, pgid: 5, start: 'Wed Dec 3 22:48:07 2026' }]
      },
      false,
      table
    )
    expect(tree.stopProcess).not.toHaveBeenCalled()
  })

  it('`exited` settles only once the reap is done (a quiesce then finds nothing of it running)', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    void conn.dispose(60_000)
    await vi.waitFor(() => expect(agent.stdinEnded).toBe(true))
    let release: (rows: never[]) => void = () => {}
    tree.readProcessTable.mockImplementationOnce(
      () => new Promise<never[]>((resolve) => (release = resolve))
    )
    let exited = false
    void conn.exited.then(() => (exited = true))
    child.exit(0)
    agent.end()
    await tick()
    expect(exited).toBe(false)
    release([])
    await vi.waitFor(() => expect(exited).toBe(true))
    expect(tree.killVerified).toHaveBeenCalledWith(
      expect.objectContaining({ pid: child.pid }),
      false,
      []
    )
  })

  it('killTree: stopped, read, SIGKILLed against that reading, then reaped after the exit', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    const closed = conn.killTree()
    expect(tree.stopProcess).toHaveBeenCalledWith(child.pid)
    await vi.waitFor(() =>
      expect(tree.killVerified).toHaveBeenCalledWith(
        expect.objectContaining({ pid: child.pid }),
        true,
        []
      )
    )
    child.exit(null, 'SIGKILL')
    agent.end()
    await closed
    await conn.exited
    expect(tree.killVerified).toHaveBeenLastCalledWith(
      expect.objectContaining({ pid: child.pid }),
      false,
      []
    )
  })

  it('reads and kills nothing for an agent that exited on its own before it was ended', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    child.exit(1)
    agent.end()
    await conn.closed
    await conn.dispose()
    await conn.killTree()
    expect(tree.readProcessTable).not.toHaveBeenCalled()
    expect(tree.killVerified).not.toHaveBeenCalled()
    expect(tree.stopProcess).not.toHaveBeenCalled()
  })
})

describe('AcpConnection — re-check 2 (R2-2, R2-3)', () => {
  it('R2-2: a kill that fails after the SIGSTOP still SIGKILLs the agent (finally)', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    tree.killVerified.mockImplementationOnce(() => {
      throw new Error('boom')
    })
    void conn.killTree()
    expect(tree.stopProcess).toHaveBeenCalledWith(child.pid)
    await vi.waitFor(() => expect(tree.killVerified).toHaveBeenCalledTimes(2))
    expect(tree.killVerified).toHaveBeenLastCalledWith(
      { pid: child.pid, leadsGroup: false, members: [] },
      true,
      []
    )
    child.exit(null, 'SIGKILL')
    agent.end()
  })

  it('R2-3: an agent that exits while its tree is read is reaped with that reading', async () => {
    const child = new FakeChild()
    const { agent, conn } = setup(child)
    let release: (rows: never[]) => void = () => {}
    tree.readProcessTable.mockImplementationOnce(
      () => new Promise<never[]>((resolve) => (release = resolve))
    )
    void conn.dispose(60_000)
    // It exits on its own before the read answers: the exit's reap has no reading yet.
    child.exit(1)
    agent.end()
    await tick()
    expect(tree.killVerified).not.toHaveBeenCalled()
    release([])
    await vi.waitFor(() =>
      expect(tree.killVerified).toHaveBeenCalledWith(
        expect.objectContaining({ pid: child.pid }),
        false,
        []
      )
    )
  })
})
