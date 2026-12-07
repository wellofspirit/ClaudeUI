import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'

export interface AgyKnownServer {
  name: string
  origin: 'claudeui' | 'hosted' | 'stored' | 'agy'
}
export function agyMcpConfigPath(geminiDir: string): string {
  return path.join(geminiDir, 'config', 'mcp_config.json')
}

/** Keys only: agy runs disabled and remote entries too. A missing or blank file means no globals;
 * catalog preparation must refuse to start on unknown identities. Never expose file contents. */
export function readAgyGlobalMcpNames(geminiDir: string): string[] {
  const cap = 1024 * 1024
  const file = agyMcpConfigPath(geminiDir)
  const unreadable = () =>
    new Error(
      `Antigravity's MCP config ${file} can't be read: fix or remove it to start an Antigravity session.`
    )
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > cap) throw unreadable()
    const buf = Buffer.alloc(stat.size + 1)
    let used = 0
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used, null)
      if (n === 0) break
      used += n
    }
    if (used !== stat.size) throw unreadable()
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, used))
    // agy creates an empty file on first run. Check only after the bounded, complete read.
    if (text.trim() === '') return []
    const config = JSON.parse(text)
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw unreadable()
    if (!Object.hasOwn(config, 'mcpServers')) return []
    const servers: unknown = config.mcpServers
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw unreadable()
    return Object.keys(servers)
  } catch (err) {
    if (fd === undefined && (err as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw unreadable()
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Keep identities (including colliding origins), never shrink on a config edit during this process. */
export class AgyKnownServers {
  private readonly names = new Map<string, AgyKnownServer>()
  add(entries: readonly AgyKnownServer[]): void {
    for (const entry of entries) this.names.set(`${entry.origin}:${entry.name}`, entry)
  }
  list(): readonly AgyKnownServer[] {
    return [...this.names.values()]
  }
}
