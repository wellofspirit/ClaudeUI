/**
 * Kill an agent and everything it started (POSIX). Used when an agent must not be given the
 * chance to wind down (Antigravity's permission gate trip, ADR-126), and, after an agent ClaudeUI
 * ended has exited, to kill what it left behind (S6.0: `AcpConnection.dispose`).
 *
 * The process table is read BEFORE anything is signalled (a killed parent's children are
 * re-parented and can no longer be found from it). An agent's tree ({@link treeFromTable}) is:
 *  - every descendant by parent pid (`ps`; `ps -e` when `ps -A` fails; `/proc` on Linux). agy puts
 *    each command in a group of its own (capture 101), so this walk, not the group kill, is what
 *    reaches its commands;
 *  - on Linux, every process in the agent's session (`/proc/<pid>/stat`): a detached agent leads
 *    its session, so a job a command left behind (`x &`, `nohup x &`) that was re-parented away
 *    still carries the agent's session id, unless it called setsid itself;
 *  - every process in the agent's process group, when it leads one (an MCP server that left the
 *    tree but stayed in the group, P-X3).
 *
 * Identity (S6.0 re-check, N-1/N-2): a tree member is (pid, start time), read with the table
 * (`ps -o lstart`; `/proc/<pid>/stat` field 22). Before EVERY kill the table is read again and a
 * member is signalled only when the same pid shows the same start time: a pid reused since, or a
 * row with no start time, is never signalled (no identity, no kill). A start time survives `exec`.
 * A process group is signalled only when it provably still is the tree's: the agent's own while
 * the agent lives (it is ClaudeUI's unreaped child), else the current group of a verified member
 * (a group id is not reused while a member lives), never ClaudeUI's own group.
 *
 * Residual, macOS (capture 101): a job a command left behind is re-parented to launchd in a group
 * of its own before the tree is read, and macOS offers no session id to find it by, so it
 * survives. So does a process forked between the reading and the kill or EOF.
 *
 * Two forms: synchronous ({@link killTreeNow}, {@link treePids}: S5's trip helper, Part C's
 * `clean` runner) and asynchronous and bounded ({@link readProcessTable}: `AcpConnection`, so no
 * agy end blocks the main thread on `ps`, N-3).
 */
import { execFile, execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'

interface ProcRow {
  pid: number
  ppid: number
  sid?: number
  /** Process group (when the source gives it). */
  pgid?: number
  /** Start time as the source spells it (`lstart`, or `/proc` ticks since boot): the identity. */
  start?: string
  /** Command name (`/proc` only; informational). */
  comm?: string
}

export type { ProcRow }

/** Every descendant of `root` in a `pid ppid` listing, children before grandchildren. */
export function descendantPids(root: number, psOutput: string): number[] {
  return descendantsOf(root, parsePsRows(psOutput))
}

function descendantsOf(root: number, rows: readonly ProcRow[]): number[] {
  const children = new Map<number, number[]>()
  for (const { pid, ppid } of rows) {
    if (pid === ppid) continue
    const list = children.get(ppid) ?? []
    list.push(pid)
    children.set(ppid, list)
  }
  const found: number[] = []
  const seen = new Set<number>([root])
  const queue = [root]
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      found.push(child)
      queue.push(child)
    }
  }
  return found
}

/**
 * `ps -o pid=,ppid=,pgid=,lstart=` rows (the last two optional: a two-column listing parses too).
 * The start time is the rest of the line, its spacing normalised.
 */
function parsePsRows(psOutput: string): ProcRow[] {
  const rows: ProcRow[] = []
  for (const line of psOutput.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 2) continue
    const pid = Number(fields[0])
    const ppid = Number(fields[1])
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue
    const row: ProcRow = { pid, ppid }
    if (fields.length >= 3 && /^\d+$/.test(fields[2])) {
      row.pgid = Number(fields[2])
      const start = fields.slice(3).join(' ')
      if (start !== '') row.start = start
    }
    rows.push(row)
  }
  return rows
}

/**
 * One `/proc/<pid>/stat` line: `pid (comm) state ppid pgrp session … starttime(22) …`. The command
 * name may hold spaces and parentheses, so the fields are read after its LAST `)`.
 */
export function parseProcStat(stat: string): ProcRow | undefined {
  const open = stat.indexOf('(')
  const close = stat.lastIndexOf(')')
  const pid = Number(stat.slice(0, open).trim())
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)
  const ppid = Number(fields[1])
  const pgid = Number(fields[2])
  const sid = Number(fields[3])
  if (
    open < 0 ||
    close < 0 ||
    !Number.isInteger(pid) ||
    !Number.isInteger(ppid) ||
    !Number.isInteger(sid)
  ) {
    return undefined
  }
  // Field 22, the 20th after the command name.
  const start = fields[19]
  return {
    pid,
    ppid,
    sid,
    ...(Number.isInteger(pgid) ? { pgid } : {}),
    ...(start !== undefined && /^\d+$/.test(start) ? { start } : {}),
    comm: stat.slice(open + 1, close)
  }
}

/** The process table from `/proc` (Linux), or undefined when there is none to read. */
export function readProcTable(
  procDir = '/proc',
  read: (file: string) => string = (file) => readFileSync(file, 'utf8')
): ProcRow[] | undefined {
  let entries: string[]
  try {
    entries = readdirSync(procDir)
  } catch {
    return undefined
  }
  const rows: ProcRow[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const row = parseProcStat(read(`${procDir}/${entry}/stat`))
      if (row) rows.push(row)
    } catch {
      /* gone meanwhile, or not ours to read */
    }
  }
  return rows
}

/** How many `/proc/<pid>/stat` files are read at once. */
const PROC_READ_CONCURRENCY = 32

/** {@link readProcTable} without blocking, a bounded number of files at a time. */
export async function readProcTableAsync(procDir = '/proc'): Promise<ProcRow[] | undefined> {
  let entries: string[]
  try {
    entries = await readdir(procDir)
  } catch {
    return undefined
  }
  // A bounded number of files open at once (R2-4): thousands of processes must not hit EMFILE,
  // which would drop rows silently, nor flood the threadpool.
  const pids = entries.filter((entry) => /^\d+$/.test(entry))
  const rows: ProcRow[] = []
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < pids.length) {
      const entry = pids[next++]
      try {
        const row = parseProcStat(await readFile(`${procDir}/${entry}/stat`, 'utf8'))
        if (row) rows.push(row)
      } catch {
        /* gone meanwhile, or not ours to read */
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PROC_READ_CONCURRENCY, pids.length) }, worker))
  return rows
}

export interface ProcessSources {
  /** Runs `ps` with these arguments; throws when it fails. */
  ps: (args: string[]) => string
  /** The `/proc` table, or undefined (not Linux, or unreadable). */
  proc: () => ProcRow[] | undefined
  platform: NodeJS.Platform
}

/** {@link ProcessSources}, without blocking the thread. */
export interface AsyncProcessSources {
  ps: (args: string[]) => Promise<string>
  proc: () => Promise<ProcRow[] | undefined>
  platform: NodeJS.Platform
}

/** One `ps` run's bound. */
const PS_TIMEOUT_MS = 2_000
/** The whole asynchronous table read's bound (N-3): past it, nothing is read and nothing killed. */
export const PROCESS_TABLE_TIMEOUT_MS = 3_000

const hostSources: ProcessSources = {
  ps: (args) => execFileSync('ps', args, { encoding: 'utf8', timeout: PS_TIMEOUT_MS }),
  proc: () => readProcTable(),
  platform: process.platform
}

const asyncHostSources: AsyncProcessSources = {
  ps: (args) =>
    new Promise((resolve, reject) => {
      execFile(
        'ps',
        args,
        { encoding: 'utf8', timeout: PS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout) => (err ? reject(err) : resolve(stdout))
      )
    }),
  proc: () => readProcTableAsync(),
  platform: process.platform
}

/** `ps` forms, best first: with group and start time (the identity), then without. */
const PS_FORMATS: readonly string[][] = [
  ['-Ao', 'pid=,ppid=,pgid=,lstart='],
  ['-eo', 'pid=,ppid=,pgid=,lstart='],
  ['-Ao', 'pid=,ppid='],
  ['-eo', 'pid=,ppid=']
]

/** The process table: `/proc` first on Linux, else `ps` (each form), else `/proc`; empty when none answers. */
function processTable(sources: ProcessSources): ProcRow[] {
  if (sources.platform === 'linux') {
    const rows = sources.proc()
    if (rows && rows.length > 0) return rows
  }
  for (const args of PS_FORMATS) {
    try {
      const rows = parsePsRows(sources.ps(args))
      if (rows.length > 0) return rows
    } catch {
      /* the next source */
    }
  }
  return sources.proc() ?? []
}

/**
 * {@link processTable} without blocking (N-3), bounded at `timeoutMs`: empty when it did not
 * answer in time (then nothing is killed: no identity, no kill).
 */
export async function readProcessTable(
  sources: AsyncProcessSources = asyncHostSources,
  timeoutMs = PROCESS_TABLE_TIMEOUT_MS
): Promise<ProcRow[]> {
  const read = async (): Promise<ProcRow[]> => {
    if (sources.platform === 'linux') {
      const rows = await sources.proc()
      if (rows && rows.length > 0) return rows
    }
    for (const args of PS_FORMATS) {
      try {
        const rows = parsePsRows(await sources.ps(args))
        if (rows.length > 0) return rows
      } catch {
        /* the next source */
      }
    }
    return (await sources.proc()) ?? []
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<ProcRow[]>((resolve) => {
    timer = setTimeout(() => resolve([]), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([read().catch(() => []), late])
  } finally {
    clearTimeout(timer)
  }
}

/** One process of a tree, as it was read: pid, group and start time. */
export interface TreeMember {
  pid: number
  pgid?: number
  start?: string
}

/** An agent's process tree, read while the agent lived. */
export interface TreeSnapshot {
  /** The agent. */
  pid: number
  /** The agent leads its own process group (spawned `detached`). */
  leadsGroup: boolean
  /** Its descendants, its session (Linux) and its group when it leads one. */
  members: TreeMember[]
}

function memberOf(row: ProcRow): TreeMember {
  return {
    pid: row.pid,
    ...(row.pgid === undefined ? {} : { pgid: row.pgid }),
    ...(row.start === undefined ? {} : { start: row.start })
  }
}

/** `pid`'s tree in `table` (see the module comment). Pure. */
export function treeFromTable(
  pid: number,
  leadsGroup: boolean,
  table: readonly ProcRow[],
  platform: NodeJS.Platform = process.platform
): TreeSnapshot {
  const byPid = new Map(table.map((row) => [row.pid, row]))
  const members = new Map<number, TreeMember>()
  const add = (row: ProcRow | undefined, memberPid: number): void => {
    if (memberPid === pid || members.has(memberPid)) return
    members.set(memberPid, row ? memberOf(row) : { pid: memberPid })
  }
  for (const child of descendantsOf(pid, table)) add(byPid.get(child), child)
  for (const row of table) {
    if (platform === 'linux' && row.sid === pid) add(row, row.pid)
    if (leadsGroup && row.pgid === pid) add(row, row.pid)
  }
  return { pid, leadsGroup, members: [...members.values()] }
}

/** `later`'s reading of the same agent, plus what only `earlier` saw. */
export function mergeSnapshots(earlier: TreeSnapshot, later: TreeSnapshot): TreeSnapshot {
  const members = new Map(earlier.members.map((member) => [member.pid, member]))
  for (const member of later.members) members.set(member.pid, member)
  return { ...later, members: [...members.values()] }
}

/** Never ClaudeUI, init, or "every process" (`kill(-1)`). */
function sigkill(target: number): void {
  if (!Number.isInteger(target) || Math.abs(target) <= 1 || Math.abs(target) === process.pid) return
  try {
    process.kill(target, 'SIGKILL')
  } catch {
    /* already gone, or not ours to signal */
  }
}

/**
 * SIGKILL what of `snapshot` `table` (read just now) proves to be the same processes. Pure but for
 * the signals.
 *
 * - The agent, and its group when it leads one, only while `agentAlive` (ClaudeUI's own child, not
 *   reaped yet: its pid is still its own).
 * - Each member whose pid shows the same start time now (no start time on either side: no kill),
 *   and the group it is in now (a group id is not reused while a member lives), never ClaudeUI's
 *   own group.
 */
export function killVerified(
  snapshot: TreeSnapshot,
  agentAlive: boolean,
  table: readonly ProcRow[]
): void {
  const now = new Map(table.map((row) => [row.pid, row]))
  const ownGroup = now.get(process.pid)?.pgid
  const groups = new Set<number>()
  if (agentAlive && snapshot.leadsGroup) groups.add(snapshot.pid)
  const verified: number[] = []
  for (const member of snapshot.members) {
    const row = now.get(member.pid)
    if (!row || member.start === undefined || row.start !== member.start) continue
    verified.push(member.pid)
    if (row.pgid !== undefined) groups.add(row.pgid)
  }
  for (const group of groups) {
    if (group !== ownGroup) sigkill(-group)
  }
  if (agentAlive) sigkill(snapshot.pid)
  for (const pid of verified) sigkill(pid)
  // The caller has settled the agent (killed now, or exited): no exit hook may signal its pid.
  stopped.delete(snapshot.pid)
}

/**
 * Agents this process has SIGSTOPped and not yet settled through {@link killVerified} (R2-2): if
 * ClaudeUI exits in between (a quit during the kill-time read), they are SIGKILLed on the way out,
 * never left stopped (a detached agy's group is orphaned from the start, so no SIGCONT would
 * come). Still our unreaped children then, so the pids are theirs.
 */
const stopped = new Set<number>()
let exitHookInstalled = false

function killStoppedOnExit(): void {
  for (const pid of stopped) sigkill(pid)
  stopped.clear()
}

/** Stop `pid` where it is (SIGSTOP): it forks and exits no more while its tree is read. */
export function stopProcess(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', killStoppedOnExit)
  }
  try {
    process.kill(pid, 'SIGSTOP')
    stopped.add(pid)
  } catch {
    /* gone */
  }
}

/** Test seam: the agents stopped and not settled yet. */
export function stoppedAgentsForTests(): number[] {
  return [...stopped]
}

/** The pids to kill for `pid` (descendants and, on Linux, its session), read now. */
export function treePids(pid: number, sources: ProcessSources = hostSources): number[] {
  return treeFromTable(pid, false, processTable(sources), sources.platform).members.map(
    (member) => member.pid
  )
}

/** `pid`'s tree read now, synchronously. */
export function snapshotTree(
  pid: number,
  leadsGroup: boolean,
  sources: ProcessSources = hostSources
): TreeSnapshot {
  return treeFromTable(pid, leadsGroup, processTable(sources), sources.platform)
}

/** {@link killVerified} against the table read now, synchronously. */
export function killSnapshot(
  snapshot: TreeSnapshot,
  agentAlive: boolean,
  sources: ProcessSources = hostSources
): void {
  killVerified(snapshot, agentAlive, processTable(sources))
}

/**
 * SIGKILL `pid`, its process group when it leads one, and its tree, read now (one table read: the
 * reading and its verification are the same), synchronously.
 */
export function killTreeNow(
  pid: number,
  leadsGroup: boolean,
  sources: ProcessSources = hostSources
): void {
  const table = processTable(sources)
  killVerified(treeFromTable(pid, leadsGroup, table, sources.platform), true, table)
}
