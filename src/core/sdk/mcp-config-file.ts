/**
 * `--mcp-config` as a private file instead of inline JSON on the command line.
 *
 * A server config can carry a literal secret (a stdio server's `env`, an http
 * server's `headers`). Inline, it sits in the process's argv, which other local
 * users read (`ps`, Linux `/proc/<pid>/cmdline`) and endpoint telemetry ships
 * off the machine. cli.js takes a file path in the same flag
 * (`docs/protocol-cc/02-cli-flags.md` §2.6, `--mcp-config`), so the servers go
 * into `<tmp>/claudeui-mcp-XXXXXX/mcp.json` (directory 0700, file 0600; on
 * Windows the modes do nothing and the per-user `%TEMP%` ACL is the
 * protection), and only the path rides argv.
 *
 * cli.js reads the file once, at startup (probed on 2.1.346: deleted after
 * `initialize`, its servers stay connected through the `reload_plugins` that
 * follows), so the file is unlinked as soon as `initialize` settles: a user's
 * `Read(~/.claude.json)` deny or sandbox `denyRead` does not cover this copy,
 * and the agent could find its path in its parent's argv. The empty directory
 * stays until the process is gone, because cli.js keeps the path in its
 * sandbox write-deny list, and a placeholder for the missing path then lands
 * inside a directory only this user can open. Its name carries the writing
 * process's pid (`claudeui-mcp-<pid>-XXXXXX`): a directory of this user's left
 * behind by a crash, or by an app quit (the host exits before its children's
 * close handlers run; seen live), is swept by the next write once it is a day
 * old and its pid is no longer alive, so an interactive session that runs for
 * days keeps its directory (a reused pid only skips a sweep). An app quit
 * leaves it empty (the file went when cli.js answered `initialize`); only a
 * host that dies before that leaves the file too.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export const MCP_CONFIG_DIR_PREFIX = 'claudeui-mcp-'
/** A directory older than this has outlived any process that could still read it. */
export const MCP_CONFIG_STALE_MS = 24 * 60 * 60 * 1000

export interface McpConfigFile {
  /** The file to pass as `--mcp-config <path>`. */
  readonly path: string
  /** Remove the file, keeping its directory (cli.js has read it). Idempotent; never throws. */
  unlinkFile(): void
  /** Remove the file and its directory. Idempotent; never throws. */
  dispose(): void
}

/**
 * Write `{ mcpServers: servers }` to a fresh private file. Throws when it
 * cannot be written: the caller must not fall back to inline JSON.
 */
export function writeMcpConfigFile(
  servers: Record<string, unknown>,
  tmpRoot: string = os.tmpdir(),
  now: number = Date.now()
): McpConfigFile {
  sweepStaleMcpConfigDirs(tmpRoot, now)
  // mkdtemp creates the directory 0700 on POSIX.
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${MCP_CONFIG_DIR_PREFIX}${process.pid}-`))
  const file = path.join(dir, 'mcp.json')
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best effort: the sweep removes it later.
    }
  }
  try {
    fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600, flag: 'wx' })
  } catch (err) {
    dispose()
    throw err
  }
  const unlinkFile = (): void => {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // Best effort: dispose removes the directory with it.
    }
  }
  return { path: file, unlinkFile, dispose }
}

/** Is the process that wrote this directory still running? Old names (no pid) say no. */
function ownerAlive(name: string, isAlive: (pid: number) => boolean): boolean {
  const pid = /^(\d+)-/.exec(name.slice(MCP_CONFIG_DIR_PREFIX.length))?.[1]
  return pid !== undefined && isAlive(Number(pid))
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM: it exists, under another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Remove `claudeui-mcp-*` directories older than a day whose writing process is gone. Best
 * effort; never throws.
 */
export function sweepStaleMcpConfigDirs(
  tmpRoot: string = os.tmpdir(),
  now: number = Date.now(),
  isAlive: (pid: number) => boolean = pidAlive
): void {
  let names: string[]
  try {
    names = fs.readdirSync(tmpRoot)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(MCP_CONFIG_DIR_PREFIX)) continue
    const dir = path.join(tmpRoot, name)
    try {
      const st = fs.lstatSync(dir)
      if (!st.isDirectory() || now - st.mtimeMs < MCP_CONFIG_STALE_MS) continue
      if (ownerAlive(name, isAlive)) continue
      // Never another user's (a shared Linux /tmp): one they planted is not ours to walk.
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) continue
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Another process's directory, or already gone.
    }
  }
}
