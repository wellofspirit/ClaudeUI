/**
 * `agy conversations clean`, as Antigravity's delete runs it (ADR-025; S6 spec §4 with the design
 * review's M2, M3, m1, m2, m10): the runner, the parser of its table, the "who else has this file
 * open" check, and the private HOME that points it at an overridden data folder.
 *
 * The runner. `withLaunch` composes the argv (a managed copy's `AGY_CLI_DISABLE_AUTO_UPDATE=true`
 * rides along), then ClaudeUI's own keys are laid over the result, last: `HOME` (only under the
 * override), `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `NO_COLOR=1` always, and no `ANTIGRAVITY_*` key
 * (m4). The argv is always `conversations clean --dry-run|--yes <one id>`: never batched (one
 * unknown id fails a whole batch, P-D6), never without `--yes` for a delete (agy then refuses, exit
 * 1), and the id is an exact uuid (`clean` accepts unique prefixes, P-D5). No shell, stdin ignored,
 * cwd neutral, its own process group, a 60 s bound; on expiry the tree is SIGKILLed and the runner
 * waits (bounded) for the process to close before it answers, so a serialised caller never
 * overlaps two runs (m10). stdout and stderr are kept apart, each up to 1 MB, ANSI stripped (M2).
 *
 * `clean` takes no `--gemini-dir` (P-D1). Under ClaudeUI's data-folder override it runs with
 * `HOME=<private dir>` (and `USERPROFILE`, which is what agy reads on Windows) whose `.gemini` is a link to that folder (P-D1c, caps 135/136; M3): made
 * per call with `mkdtemp` under `~/.claude/ui/agy-clean-home` (0700), checked to resolve to the
 * folder before agy starts, and taken apart afterwards by unlinking the link FIRST (never
 * traversing it) and only then removing the rest link-safely; a crash's leftovers are swept at boot
 * and before each delete. The `XDG_*` data folders are unset there too. Without the override agy
 * reads the real `$HOME/.gemini`; the runner refuses to start when that is not the snapshot's
 * folder.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { HarnessLaunch } from '../../shared/harness-types'
import { killTreeNow } from '../acp/kill-tree'
import { withLaunch } from '../harness/launch'
import { logger } from '../services/logger'
import { errorCode, removeTreeLinkSafe } from '../services/worktree-fs'
import { isAgyConversationId } from './agy-ids'
import { withoutAgyEnv } from './agy-data-dirs'

const LOG = 'AgyConversationsCli'

/** One `clean` run's bound (S6 spec §4.1). */
export const AGY_CLEAN_TIMEOUT_MS = 60_000
/** After a kill, how long the runner waits for the process to close before it answers (m10). */
export const AGY_CLEAN_CLOSE_WAIT_MS = 10_000
/** Each of stdout and stderr is kept up to this many bytes (M2: a large swarm's table fits). */
export const AGY_CLEAN_OUTPUT_CAP = 1024 * 1024

export type AgyCleanMode = 'dry-run' | 'yes'

/** What a bounded process run produced. */
export interface BoundedRun {
  /** The exit code; null when it was killed by a signal, or never ran. */
  code: number | null
  signal: NodeJS.Signals | null
  /** ANSI stripped, `\r` dropped, at most {@link AGY_CLEAN_OUTPUT_CAP} bytes each. */
  stdout: string
  stderr: string
  /** stdout or stderr went past the cap: the text is cut short. */
  truncated: boolean
  /** The bound expired and the tree was killed. */
  timedOut: boolean
  /** The process closed before the run answered (false only when a kill's close never came). */
  closed: boolean
  /** Settles once the process has closed (already settled when {@link closed}). */
  done: Promise<void>
  /** It could not be started, or errored (the message). */
  error?: string
}

export interface BoundedRunDeps {
  spawnFn?: typeof spawn
  timeoutMs?: number
  closeWaitMs?: number
  /** SIGKILL the run's process tree (default: its group, descendants, and itself). */
  killTree?: (child: ChildProcess) => void
  platform?: NodeJS.Platform
}

// eslint-disable-next-line no-control-regex -- terminal escapes (CSI and OSC sequences)
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '').replace(/\r/g, '')
}

function defaultKillTree(child: ChildProcess, platform: NodeJS.Platform): void {
  if (child.pid === undefined) return
  if (platform === 'win32') child.kill('SIGKILL')
  else killTreeNow(child.pid, true)
}

/**
 * Run `command` with `args` (no shell, stdin ignored, its own process group on POSIX), keeping
 * stdout and stderr apart and capped. Never rejects.
 */
export function runBounded(
  command: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
  deps: BoundedRunDeps = {}
): Promise<BoundedRun> {
  const platform = deps.platform ?? process.platform
  const timeoutMs = deps.timeoutMs ?? AGY_CLEAN_TIMEOUT_MS
  const closeWaitMs = deps.closeWaitMs ?? AGY_CLEAN_CLOSE_WAIT_MS
  const killTree = deps.killTree ?? ((child: ChildProcess) => defaultKillTree(child, platform))
  let markDone!: () => void
  const done = new Promise<void>((resolve) => {
    markDone = resolve
  })
  return new Promise<BoundedRun>((resolve) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let truncated = false
    let timedOut = false
    let settled = false
    let closeTimer: NodeJS.Timeout | undefined
    let child: ChildProcess | undefined
    // On expiry: SIGKILL the tree, then answer once it has closed, or at the close bound (m10).
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (child) killTree(child)
      } catch {
        /* already gone */
      }
      closeTimer = setTimeout(() => finish({ closed: false }), closeWaitMs)
    }, timeoutMs)
    const text = (chunks: Buffer[]): string => stripAnsi(Buffer.concat(chunks).toString('utf8'))
    const finish = (result: {
      code?: number | null
      signal?: NodeJS.Signals | null
      closed: boolean
      error?: string
    }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(closeTimer)
      resolve({
        code: result.code ?? null,
        signal: result.signal ?? null,
        stdout: text(out),
        stderr: text(err),
        truncated,
        timedOut,
        closed: result.closed,
        done,
        ...(result.error !== undefined ? { error: result.error } : {})
      })
    }

    let proc: ChildProcess
    try {
      proc = child = (deps.spawnFn ?? spawn)(command, [...args], {
        cwd: opts.cwd,
        env: opts.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(platform !== 'win32' ? { detached: true } : {})
      })
    } catch (e) {
      markDone()
      finish({ closed: true, error: e instanceof Error ? e.message : String(e) })
      return
    }

    const collect =
      (chunks: Buffer[], which: 'out' | 'err') =>
      (chunk: Buffer | string): void => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        const used = which === 'out' ? outBytes : errBytes
        const room = AGY_CLEAN_OUTPUT_CAP - used
        if (room <= 0) {
          truncated = true
          return
        }
        const kept = buf.length > room ? buf.subarray(0, room) : buf
        if (kept.length < buf.length) truncated = true
        chunks.push(kept)
        if (which === 'out') outBytes += kept.length
        else errBytes += kept.length
      }
    proc.stdout?.on('data', collect(out, 'out'))
    proc.stderr?.on('data', collect(err, 'err'))
    proc.on('error', (e: Error) => {
      // A spawn failure (no pid) may never be followed by 'close'.
      if (proc.pid === undefined) {
        markDone()
        finish({ closed: true, error: e.message })
      }
    })
    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      markDone()
      finish({ code, signal, closed: true })
    })
  })
}

// ---------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------

/** Where `clean` must look: the delete's one data snapshot. */
export interface AgyCleanTarget {
  /** The snapshot's gemini dir; agy must resolve exactly this one. */
  geminiDir: string
  /** Under the override: the private HOME whose `.gemini` links to {@link geminiDir}. */
  home?: string
}

/** Refused before anything ran: agy would have looked at another data folder, or a bad id. */
export class AgyCleanRefusal extends Error {}

export function agyCleanArgs(id: string, mode: AgyCleanMode): string[] {
  if (!isAgyConversationId(id)) {
    throw new AgyCleanRefusal(`not an Antigravity conversation id: ${JSON.stringify(id)}`)
  }
  return ['conversations', 'clean', mode === 'dry-run' ? '--dry-run' : '--yes', id]
}

/**
 * The spawn of `agy conversations clean --<mode> <id>`. ClaudeUI's keys are laid over whatever
 * the launch added, so a launch that carries `HOME` (or an `ANTIGRAVITY_*` key) cannot point agy
 * elsewhere. Throws {@link AgyCleanRefusal} when, with no private HOME, `$HOME/.gemini` is not the
 * snapshot's gemini dir.
 */
export function agyCleanSpawnSpec(
  launch: HarnessLaunch,
  id: string,
  mode: AgyCleanMode,
  target: AgyCleanTarget,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const win32 = platform === 'win32'
  const own: NodeJS.ProcessEnv = {
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    NO_COLOR: '1',
    // agy on Windows finds its home through USERPROFILE (Go's os.UserHomeDir), not HOME.
    ...(target.home !== undefined
      ? win32
        ? { HOME: target.home, USERPROFILE: target.home }
        : { HOME: target.home }
      : {})
  }
  const composed = withLaunch(
    launch,
    agyCleanArgs(id, mode),
    withoutAgyEnv({ ...base, ...own }, platform)
  )
  const env = withoutAgyEnv({ ...(composed.env ?? base), ...own }, platform)
  if (target.home !== undefined) {
    // Under the private HOME agy must find its data nowhere else (review: XDG on Linux).
    for (const key of XDG_DATA_KEYS) delete env[key]
    if (win32) {
      // Windows names are case-insensitive: a differently cased copy would shadow ours.
      for (const key of Object.keys(env)) {
        if (!(key in own) && /^(home|userprofile)$/i.test(key)) delete env[key]
      }
    }
  } else {
    const homeKey = win32 ? /^userprofile$/i : /^HOME$/
    const home = env[Object.keys(env).find((k) => homeKey.test(k)) ?? '']
    const wanted = home ? (win32 ? path.win32 : path).join(home, '.gemini') : undefined
    const same = (a: string, b: string): boolean =>
      win32 ? a.toLowerCase() === b.toLowerCase() : a === b
    if (!wanted || !same(wanted, target.geminiDir)) {
      throw new AgyCleanRefusal(
        `agy would read ${wanted ?? 'no home folder'}, not ${target.geminiDir}`
      )
    }
  }
  return { command: composed.command, args: composed.args, env }
}

/** The XDG folders an agy on Linux could resolve data through, unset under the private HOME. */
const XDG_DATA_KEYS = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']

export interface AgyCleanRunDeps extends BoundedRunDeps {
  baseEnv?: NodeJS.ProcessEnv
}

/** Run `agy conversations clean --<mode> <id>` (see the module comment). Never rejects. */
export async function runAgyClean(
  launch: HarnessLaunch,
  id: string,
  mode: AgyCleanMode,
  target: AgyCleanTarget,
  opts: { cwd: string },
  deps: AgyCleanRunDeps = {}
): Promise<BoundedRun> {
  let spec: ReturnType<typeof agyCleanSpawnSpec>
  try {
    spec = agyCleanSpawnSpec(launch, id, mode, target, deps.baseEnv, deps.platform)
  } catch (err) {
    return {
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      timedOut: false,
      closed: true,
      done: Promise.resolve(),
      error: err instanceof Error ? err.message : String(err)
    }
  }
  return runBounded(spec.command, spec.args, { cwd: opts.cwd, env: spec.env }, deps)
}

// ---------------------------------------------------------------------------
// The output (caps 135, 138, 141, 142, 144, 155, 161)
// ---------------------------------------------------------------------------
//
//   Matched 1 main conversation(s) and 1 subagent(s) to delete (1.2 MB on disk):
//     ID                                       SIZE      MODIFIED    ROLE      TITLE
//     d70772f8-5e7b-4425-9280-6b25f15e1585     608.0 KB  2026-12-03  main      Delegating … (1.2 MB with subagents)
//     └─ a8075414-9925-4b31-b037-d493c6a8dbbd  672.0 KB  2026-12-03  subagent  (untitled)
//   Deleted 2 conversation(s), reclaimed 1.2 MB.          (or: a blank line, "Dry run only; no changes made.")
//
// With no subagent the header is `Matched 1 conversation(s) to delete (416.0 KB on disk):`.
// Ids are read ONLY from the ID column of rows of exactly this shape (M2): the TITLE column is
// generated from conversation content and may hold a uuid, a `└─`, or a newline.

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const SIZE_DATE = '\\S+(?: \\S+)? {2,}\\d{4}-\\d{2}-\\d{2}'
const HEADER_SUBAGENTS_RE =
  /^Matched (\d+) main conversation\(s\) and (\d+) subagent\(s\) to delete \(.*\):$/
const HEADER_PLAIN_RE = /^Matched (\d+) conversation\(s\) to delete \(.*\):$/
const COLUMNS_RE = /^ {2}ID {2,}SIZE {2,}MODIFIED {2,}ROLE {2,}TITLE$/
const MAIN_ROW_RE = new RegExp(`^ {2}(${UUID}) {2,}${SIZE_DATE} {2,}main {2,}\\S.*$`)
/** A subagent row at any depth (`│  ` or three spaces per level above it), `└─` or `├─`. */
const CHILD_ROW_RE = new RegExp(
  `^ {2}(?:[│ ] {2})*[└├]─ (${UUID}) {2,}${SIZE_DATE} {2,}subagent {2,}\\S.*$`
)
const DRY_RUN_FOOTER = 'Dry run only; no changes made.'
const DELETED_FOOTER_RE = /^Deleted (\d+) conversation\(s\), reclaimed .*\.$/

/** `clean`'s stdout as structure, with nothing trusted yet. */
export interface AgyCleanOutput {
  /** agy's own counts from the first line; null when the first line is not agy's header. */
  header: { mains: number; subagents: number } | null
  /** The ID column of every row of the main shape / the subagent shape, in order. */
  mains: string[]
  children: string[]
  /** The first row, when it has the main shape. */
  firstMain: string | null
  /** Lines between the columns line and the footer that have neither shape. */
  stray: number
  /** The closing line: the dry run's, or the delete's with its count; null when absent or odd. */
  footer: { dryRun: true } | { deleted: number } | null
}

/** Parse `clean`'s stdout (ANSI already stripped by the runner; stripped again here). */
export function parseAgyCleanOutput(stdout: string): AgyCleanOutput {
  const lines = stripAnsi(stdout).split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  const out: AgyCleanOutput = {
    header: null,
    mains: [],
    children: [],
    firstMain: null,
    stray: 0,
    footer: null
  }
  const first = lines[0] ?? ''
  const withSubagents = HEADER_SUBAGENTS_RE.exec(first)
  const plain = HEADER_PLAIN_RE.exec(first)
  if (withSubagents) {
    out.header = { mains: Number(withSubagents[1]), subagents: Number(withSubagents[2]) }
  } else if (plain) {
    out.header = { mains: Number(plain[1]), subagents: 0 }
  }
  let i = 1
  if (!out.header || !COLUMNS_RE.test(lines[i] ?? '')) {
    out.stray = lines.length
    return out
  }
  i++
  let footerAt = lines.length
  const last = lines[lines.length - 1]
  const deleted = DELETED_FOOTER_RE.exec(last)
  if (last === DRY_RUN_FOOTER) {
    out.footer = { dryRun: true }
    footerAt = lines.length - 1
    // agy prints one blank line before the dry run's footer.
    if (footerAt - 1 >= i && lines[footerAt - 1] === '') footerAt--
  } else if (deleted) {
    out.footer = { deleted: Number(deleted[1]) }
    footerAt = lines.length - 1
  }
  for (let row = i; row < footerAt; row++) {
    const line = lines[row]
    const main = MAIN_ROW_RE.exec(line)
    const child = main ? null : CHILD_ROW_RE.exec(line)
    if (main) {
      out.mains.push(main[1])
      if (row === i) out.firstMain = main[1]
    } else if (child) {
      out.children.push(child[1])
    } else {
      out.stray++
    }
  }
  return out
}

/**
 * The preview names `id` as its one main conversation, first, and nothing else as main (M2): a
 * dry run that matched anything else is refused before agy deletes anything.
 */
export function previewNamesOnly(out: AgyCleanOutput, id: string): boolean {
  return (
    out.header !== null &&
    out.header.mains === 1 &&
    out.firstMain === id &&
    out.mains.length === 1 &&
    out.footer !== null &&
    'dryRun' in out.footer
  )
}

/**
 * The subagents agy names for `id`, trusted only when the whole table is exact (M2): one main row
 * (`id`), no stray line, agy's subagent count equal to the rows parsed, no repeat, and the right
 * footer (a delete's `Deleted 1+N`). Null when any of that fails: then no child is named.
 */
export function structuralChildren(
  out: AgyCleanOutput,
  id: string,
  mode: AgyCleanMode
): string[] | null {
  if (!out.header || out.stray !== 0) return null
  if (out.header.mains !== 1 || out.mains.length !== 1 || out.mains[0] !== id) return null
  if (out.firstMain !== id) return null
  if (out.header.subagents !== out.children.length) return null
  if (new Set(out.children).size !== out.children.length || out.children.includes(id)) return null
  if (!out.footer) return null
  if (mode === 'dry-run' && !('dryRun' in out.footer)) return null
  if (
    mode === 'yes' &&
    !('deleted' in out.footer && out.footer.deleted === 1 + out.children.length)
  )
    return null
  return [...out.children]
}

/** `clean` said it has no conversation `id` (P-D6: exit 1, empty stdout, this exact line, m1). */
export function isCleanNotFound(run: BoundedRun, id: string): boolean {
  if (!isAgyConversationId(id)) return false
  return (
    run.code === 1 &&
    run.stdout.trim() === '' &&
    new RegExp(`^Error: conversation "${id}" not found$`, 'm').test(run.stderr)
  )
}

// ---------------------------------------------------------------------------
// Who else has a conversation open (P-D10)
// ---------------------------------------------------------------------------

/**
 * agy makes no lock file; a process holding a conversation is seen only as an open `<id>.db`
 * (cap 170). Its `-wal`/`-shm` sidecars prove nothing: a SIGKILL leaves them.
 */
export type AgyFileHolders =
  | { state: 'held'; pids: number[] }
  | { state: 'free' }
  /** A check exists but gave no answer (lsof failed or timed out, the file unreadable): refuse. */
  | { state: 'failed'; reason: string }
  /** No check is possible here (no lsof, no `/proc`): the residual the ruling accepts. */
  | { state: 'unknown'; reason: string }

export interface FileHoldersDeps {
  platform?: NodeJS.Platform
  /** Where `lsof` may be (the first that exists is run). */
  lsofPaths?: readonly string[]
  procDir?: string
  run?: (command: string, args: readonly string[]) => Promise<BoundedRun>
  /** This process (never counted as a holder). */
  selfPid?: number
}

const LSOF_PATHS = ['/usr/sbin/lsof', '/usr/bin/lsof', '/sbin/lsof', '/bin/lsof'] as const
const LSOF_TIMEOUT_MS = 10_000

/**
 * Which other processes have `file` open: `lsof -t` (macOS always has it); with no `lsof`, on
 * Linux a `/proc/<pid>/fd` scan matching the file's device and inode. `failed` when a check
 * exists but gave no answer; `unknown` only when no check is possible at all.
 */
export async function findFileHolders(
  file: string,
  deps: FileHoldersDeps = {}
): Promise<AgyFileHolders> {
  const platform = deps.platform ?? process.platform
  const selfPid = deps.selfPid ?? process.pid
  let target: fs.Stats
  try {
    target = await fs.promises.stat(file)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { state: 'free' }
    return { state: 'failed', reason: `could not read ${file} (${errorCode(err)})` }
  }
  const lsof = (deps.lsofPaths ?? LSOF_PATHS).find((p) => fs.existsSync(p))
  if (lsof) {
    const run =
      deps.run ??
      ((command: string, args: readonly string[]) =>
        runBounded(
          command,
          args,
          { cwd: path.dirname(file), env: { ...process.env, LC_ALL: 'C' } },
          { timeoutMs: LSOF_TIMEOUT_MS }
        ))
    const res = await run(lsof, ['-t', '--', file])
    const lines = res.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    const pids = lines.map(Number)
    if (!res.error && !res.timedOut && pids.every((n) => Number.isInteger(n) && n > 0)) {
      const others = pids.filter((p) => p !== selfPid)
      if (others.length > 0) return { state: 'held', pids: others }
      // `lsof -t` answers 1 with no output when nothing has the file open (and is quiet: -t
      // implies -w); anything on stderr then is a failure, not an answer.
      if ((res.code === 0 || res.code === 1) && res.stderr.trim() === '') return { state: 'free' }
    }
    // An lsof that ran and gave no answer is not "no check possible" (review mi3).
    const why = res.timedOut
      ? 'timed out'
      : res.error || res.stderr.trim().split('\n')[0] || `exit ${res.code}`
    return { state: 'failed', reason: `lsof gave no answer (${why})` }
  }
  if (platform === 'linux') {
    const scan = await scanProcFds(deps.procDir ?? '/proc', target, selfPid)
    if (scan) return scan
  }
  return { state: 'unknown', reason: 'no lsof and no /proc' }
}

/** Linux: every readable `/proc/<pid>/fd/<n>` that is `target`. Undefined when `/proc` is unreadable. */
async function scanProcFds(
  procDir: string,
  target: fs.Stats,
  selfPid: number
): Promise<AgyFileHolders | undefined> {
  let entries: string[]
  try {
    entries = await fs.promises.readdir(procDir)
  } catch {
    return undefined
  }
  const held: number[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry) || Number(entry) === selfPid) continue
    let fds: string[]
    try {
      fds = await fs.promises.readdir(path.join(procDir, entry, 'fd'))
    } catch {
      continue // gone, or another user's
    }
    const hits = await Promise.all(
      fds.map(async (fd) => {
        try {
          const st = await fs.promises.stat(path.join(procDir, entry, 'fd', fd))
          return st.dev === target.dev && st.ino === target.ino
        } catch {
          return false
        }
      })
    )
    if (hits.some(Boolean)) held.push(Number(entry))
  }
  return held.length > 0 ? { state: 'held', pids: held } : { state: 'free' }
}

// ---------------------------------------------------------------------------
// The private HOME (M3)
// ---------------------------------------------------------------------------

/** `~/.claude/ui/agy-clean-home`: ClaudeUI's own, 0700. */
export function defaultAgyCleanHomeBase(): string {
  return path.join(homedir(), '.claude', 'ui', 'agy-clean-home')
}

export interface AgyCleanHome {
  /** The private HOME: it holds only `.gemini`, a link to the data folder. */
  home: string
  /** Unlink `.gemini` first, then remove the rest link-safely. Never throws. */
  dispose(): Promise<void>
}

const HOME_LINK = '.gemini'
const HOME_PREFIX = 'h-'
/**
 * A private HOME older than this is a crash's leftover (a delete takes minutes at most); a younger
 * one may be another ClaudeUI host's delete in flight (the desktop beside `claudeui-server`).
 */
export const AGY_CLEAN_HOME_STALE_MS = 30 * 60_000

/**
 * Remove the private HOMEs a crash left under `base` (review mi4): each still holds `.gemini`, a
 * link to the user's whole agy store. Per stale `h-*` folder: `lstat` its `.gemini` and unlink it
 * when it is a link (never traversed), then a plain `rmdir` (never recursive). Anything else is
 * logged and left. Run at boot and before each delete. Never throws.
 */
export async function sweepStaleAgyCleanHomes(
  base: string = defaultAgyCleanHomeBase(),
  opts: { staleMs?: number; now?: number } = {}
): Promise<void> {
  const staleMs = opts.staleMs ?? AGY_CLEAN_HOME_STALE_MS
  const now = opts.now ?? Date.now()
  let names: string[]
  try {
    const st = await fs.promises.lstat(base)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      logger.warn(LOG, `${base} is not a real directory: not swept`)
      return
    }
    names = await fs.promises.readdir(base)
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') logger.warn(LOG, `could not sweep ${base} (${errorCode(err)})`)
    return
  }
  for (const name of names) {
    const entry = path.join(base, name)
    try {
      const st = await fs.promises.lstat(entry)
      if (!name.startsWith(HOME_PREFIX) || st.isSymbolicLink() || !st.isDirectory()) {
        logger.warn(LOG, `${entry} is not a private HOME of ClaudeUI's: left`)
        continue
      }
      if (now - st.mtimeMs < staleMs) continue
      const link = path.join(entry, HOME_LINK)
      try {
        const lst = await fs.promises.lstat(link)
        if (!lst.isSymbolicLink()) {
          logger.warn(LOG, `${link} is not a link: ${entry} left`)
          continue
        }
        await fs.promises.unlink(link)
      } catch (err) {
        if (errorCode(err) !== 'ENOENT') throw err
      }
      await fs.promises.rmdir(entry)
      logger.info(LOG, `removed a private HOME a delete left behind: ${entry}`)
    } catch (err) {
      logger.warn(LOG, `${entry} left (${errorCode(err)})`)
    }
  }
}

/**
 * A fresh private HOME for one delete, whose `.gemini` links to `geminiDir` (the delete's own
 * snapshot). Throws when it cannot be made or does not resolve to `geminiDir`.
 */
export async function openAgyCleanHome(
  geminiDir: string,
  base: string = defaultAgyCleanHomeBase()
): Promise<AgyCleanHome> {
  await fs.promises.mkdir(base, { recursive: true, mode: 0o700 })
  const st = await fs.promises.lstat(base)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${base} is not a real directory`)
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${base} belongs to another user`)
  }
  if ((st.mode & 0o077) !== 0) await fs.promises.chmod(base, 0o700)
  const home = await fs.promises.mkdtemp(path.join(base, 'h-'))
  const link = path.join(home, HOME_LINK)
  const handle: AgyCleanHome = { home, dispose: () => disposeCleanHome(home) }
  try {
    try {
      await fs.promises.symlink(geminiDir, link, 'dir')
    } catch (err) {
      // Windows: a directory symlink needs Developer Mode or admin; a junction needs neither.
      if (process.platform !== 'win32' || errorCode(err) !== 'EPERM') throw err
      await fs.promises.symlink(geminiDir, link, 'junction')
    }
    const [resolved, wanted] = await Promise.all([
      fs.promises.realpath(link),
      fs.promises.realpath(geminiDir)
    ])
    if (resolved !== wanted) throw new Error(`${link} resolves to ${resolved}, not ${wanted}`)
  } catch (err) {
    await handle.dispose()
    throw err
  }
  return handle
}

async function disposeCleanHome(home: string): Promise<void> {
  const link = path.join(home, HOME_LINK)
  try {
    const st = await fs.promises.lstat(link)
    if (!st.isSymbolicLink()) {
      logger.warn(LOG, `${link} is no longer a link: left in place, nothing under it removed`)
      return
    }
    await fs.promises.unlink(link)
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      logger.warn(LOG, `could not unlink ${link} (${errorCode(err)}): ${home} left in place`)
      return
    }
  }
  try {
    const rest = await fs.promises.readdir(home)
    // agy wrote under HOME itself: a bump-checklist signal (it wrote nothing there in 1.5.22).
    if (rest.length > 0) logger.warn(LOG, `agy left ${rest.join(', ')} in its private HOME`)
  } catch {
    /* removed below, or reported by the removal */
  }
  const removal = await removeTreeLinkSafe(home)
  if (!removal.removed) {
    logger.warn(
      LOG,
      `could not remove ${home}: ${removal.failures.map((f) => `${f.path} (${f.code})`).join(', ')}`
    )
  }
}
