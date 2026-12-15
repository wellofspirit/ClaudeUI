/**
 * @vitest-environment node
 *
 * `query()` always hands the non-sdk MCP servers to cli.js as a private file, so the secrets a
 * server config carries (`env`, `headers`) never ride argv (no option, no inline fallback). The file exists while the
 * process does and is gone once it closes or fails to start; a cancelled caller writes none.
 * Captured through the `spawnClaudeCodeProcess` hook, so nothing is executed.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'

vi.mock('../locate', () => ({
  locateClaudeLaunch: () => ({ command: '/resolved/bun-claude', args: [] }),
  locateBunClaude: () => '/resolved/bun-claude'
}))

import { query } from '../query'
import { createSdkMcpServer } from '../index'
import type { McpServerConfig, QueryHandle, QueryOptions, SpawnClaudeCodeProcess } from '../types'

type FakeChild = ChildProcess & EventEmitter & { written: string[]; stdout: Readable }

function fakeChild(): FakeChild {
  const written: string[] = []
  return Object.assign(new EventEmitter(), {
    written,
    stdin: new Writable({
      write: (c, _e, cb): void => {
        written.push(String(c))
        cb()
      }
    }),
    stdout: new Readable({ read() {} }),
    stderr: new Readable({ read() {} }),
    kill: (): boolean => true,
    pid: 4242
  }) as unknown as FakeChild
}

/** Answer the `initialize` control request the way cli.js does once it has started. */
async function answerInitialize(child: FakeChild): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const line = child.written
      .join('')
      .split('\n')
      .find((l) => l.includes('"initialize"'))
    if (line) {
      const { request_id } = JSON.parse(line) as { request_id: string }
      child.stdout.push(
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id, response: {} }
        }) + '\n'
      )
      for (let j = 0; j < 5; j++) await new Promise((r) => setImmediate(r))
      return
    }
    await new Promise((r) => setImmediate(r))
  }
  throw new Error('no initialize request written')
}

let handles: QueryHandle[] = []
let children: FakeChild[] = []
afterEach(() => {
  for (const h of handles) void h[Symbol.asyncIterator]().return?.(undefined)
  handles = []
  // A child the test left running still holds its private directory: close it, so no file with
  // the fake secret outlives the test.
  for (const c of children) {
    c.emit('exit', 0, null)
    c.emit('close', 0, null)
  }
  children = []
})

const SECRET = 'ghp_not_a_real_token'
const stdio: McpServerConfig = { type: 'stdio', command: 'gh-mcp', env: { TOKEN: SECRET } }

function start(options: QueryOptions): { args: string[]; child: FakeChild } {
  let args: string[] = []
  const child = fakeChild()
  children.push(child)
  const hook: SpawnClaudeCodeProcess = (spawn) => {
    args = spawn.args
    return child
  }
  handles.push(query({ prompt: '', options: { ...options, spawnClaudeCodeProcess: hook } }))
  return { args, child }
}

const configArg = (args: string[]): string | undefined => {
  const at = args.indexOf('--mcp-config')
  return at < 0 ? undefined : args[at + 1]
}

describe('query() and the private --mcp-config file', () => {
  it('passes a path, not the servers: no secret on argv', () => {
    const { args } = start({ mcpServers: { github: stdio } })
    const file = configArg(args)!
    expect(args.join(' ')).not.toContain(SECRET)
    expect(file.startsWith('{')).toBe(false)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ mcpServers: { github: stdio } })
  })

  it('unlinks the file once cli.js has answered initialize; the private directory stays until close', async () => {
    const { args, child } = start({ mcpServers: { github: stdio } })
    const file = configArg(args)!
    await answerInitialize(child)
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.existsSync(path.dirname(file))).toBe(true)
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
    await new Promise((r) => setImmediate(r))
    expect(fs.existsSync(path.dirname(file))).toBe(false)
  })

  it('removes the file once the process closes', async () => {
    const { args, child } = start({ mcpServers: { github: stdio } })
    const file = configArg(args)!
    expect(fs.existsSync(file)).toBe(true)
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
    await new Promise((r) => setImmediate(r))
    expect(fs.existsSync(path.dirname(file))).toBe(false)
  })

  it('removes the file when the process fails to start', async () => {
    const { args, child } = start({ mcpServers: { github: stdio } })
    const file = configArg(args)!
    child.emit('error', new Error('spawn ENOENT'))
    await new Promise((r) => setImmediate(r))
    expect(fs.existsSync(file)).toBe(false)
  })

  it('keeps sdk servers off the file (they ride the control channel)', () => {
    const sdk = createSdkMcpServer({ name: 'own', tools: [] }) as McpServerConfig
    const { args } = start({ mcpServers: { own: sdk, github: stdio } })
    const written = JSON.parse(fs.readFileSync(configArg(args)!, 'utf8'))
    expect(Object.keys(written.mcpServers)).toEqual(['github'])
  })

  it('with only sdk servers there is no file and no flag', () => {
    const sdk = createSdkMcpServer({ name: 'own', tools: [] }) as McpServerConfig
    const { args } = start({ mcpServers: { own: sdk } })
    expect(configArg(args)).toBeUndefined()
  })

  it('writes nothing for a caller that is already cancelled', () => {
    const before = new Set(fs.readdirSync(os.tmpdir()))
    const abortController = new AbortController()
    abortController.abort()
    const spawned = vi.fn<SpawnClaudeCodeProcess>(() => fakeChild())
    handles.push(
      query({
        prompt: '',
        options: {
          mcpServers: { github: stdio },
          abortController,
          spawnClaudeCodeProcess: spawned
        }
      })
    )
    const after = fs.readdirSync(os.tmpdir())
    expect(after.filter((n) => n.startsWith('claudeui-mcp-') && !before.has(n))).toEqual([])
    expect(spawned).not.toHaveBeenCalled()
  })

  it('never puts the servers inline: the one --mcp-config value is the file path', () => {
    const { args } = start({ mcpServers: { github: stdio } })
    expect(args.filter((a) => a === '--mcp-config')).toHaveLength(1)
    expect(path.basename(configArg(args)!)).toBe('mcp.json')
    expect(args.some((a) => a.includes('"mcpServers"'))).toBe(false)
  })
})
