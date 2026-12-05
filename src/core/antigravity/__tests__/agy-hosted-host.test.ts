// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, stat, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { startAgyHostedHost, writeAgyMcpShim } from '../agy-hosted-host'
import { AGY_MCP_SHIM_SOURCE } from '../agy-mcp-shim-source'
import { AgyHostedRecords } from '../agy-hosted-records'

let base: string
const cleanup: Array<() => Promise<unknown>> = []
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'agy-mcp-test-'))
})
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop()
  await rm(base, { recursive: true, force: true })
})
function shim(url: string, token?: string, nodeArgs: string[] = []) {
  const p = spawn(process.execPath, [...nodeArgs, writeAgyMcpShim(base)], {
    env: { NODE_OPTIONS: '', CLAUDEUI_AGY_MCP_URL: url, CLAUDEUI_AGY_MCP_TOKEN: token }
  })
  const lines = createInterface({ input: p.stdout })
  const iter = lines[Symbol.asyncIterator]()
  const exited = once(p, 'exit')
  cleanup.push(async () => {
    if (p.exitCode === null) p.kill()
    await exited
    lines.close()
  })
  return {
    send: (method: string, id?: number, params?: Record<string, unknown>) =>
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n'),
    next: async () => JSON.parse((await iter.next()).value!),
    end: async () => {
      p.stdin.end()
      return exited
    }
  }
}
const init = {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'test', version: '1' }
}

describe('agy MCP host and stdio shim (real Node, no agy)', () => {
  it('creates a private versioned shim and repairs changed contents atomically', async () => {
    const file = writeAgyMcpShim(base)
    expect(file).toBe(writeAgyMcpShim(base))
    await writeFile(file, 'bad')
    expect(writeAgyMcpShim(base)).toBe(file)
    expect(await readFile(file, 'utf8')).toBe(AGY_MCP_SHIM_SOURCE)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
  })
  it('stdio → loopback JSON, stateful handshake, 202 notification is silent, no /skills; bearer never authorizes a tool', async () => {
    const handBack = vi.fn(() => ({ text: 'ok' }))
    const host = await startAgyHostedHost(
      { profile: 'target', active: () => true, handBack },
      {
        rootConversationId: () => 'root',
        records: new AgyHostedRecords(),
        acp: { get: () => undefined, waitFor: async () => {} }
      },
      {
        baseDir: base,
        chooseRuntime: async () => ({
          kind: 'node',
          path: process.execPath,
          version: process.version
        })
      }
    )
    cleanup.push(() => host.close())
    expect(host.ready).toBe(false)
    expect(host.entry).toMatchObject({
      name: 'claudeui',
      command: process.execPath,
      args: [writeAgyMcpShim(base)]
    })
    const env = Object.fromEntries(host.entry.env.map((v) => [v.name, v.value]))
    expect(env).toMatchObject({ NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '1' })
    const url = env.CLAUDEUI_AGY_MCP_URL,
      token = env.CLAUDEUI_AGY_MCP_TOKEN
    expect(
      (
        await fetch(new URL('/skills?directory=/x', url), {
          headers: { Authorization: 'Bearer ' + token }
        })
      ).status
    ).toBe(404)
    const testInit = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: init })
    })
    expect(testInit.headers.get('content-type')).toContain('application/json')
    await testInit.json()
    expect(host.ready).toBe(false)
    const p = shim(url, token)
    p.send('initialize', 2, init)
    expect(await p.next()).toMatchObject({ id: 2, result: { serverInfo: { name: 'claudeui' } } })
    p.send('notifications/initialized')
    await vi.waitFor(() => expect(host.ready).toBe(true))
    p.send('tools/list', 3)
    expect(await p.next()).toMatchObject({ id: 3, result: { tools: [{ name: 'hand_back' }] } })
    p.send('tools/call', 4, {
      name: 'hand_back',
      arguments: { report: 'text' },
      _meta: { 'antigravity.google/conversation_id': 'root', progressToken: 'n:1' }
    })
    expect(await p.next()).toMatchObject({ id: 4, result: { isError: true } })
    expect(handBack).not.toHaveBeenCalled()
    // The successful shim initialize retired the earlier raw client's session, even though
    // it never sent DELETE. A second initialize on the same stdio stream must also succeed.
    expect(
      (
        await fetch(url, {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${token}`,
            'mcp-session-id': testInit.headers.get('mcp-session-id')!
          }
        })
      ).status
    ).toBe(404)
    p.send('initialize', 6, init)
    expect(await p.next()).toMatchObject({ id: 6, result: { serverInfo: { name: 'claudeui' } } })
    expect(host.ready).toBe(false)
    p.send('notifications/initialized')
    await vi.waitFor(() => expect(host.ready).toBe(true))
    // EOF terminates the current MCP transport without waiting for another initialize.
    expect(await p.end()).toEqual([0, null])
    expect(host.ready).toBe(false)
    const stale = shim(url, 'dead-old-token')
    stale.send('initialize', 8, init)
    expect(await stale.next()).toMatchObject({ id: 8, error: { code: -32000 } })
    await host.close()
    expect(host.ready).toBe(false)
    const unreachable = shim(url, token)
    unreachable.send('tools/list', 5)
    expect(await unreachable.next()).toMatchObject({ id: 5, error: { code: -32000 } })
    expect(await unreachable.end()).toEqual([0, null])
    expect(await stale.end()).toEqual([0, null])
  })
  it.each([
    ['http://127.0.0.1.evil:1/mcp', 'secret'],
    ['https://127.0.0.1:1/mcp', 'secret'],
    ['http://127.0.0.1:1/elsewhere', 'secret'],
    ['http://127.0.0.1:1/mcp', undefined]
  ])('validates the URL and token before making any request (%s)', async (url, token) => {
    // If validation regresses, return success instead of resolving an external hostname or
    // getting a misleading ECONNREFUSED from an attempted request.
    const stub = join(base, 'fetch.cjs')
    await writeFile(
      stub,
      `globalThis.fetch = async () => Response.json({jsonrpc:'2.0',id:23,result:{}})`
    )
    const p = shim(url!, token, ['--require', stub])
    p.send('initialize', 23, init)
    expect(await p.next()).toEqual({
      jsonrpc: '2.0',
      id: 23,
      error: { code: -32000, message: 'ClaudeUI hosted server unavailable' }
    })
    await p.end()
  })
  it('never follows a redirect carrying the request or bearer', async () => {
    const visits: string[] = []
    const server = createServer((req, res) => {
      visits.push(req.url!)
      if (req.url === '/mcp') res.writeHead(307, { location: '/elsewhere' }).end()
      else
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ id: 7, result: {} }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const p = shim(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, 'secret')
    p.send('initialize', 7, init)
    expect(await p.next()).toMatchObject({ id: 7, error: { code: -32000 } })
    expect(visits).toEqual(['/mcp'])
    await p.end()
  })
  it('handles server/discover locally and decodes SSE events incrementally, including progress', async () => {
    const methods: string[] = []
    const server = createServer((req, res) => {
      let data = ''
      req.on('data', (c) => (data += c))
      req.on('end', () => {
        const msg = JSON.parse(data)
        methods.push(msg.method)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          ': comment\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'
        )
        res.write('data: {"jsonrpc":"2.0",\n')
        res.write(`data: "id":${msg.id},"result":{}}\n\n`) /* stream stays open */
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const p = shim(
      `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`,
      'test-token'
    )
    p.send('server/discover', 0)
    expect(await p.next()).toMatchObject({ id: 0, error: { code: -32601 } })
    expect(methods).toEqual([])
    p.send('initialize', 1)
    expect(await p.next()).toMatchObject({ method: 'notifications/progress' })
    expect(await p.next()).toMatchObject({ id: 1, result: {} })
    expect(methods).toEqual(['initialize'])
    expect(await p.end()).toEqual([0, null])
  })
})
