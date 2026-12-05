/** The one execution host per live agy process (the separate decision host never runs tools).
 * Always re-pass `entry` under `claudeui` on new AND resume, to override the stale persisted
 * entry. This listener's bearer is in the ACP entry, the shim environment and agy's plaintext
 * conversation DB; it authenticates transport, not shim identity or permission to execute. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AcpMcpServerStdio } from '../acp/acp-protocol'
import { startMcpHttpHost } from '../opencode/mcp-http-host'
import { chooseAgyHookRuntime } from './agy-gate'
import {
  createAgyHostedToolsServer,
  type AgyHostedDeps,
  type AgyHostedSecurity
} from './agy-hosted-tools'
import { AGY_HOSTED_SERVER } from './agy-hosted-names'
import { AGY_MCP_SHIM_SOURCE, AGY_MCP_SHIM_VERSION } from './agy-mcp-shim-source'

export function defaultAgyMcpBaseDir(): string {
  return join(homedir(), '.claude', 'ui', 'agy-mcp')
}

export function writeAgyMcpShim(baseDir: string): string {
  const dir = join(baseDir, AGY_MCP_SHIM_VERSION)
  const file = join(dir, 'claudeui-agy-mcp.cjs')
  try {
    if (readFileSync(file, 'utf8') === AGY_MCP_SHIM_SOURCE) return file
  } catch {
    /* first install */
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, '.' + randomUUID())
  writeFileSync(temp, AGY_MCP_SHIM_SOURCE, { flag: 'wx', mode: 0o600 })
  renameSync(temp, file)
  return file
}

export interface AgyHostedHost {
  readonly entry: AcpMcpServerStdio
  /** A current bearer holder completed the MCP handshake. It need not be our shim. */
  readonly ready: boolean
  close(): Promise<void>
}
export async function startAgyHostedHost(
  deps: AgyHostedDeps,
  security: AgyHostedSecurity,
  options: {
    baseDir?: string
    chooseRuntime?: typeof chooseAgyHookRuntime
  } = {}
): Promise<AgyHostedHost> {
  const runtime = await (options.chooseRuntime ?? chooseAgyHookRuntime)()
  if (runtime.kind === 'none') throw new Error('No Node runtime for the Antigravity hosted server')
  const file = writeAgyMcpShim(options.baseDir ?? defaultAgyMcpBaseDir())
  let readyServer: ReturnType<typeof createAgyHostedToolsServer> | undefined
  let closed = false
  const host = await startMcpHttpHost(
    () => {
      const server = createAgyHostedToolsServer(deps, {
        ...security,
        rootConversationId: () => (closed ? null : security.rootConversationId())
      })
      server.server.oninitialized = () => {
        if (!closed) readyServer = server
      }
      server.server.onclose = () => {
        if (readyServer === server) readyServer = undefined
      }
      return server
    },
    { jsonResponse: true, skills: false, singleSession: true }
  )
  return {
    entry: {
      name: AGY_HOSTED_SERVER,
      command: runtime.path,
      args: [file],
      env: [
        { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
        { name: 'NODE_OPTIONS', value: '' },
        { name: 'CLAUDEUI_AGY_MCP_URL', value: `http://127.0.0.1:${host.port}/mcp` },
        { name: 'CLAUDEUI_AGY_MCP_TOKEN', value: host.token }
      ]
    },
    get ready() {
      return !!readyServer && !closed
    },
    async close() {
      if (closed) return
      closed = true
      security.records.clear()
      await host.close()
    }
  }
}
