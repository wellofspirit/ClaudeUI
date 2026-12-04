/**
 * @vitest-environment node
 *
 * `AcpConnection.killTree` on real processes (POSIX): a fake agent spawned `detached` starts a
 * command in its own group and one in a session of its own, writes the pids, and waits; after
 * `killTree` none of the three is alive. Plus the `ps` walk itself.
 *
 * S6.0 fix round: the one end sequence (`AcpConnection.dispose`) on real processes: after a clean
 * EOF exit, a command in a group of its own and a process left in agy's group are both gone (M-1,
 * m-7); an agent that ignores EOF and SIGTERM is SIGKILLed after the grace (m-9); `exited` waits
 * for the real exit while `closed` does not; and the after-exit kill never signals a reused pid.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AcpConnection } from '../AcpConnection'
import {
  descendantPids,
  killVerified,
  parseProcStat,
  readProcessTable,
  readProcTable,
  readProcTableAsync,
  stopProcess,
  stoppedAgentsForTests,
  treeFromTable,
  treePids,
  type AsyncProcessSources,
  type ProcessSources,
  type ProcRow,
  type TreeSnapshot
} from '../kill-tree'

const POSIX = process.platform !== 'win32'

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('descendantPids', () => {
  it('walks children before grandchildren and ignores everything else', () => {
    const ps = [
      '  10   1',
      '  11  10',
      '  12  10',
      '  13  11',
      '  20   1',
      '  21  20',
      ' junk'
    ].join('\n')
    expect(descendantPids(10, ps)).toEqual([11, 12, 13])
    expect(descendantPids(13, ps)).toEqual([])
  })
})

describe('the processes a trip kills (R3)', () => {
  it('reads /proc/<pid>/stat after the command name, which may hold spaces and parentheses', () => {
    expect(parseProcStat('4242 (sleep) S 4100 4242 4000 0 -1 4194560 105')).toEqual({
      pid: 4242,
      ppid: 4100,
      sid: 4000,
      pgid: 4242,
      comm: 'sleep'
    })
    expect(parseProcStat('77 (a) (b) c) R 1 77 77 0')).toEqual({
      pid: 77,
      ppid: 1,
      sid: 77,
      pgid: 77,
      comm: 'a) (b) c'
    })
    expect(parseProcStat('garbage')).toBeUndefined()
  })

  it('reads a /proc table, skipping what is not a process or is gone', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'proc-'))
    try {
      for (const [pid, stat] of [
        ['10', '10 (agy) S 1 10 10 0'],
        ['11', '11 (sh -c x) S 10 11 10 0']
      ]) {
        mkdirSync(path.join(dir, pid))
        writeFileSync(path.join(dir, pid, 'stat'), stat)
      }
      mkdirSync(path.join(dir, 'self'))
      mkdirSync(path.join(dir, '12'))
      expect(readProcTable(dir)).toEqual([
        { pid: 10, ppid: 1, sid: 10, pgid: 10, comm: 'agy' },
        { pid: 11, ppid: 10, sid: 10, pgid: 11, comm: 'sh -c x' }
      ])
      expect(readProcTable(path.join(dir, 'none'))).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const table = [
    { pid: 10, ppid: 1, sid: 10 },
    { pid: 11, ppid: 10, sid: 10 },
    // Left behind by `sh -c 'x &'`: re-parented, own group, still in agy's session.
    { pid: 12, ppid: 1, sid: 10 },
    // Another session entirely.
    { pid: 20, ppid: 1, sid: 20 }
  ]
  const psText = table.map((r) => `${r.pid} ${r.ppid}`).join('\n')

  it('falls back from ps -A to ps -e, then to /proc', () => {
    const calls: string[][] = []
    const sources = (ps: (args: string[]) => string): ProcessSources => ({
      ps: (args) => {
        calls.push(args)
        return ps(args)
      },
      proc: () => table,
      platform: 'darwin'
    })
    expect(
      treePids(
        10,
        sources(() => psText)
      )
    ).toEqual([11])
    calls.length = 0
    const noA = sources((args) => {
      if (args[0] === '-Ao') throw new Error('busybox ps: unknown option')
      return psText
    })
    expect(treePids(10, noA)).toEqual([11])
    expect(calls.map((a) => a[0])).toEqual(['-Ao', '-eo'])
    const none = sources(() => {
      throw new Error('no ps')
    })
    expect(treePids(10, none)).toEqual([11])
  })

  it('on Linux also takes every process in the agent’s session, orphans included', () => {
    const sources: ProcessSources = { ps: () => psText, proc: () => table, platform: 'linux' }
    expect(treePids(10, sources).sort()).toEqual([11, 12])
  })
})

describe.runIf(POSIX)('AcpConnection.killTree — real processes', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'acp-kill-'))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('kills a detached agent, a command in its group and one that left it', async () => {
    const pidFile = path.join(dir, 'pids.json')
    const agent = path.join(dir, 'fake-agent.cjs')
    writeFileSync(
      agent,
      `const { spawn } = require('child_process')
const fs = require('fs')
const inGroup = spawn('sleep', ['300'], { stdio: 'ignore' })
const ownSession = spawn('sleep', ['301'], { stdio: 'ignore', detached: true })
fs.writeFileSync(process.argv[2], JSON.stringify([process.pid, inGroup.pid, ownSession.pid]))
process.stdin.resume()
setInterval(() => {}, 1000)
`
    )
    const conn = await AcpConnection.spawn(
      { command: process.execPath, args: [] },
      { args: [agent, pidFile], cwd: dir, detached: true }
    )
    const deadline = Date.now() + 10_000
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as number[]
    expect(pids.every(alive)).toBe(true)
    await conn.killTree()
    const gone = Date.now() + 3000
    while (pids.some(alive) && Date.now() < gone) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(pids.filter(alive)).toEqual([])
  })
})

describe('identity: pid and start time, verified before every kill (S6.0 re-check N-1, N-2)', () => {
  afterEach(() => vi.restoreAllMocks())

  const T1 = 'Wed Dec 3 22:48:01 2026'
  const T2 = 'Wed Dec 3 22:48:02 2026'
  const T3 = 'Wed Dec 3 22:48:03 2026'
  /** agy 10 led group 10; it started 11 (a group of its own), 12 (in agy's group), 13. */
  const snapshot: TreeSnapshot = {
    pid: 10,
    leadsGroup: true,
    members: [
      { pid: 11, pgid: 11, start: T1 },
      { pid: 12, pgid: 10, start: T2 },
      { pid: 13, pgid: 13, start: T3 }
    ]
  }
  function signalled(run: () => void): number[] {
    const sent: number[] = []
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      sent.push(pid)
      return true
    }) as typeof process.kill)
    run()
    return sent
  }

  it('reads a tree with each member’s group and start time: descendants and agy’s group', () => {
    const table: ProcRow[] = [
      { pid: 11, ppid: 10, pgid: 11, start: T1 },
      { pid: 12, ppid: 10, pgid: 10, start: T2 },
      { pid: 13, ppid: 12, pgid: 13, start: T3 },
      // Left agy's tree but stayed in its group (an MCP server that double-forked).
      { pid: 14, ppid: 1, pgid: 10, start: T1 },
      { pid: 20, ppid: 1, pgid: 20, start: T1 }
    ]
    expect(treeFromTable(10, true, table, 'darwin').members).toEqual([
      { pid: 11, pgid: 11, start: T1 },
      { pid: 12, pgid: 10, start: T2 },
      { pid: 13, pgid: 13, start: T3 },
      { pid: 14, pgid: 10, start: T1 }
    ])
    // Not leading its group: only the tree.
    expect(treeFromTable(10, false, table, 'darwin').members.map((m) => m.pid)).toEqual([
      11, 12, 13
    ])
  })

  it('parses ps lstart rows and the /proc start time (field 22)', () => {
    const rows = treeFromTable(
      1000,
      false,
      [{ pid: 1001, ppid: 1000, pgid: 1001, start: 'x' }],
      'darwin'
    )
    expect(rows.members).toEqual([{ pid: 1001, pgid: 1001, start: 'x' }])
    const stat =
      '4242 (sleep) S 4100 4242 4000 0 -1 4194560 105 0 0 0 0 0 0 0 20 0 1 0 987654 1000 10'
    expect(parseProcStat(stat)).toMatchObject({ pid: 4242, pgid: 4242, start: '987654' })
  })

  it('after the exit: each member with the same start time, and the groups those are in; a reused pid never', () => {
    const table: ProcRow[] = [
      // 11 exec'd into another program: same start time, so the same process (N-2).
      { pid: 11, ppid: 1, pgid: 11, start: T1 },
      { pid: 12, ppid: 1, pgid: 10, start: T2 },
      // 13 was reused by another process: another start time.
      { pid: 13, ppid: 1, pgid: 13, start: 'Thu Dec 4 09:00:00 2026' }
    ]
    expect(signalled(() => killVerified(snapshot, false, table)).sort((a, b) => a - b)).toEqual([
      -11, -10, 11, 12
    ])
  })

  it('a group whose leader exited is still killed through a verified member left in it (N-2)', () => {
    const table: ProcRow[] = [{ pid: 12, ppid: 1, pgid: 10, start: T2 }]
    expect(signalled(() => killVerified(snapshot, false, table))).toEqual([-10, 12])
  })

  it('with agy alive: agy and its group by its handle, members only as the fresh table proves them (N-1)', () => {
    // 11 and 12 exited since the earlier reading; 12's pid is someone else now.
    const table: ProcRow[] = [
      { pid: 12, ppid: 1, pgid: 12, start: 'Thu Dec 4 09:00:00 2026' },
      { pid: 13, ppid: 10, pgid: 13, start: T3 }
    ]
    expect(signalled(() => killVerified(snapshot, true, table))).toEqual([-10, -13, 10, 13])
  })

  it('no identity, no kill: a table without start times, or none at all, signals no member', () => {
    const noStart: ProcRow[] = [
      { pid: 11, ppid: 1, pgid: 11 },
      { pid: 12, ppid: 1, pgid: 10 }
    ]
    expect(signalled(() => killVerified(snapshot, false, noStart))).toEqual([])
    expect(signalled(() => killVerified(snapshot, false, []))).toEqual([])
    // agy alive: its own pid and group only (it is ClaudeUI's unreaped child).
    expect(signalled(() => killVerified(snapshot, true, []))).toEqual([-10, 10])
  })

  it('never signals ClaudeUI’s own process group, init or every process', () => {
    const ownGroup = 777
    const table: ProcRow[] = [
      { pid: process.pid, ppid: 1, pgid: ownGroup },
      { pid: 11, ppid: 1, pgid: ownGroup, start: T1 },
      { pid: 12, ppid: 1, pgid: 1, start: T2 }
    ]
    expect(signalled(() => killVerified(snapshot, false, table))).toEqual([11, 12])
  })
})

describe('readProcessTable: off the thread, bounded (N-3)', () => {
  const sources = (over: Partial<AsyncProcessSources>): AsyncProcessSources => ({
    ps: async () => '',
    proc: async () => undefined,
    platform: 'darwin',
    ...over
  })

  it('asks ps for group and start time first, then plainer forms, then /proc', async () => {
    const calls: string[] = []
    const rows = await readProcessTable(
      sources({
        ps: async (args) => {
          calls.push(args.join(' '))
          if (args[1].includes('lstart')) throw new Error('no lstart')
          return '11 10\n'
        }
      })
    )
    expect(calls).toEqual([
      '-Ao pid=,ppid=,pgid=,lstart=',
      '-eo pid=,ppid=,pgid=,lstart=',
      '-Ao pid=,ppid='
    ])
    expect(rows).toEqual([{ pid: 11, ppid: 10 }])
    const lstart = await readProcessTable(
      sources({ ps: async () => '  11    10    11 Wed Dec  3 22:48:07 2026\n' })
    )
    expect(lstart).toEqual([{ pid: 11, ppid: 10, pgid: 11, start: 'Wed Dec 3 22:48:07 2026' }])
  })

  it('reads /proc first on Linux', async () => {
    const ps = vi.fn(async () => '')
    const rows = await readProcessTable(
      sources({ platform: 'linux', ps, proc: async () => [{ pid: 2, ppid: 1, start: '5' }] })
    )
    expect(rows).toEqual([{ pid: 2, ppid: 1, start: '5' }])
    expect(ps).not.toHaveBeenCalled()
  })

  it('answers empty (no identity, so nothing is killed) when nothing answers in time', async () => {
    const started = Date.now()
    const rows = await readProcessTable(sources({ ps: () => new Promise(() => {}) }), 50)
    expect(rows).toEqual([])
    expect(Date.now() - started).toBeLessThan(1000)
  })
})

describe.runIf(POSIX)('the one end sequence — real processes (S6.0 fix round)', () => {
  let dir: string
  const started: number[] = []
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'acp-end-'))
  })
  afterEach(() => {
    // Our own test processes only (their pids were written by the agent we spawned).
    for (const pid of started.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* gone */
      }
    }
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  async function startAgent(
    name: string,
    source: string
  ): Promise<{ conn: AcpConnection; pids: number[] }> {
    const pidFile = path.join(dir, `${name}.json`)
    const agent = path.join(dir, `${name}.cjs`)
    writeFileSync(agent, source)
    const conn = await AcpConnection.spawn(
      { command: process.execPath, args: [] },
      { args: [agent, pidFile], cwd: dir, detached: true }
    )
    const deadline = Date.now() + 10_000
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as number[]
    started.push(...pids)
    return { conn, pids }
  }

  async function allGone(pids: number[]): Promise<number[]> {
    const deadline = Date.now() + 3000
    while (pids.some(alive) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return pids.filter(alive)
  }

  it('a clean EOF exit: a command in its own group and a process left in agy’s group are both gone (M-1, m-7)', async () => {
    const { conn, pids } = await startAgent(
      'clean',
      `const { spawn, execFileSync } = require('child_process')
const fs = require('fs')
// A run_command: a group (and session) of its own (capture 101).
const own = spawn('sleep', ['310'], { stdio: 'ignore', detached: true })
// An MCP server that left agy's tree but stayed in its group (P-X3): re-parented at once.
const orphan = Number(
  execFileSync('sh', ['-c', 'sleep 311 >/dev/null 2>&1 </dev/null & echo $!'], { encoding: 'utf8' }).trim()
)
fs.writeFileSync(process.argv[2], JSON.stringify([process.pid, own.pid, orphan]))
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
`
    )
    expect(pids.every(alive)).toBe(true)
    await conn.dispose(2000)
    // agy itself left cleanly on EOF: it was not killed.
    expect(await conn.exited).toEqual({ exitCode: 0, signal: null })
    expect(await allGone(pids)).toEqual([])
  })

  it('a command that execs into another program after the reading is still the same process (N-2)', async () => {
    const { conn, pids } = await startAgent(
      'exec',
      `const { spawn } = require('child_process')
const fs = require('fs')
// \`sh\` when the tree is read, \`sleep\` (same pid, same start time) when the reap runs.
const cmd = spawn('sh', ['-c', 'sleep 1; exec sleep 314'], { stdio: 'ignore', detached: true })
fs.writeFileSync(process.argv[2], JSON.stringify([process.pid, cmd.pid]))
process.stdin.resume()
process.stdin.on('end', () => setTimeout(() => process.exit(0), 1500))
`
    )
    await conn.dispose(5000)
    expect(await conn.exited).toEqual({ exitCode: 0, signal: null })
    expect(await allGone(pids)).toEqual([])
  })

  it('an agent that ignores EOF and SIGTERM is SIGKILLed after the grace, with its tree (m-9)', async () => {
    const { conn, pids } = await startAgent(
      'stubborn',
      `const { spawn } = require('child_process')
const fs = require('fs')
process.on('SIGTERM', () => {})
const own = spawn('sleep', ['312'], { stdio: 'ignore', detached: true })
fs.writeFileSync(process.argv[2], JSON.stringify([process.pid, own.pid]))
process.stdin.resume()
setInterval(() => {}, 1000)
`
    )
    const started = Date.now()
    void conn.dispose(200)
    expect(await conn.exited).toEqual({ exitCode: null, signal: 'SIGKILL' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
    expect(await allGone(pids)).toEqual([])
  })

  it('`closed` can settle before the process has exited; `exited` waits for the real exit', async () => {
    const { conn, pids } = await startAgent(
      'mute',
      `const fs = require('fs')
process.on('SIGTERM', () => {})
fs.writeFileSync(process.argv[2], JSON.stringify([process.pid]))
// Its output closes, the process lives on.
fs.closeSync(1)
fs.closeSync(2)
process.stdin.resume()
setInterval(() => {}, 1000)
`
    )
    let exitSeen = false
    void conn.exited.then(() => (exitSeen = true))
    const info = await conn.closed
    expect(info).toMatchObject({ exitCode: null, signal: null, disposed: false })
    expect(exitSeen).toBe(false)
    expect(await conn.exited).toEqual({ exitCode: null, signal: 'SIGKILL' })
    expect(await allGone(pids)).toEqual([])
  })
})

describe('a stopped agent is never left stopped (R2-2), and /proc is read a few files at a time (R2-4)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('records what it stopped; killVerified settles it; the exit hook SIGKILLs what is left', () => {
    const sent: Array<[number, string]> = []
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal: string) => {
      sent.push([pid, signal])
      return true
    }) as typeof process.kill)
    stopProcess(4_300_001)
    stopProcess(4_300_002)
    expect(stoppedAgentsForTests()).toEqual(expect.arrayContaining([4_300_001, 4_300_002]))
    killVerified({ pid: 4_300_001, leadsGroup: false, members: [] }, true, [])
    expect(stoppedAgentsForTests()).not.toContain(4_300_001)
    const hook = process
      .listeners('exit')
      .find((listener) => listener.name === 'killStoppedOnExit') as (() => void) | undefined
    expect(hook).toBeDefined()
    sent.length = 0
    hook!()
    expect(sent).toEqual([[4_300_002, 'SIGKILL']])
    expect(stoppedAgentsForTests()).toEqual([])
  })

  it('reads every stat file of a large /proc, bounded concurrency', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'proc-many-'))
    try {
      for (let pid = 1000; pid < 1300; pid++) {
        mkdirSync(path.join(dir, String(pid)))
        writeFileSync(path.join(dir, String(pid), 'stat'), `${pid} (x) S 1 ${pid} ${pid} 0`)
      }
      const rows = await readProcTableAsync(dir)
      expect(rows?.map((row) => row.pid).sort((a, b) => a - b)).toHaveLength(300)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
