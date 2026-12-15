/**
 * @vitest-environment node
 *
 * `--mcp-config` as a private file: the servers never ride argv, the file is readable by the user
 * alone, it goes when disposed, and one a crash left behind is swept once it is a day old.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  MCP_CONFIG_DIR_PREFIX,
  MCP_CONFIG_STALE_MS,
  sweepStaleMcpConfigDirs,
  writeMcpConfigFile
} from '../mcp-config-file'

const posix = process.platform !== 'win32'
let tmp: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-config-file-test-'))
})
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

const servers = { github: { type: 'stdio', command: 'gh-mcp', env: { TOKEN: 'secret' } } }

describe('writeMcpConfigFile', () => {
  it('writes { mcpServers } to a fresh directory of its own', () => {
    const f = writeMcpConfigFile(servers, tmp)
    // Named by the writing process's pid, which the sweep reads.
    expect(
      path.basename(path.dirname(f.path)).startsWith(`${MCP_CONFIG_DIR_PREFIX}${process.pid}-`)
    ).toBe(true)
    expect(path.dirname(path.dirname(f.path))).toBe(tmp)
    expect(JSON.parse(fs.readFileSync(f.path, 'utf8'))).toEqual({ mcpServers: servers })
    f.dispose()
  })

  it.runIf(posix)('is readable by the user alone: directory 0700, file 0600', () => {
    const f = writeMcpConfigFile(servers, tmp)
    expect(fs.statSync(path.dirname(f.path)).mode & 0o777).toBe(0o700)
    expect(fs.statSync(f.path).mode & 0o777).toBe(0o600)
    f.dispose()
  })

  it('dispose removes the directory, and a second dispose is harmless', () => {
    const f = writeMcpConfigFile(servers, tmp)
    f.dispose()
    expect(fs.existsSync(path.dirname(f.path))).toBe(false)
    expect(() => f.dispose()).not.toThrow()
  })

  it('unlinkFile removes the file and keeps the directory; dispose still removes both', () => {
    const f = writeMcpConfigFile(servers, tmp)
    f.unlinkFile()
    expect(fs.existsSync(f.path)).toBe(false)
    expect(fs.existsSync(path.dirname(f.path))).toBe(true)
    expect(() => f.unlinkFile()).not.toThrow()
    f.dispose()
    expect(fs.existsSync(path.dirname(f.path))).toBe(false)
  })

  it('two writes never share a file', () => {
    const a = writeMcpConfigFile(servers, tmp)
    const b = writeMcpConfigFile(servers, tmp)
    expect(a.path).not.toBe(b.path)
    a.dispose()
    b.dispose()
  })
})

describe('sweepStaleMcpConfigDirs', () => {
  const age = (dir: string, ms: number): void => {
    const t = (Date.now() - ms) / 1000
    fs.utimesSync(dir, t, t)
  }

  it('removes only our own directories older than a day', () => {
    const stale = fs.mkdtempSync(path.join(tmp, MCP_CONFIG_DIR_PREFIX))
    const fresh = fs.mkdtempSync(path.join(tmp, MCP_CONFIG_DIR_PREFIX))
    const other = fs.mkdtempSync(path.join(tmp, 'someone-else-'))
    age(stale, MCP_CONFIG_STALE_MS + 60_000)
    age(other, MCP_CONFIG_STALE_MS + 60_000)
    sweepStaleMcpConfigDirs(tmp)
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(fresh)).toBe(true)
    expect(fs.existsSync(other)).toBe(true)
  })

  // A session runs for days (#329): its directory outlives the day rule while its process lives.
  it('keeps a day-old directory whose writing process is alive; sweeps it once that is gone', () => {
    const live = fs.mkdtempSync(path.join(tmp, `${MCP_CONFIG_DIR_PREFIX}111-`))
    const dead = fs.mkdtempSync(path.join(tmp, `${MCP_CONFIG_DIR_PREFIX}222-`))
    age(live, MCP_CONFIG_STALE_MS + 60_000)
    age(dead, MCP_CONFIG_STALE_MS + 60_000)
    const isAlive = (pid: number): boolean => pid === 111
    sweepStaleMcpConfigDirs(tmp, Date.now(), isAlive)
    expect(fs.existsSync(live)).toBe(true)
    expect(fs.existsSync(dead)).toBe(false)
  })

  it('the default liveness check sees this process', () => {
    const mine = fs.mkdtempSync(path.join(tmp, `${MCP_CONFIG_DIR_PREFIX}${process.pid}-`))
    age(mine, MCP_CONFIG_STALE_MS + 60_000)
    sweepStaleMcpConfigDirs(tmp)
    expect(fs.existsSync(mine)).toBe(true)
  })

  it.runIf(posix)('never follows a link that carries the prefix', () => {
    const target = fs.mkdtempSync(path.join(tmp, 'target-'))
    fs.writeFileSync(path.join(target, 'keep'), 'x')
    const link = path.join(tmp, `${MCP_CONFIG_DIR_PREFIX}link`)
    fs.symlinkSync(target, link)
    sweepStaleMcpConfigDirs(tmp, Date.now() + 10 * MCP_CONFIG_STALE_MS)
    expect(fs.existsSync(path.join(target, 'keep'))).toBe(true)
  })

  it('a write sweeps first', () => {
    const stale = fs.mkdtempSync(path.join(tmp, MCP_CONFIG_DIR_PREFIX))
    age(stale, MCP_CONFIG_STALE_MS + 60_000)
    writeMcpConfigFile(servers, tmp).dispose()
    expect(fs.existsSync(stale)).toBe(false)
  })

  it('does not throw for a missing root', () => {
    expect(() => sweepStaleMcpConfigDirs(path.join(tmp, 'nope'))).not.toThrow()
  })
})
