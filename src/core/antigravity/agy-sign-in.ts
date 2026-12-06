/**
 * Antigravity sign-in: ClaudeUI runs agy's own `agy acp --login` in the background and relays the
 * one-time code the user pastes (S7 Part A, owner ruling 2026-12-04; ADR-124). ClaudeUI never
 * stores, logs or forwards that code anywhere but agy's stdin, and never reads what agy stores (its
 * sign-in lives in the system keyring).
 *
 * What agy does (protocol findings, "S7 sign-in probe", captures 175–176): `agy acp
 * [--gemini-dir <d>] --login` needs no TTY and shows no menu. Within ~65 ms stdout reads
 * `Open this link in a browser to log in with Google:`, a blank line, the URL indented by two
 * spaces (`https://accounts.google.com/o/oauth2/auth?…`, redirecting to Google's hosted
 * `antigravity.google/oauth-callback` page, which shows the code), then `Then paste the
 * authorization code, or the full URL of the page you land on, and press Enter:`. It waits on
 * stdin; EOF exits 1 (`login cancelled: no authorization code was entered`); a signal kills it.
 * Unverified: the success text and the invalid-code path. So exit 0 is success and any other exit
 * is a failure whose reason is agy's last output line.
 *
 * The flow, one at a time:
 *  - `start()`: spawn (argv, no shell, three pipes, its own process group, a neutral cwd, the
 *    environment without `ANTIGRAVITY_*`, `withLaunch` so a managed copy keeps
 *    `AGY_CLI_DISABLE_AUTO_UPDATE=true`, `--gemini-dir` under ClaudeUI's override). The argv is
 *    `acp --disable-telemetry [--gemini-dir d]` plus the args agy advertises for its
 *    `terminal`-type method (`terminal-login`, `["--login"]`) when they are known and safe, else
 *    `--login`. The URL is accepted only as `https://accounts.google.com/…`; anything else ends the
 *    flow and is never handed out. Each flow has an id (`flowId`, minted at the spawn) that
 *    submit, cancel and status must name, so one client can neither answer nor end a flow it was
 *    not given, and a stale paste fails cleanly. A start while one waits for its code answers that
 *    flow (never kills it); a start while a code is being checked is refused.
 *  - `submit(code, flowId)`: one trimmed line, at most {@link AGY_SIGN_IN_CODE_MAX} characters, written
 *    with `\n` once, then stdin is closed (agy cannot ask twice). It waits up to
 *    {@link AGY_SIGN_IN_SUBMIT_WAIT_MS} for the outcome (a keychain prompt can take longer: the
 *    caller polls `status()`; the web transport refuses an invoke past 30 s).
 *  - exit 0: the re-check (`afterSignIn`: the auxiliary agy is ended, the believed answer
 *    forgotten, the sign-in probed; S6's resolution signal emits `provider:auth-resolved` on a
 *    signed-out → signed-in change; signed in, the catalog and the list are asked again).
 *  - `cancel(flowId)`: stdin EOF, then after {@link AGY_SIGN_IN_CANCEL_GRACE_MS} the process tree
 *    is killed (`kill-tree.ts`). Not once the code was sent: agy is finishing (it may be writing
 *    the keyring), so it is left to exit; the whole flow is bounded at {@link AGY_SIGN_IN_MAX_MS}.
 *  - Quit (`prepareQuit`, then `stop`, from core stop): a flow waiting for its code gets stdin EOF;
 *    a finishing one gets a bounded wait ({@link AGY_SIGN_IN_QUIT_WAIT_MS}) to exit first.
 *
 * The code never reaches a log line or an error message: nothing logs agy's output, and every
 * output line surfaced as a failure reason has the submitted text (and the `code` inside a pasted
 * URL, raw and URL-encoded) replaced first.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { HarnessLaunch } from '../../shared/harness-types'
import { killTreeNow } from '../acp/kill-tree'
import { withLaunch } from '../harness/launch'
import { logger } from '../services/logger'
import { PERSISTED_SESSIONS_DIR } from '../services/persisted-sessions-dir'
import { refreshAgySessionList } from '../services/antigravity-session-list'
import { agyAuxHost } from './agy-aux'
import { stripAnsi } from './agy-conversations-cli'
import { agyDataDirs, withoutAgyEnv, type AgyDataDirs } from './agy-data-dirs'
import { locateAgy, type AgyLocation } from './agy-locate'
import {
  agyAuthMethods,
  probeAgyAccount,
  type AgyAuthMethodInfo,
  type AgyProbeResult
} from './agy-probe'
import { AGY_ACP_ARGS } from './agy-session-config'
import { discoverAgyModels, recheckAgyModels } from './model-discovery'

const LOG = 'AgySignIn'

/** The whole flow's bound: past it the process tree is killed (owner brief: 10 minutes). */
export const AGY_SIGN_IN_MAX_MS = 10 * 60_000
/** How long `start()` waits for agy's sign-in link (agy prints it within ~65 ms). */
export const AGY_SIGN_IN_URL_WAIT_MS = 15_000
/** How long `submit()` waits for the outcome before answering "still checking". */
export const AGY_SIGN_IN_SUBMIT_WAIT_MS = 20_000
/** After a cancel's EOF, how long agy has to exit before its tree is killed. */
export const AGY_SIGN_IN_CANCEL_GRACE_MS = 2_000
/** The longest text relayed: a code, or the landing page's whole address. */
export const AGY_SIGN_IN_CODE_MAX = 4096
/** The longest failure reason surfaced. */
const REASON_MAX = 300
/** Each output stream is kept up to this many bytes (agy prints a few hundred). */
const OUTPUT_CAP = 64 * 1024

/** The only host agy's sign-in link may point at. */
export const AGY_SIGN_IN_HOST = 'accounts.google.com'
/** The flag agy's `--help` names, used when no advertised method says otherwise. */
export const AGY_LOGIN_ARGS: readonly string[] = ['--login']

/** At quit, how long a flow that is finishing (or ending on EOF) may take to exit. */
export const AGY_SIGN_IN_QUIT_WAIT_MS = 5_000

/** Where a flow is. `url` only while agy waits for its code. */
export type AgySignInPhase =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'awaiting-code'; url: string }
  | { phase: 'verifying' }
  | { phase: 'succeeded' }
  | { phase: 'failed'; error: string }

/** A flow's state, with the id of the flow it describes (absent: no flow was ever spawned). */
export type AgySignInState = AgySignInPhase & { flowId?: string }

/** The answer for a flow id that is not the current flow. */
export const AGY_SIGN_IN_ENDED = 'This sign-in has ended or was replaced. Start again.'

/** A refusal that leaves the flow as it was (bad input, wrong moment). Never carries the code. */
export class AgySignInRefusal extends Error {}

export interface AgySignInDeps {
  locate?: () => AgyLocation | null
  dataDirs?: () => AgyDataDirs
  authMethods?: () => AgyAuthMethodInfo[]
  /** The re-check after agy exited 0: the sign-in as agy now answers it. */
  afterSignIn?: () => Promise<AgyProbeResult>
  spawnFn?: typeof spawn
  /** SIGKILL the run's tree (default: its group, descendants and itself). */
  killTree?: (child: ChildProcess) => void
  cwd?: string
  baseEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  maxMs?: number
  urlWaitMs?: number
  submitWaitMs?: number
  cancelGraceMs?: number
}

/**
 * The login args from agy's advertised `terminal` method: 1–4 flags, none naming the data folder
 * (ClaudeUI owns `--gemini-dir`/`--app-data-dir`). Anything else, or nothing advertised: `--login`.
 */
export function agyLoginArgs(methods: readonly AgyAuthMethodInfo[]): string[] {
  const method = methods.find((m) => m.type === 'terminal' && Array.isArray(m.args))
  const args = method?.args
  if (
    args &&
    args.length >= 1 &&
    args.length <= 4 &&
    args.every(
      (arg) => /^--[a-z][a-z0-9-]*$/.test(arg) && arg !== '--gemini-dir' && arg !== '--app-data-dir'
    )
  ) {
    return [...args]
  }
  return [...AGY_LOGIN_ARGS]
}

/** `text` as a sign-in link ClaudeUI may hand out: `https://accounts.google.com/…` only. */
export function trustedSignInUrl(text: string): string | null {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== AGY_SIGN_IN_HOST) return null
  if (url.username !== '' || url.password !== '' || url.port !== '') return null
  return url.toString()
}

/** The first line of agy's output that is a URL and nothing else (complete lines only). */
export function findSignInUrlLine(lines: readonly string[]): string | null {
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed
  }
  return null
}

/** Why `value` cannot be relayed (null when it can). The message never quotes the value. */
export function codeProblem(value: string): string | null {
  if (value === '') return 'Paste the code the sign-in page shows.'
  if (value.length > AGY_SIGN_IN_CODE_MAX) return 'That is too long to be a sign-in code.'
  // eslint-disable-next-line no-control-regex -- one line, no control characters
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return 'Paste the code, or the address of the page you landed on, on one line.'
  }
  return null
}

/** What to scrub from anything surfaced after `value` was relayed: it, and a pasted URL's code. */
export function secretsOf(value: string): string[] {
  const found = new Set<string>([value])
  try {
    const code = new URL(value).searchParams.get('code')
    if (code) found.add(code)
  } catch {
    /* a bare code */
  }
  for (const secret of [...found]) {
    const encoded = encodeURIComponent(secret)
    found.add(encoded)
    found.add(encoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()))
  }
  // Longest first, so a code inside the pasted URL is not left half-replaced.
  return [...found].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length)
}

/** `text` with every secret replaced. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text
  for (const secret of secrets) out = out.split(secret).join('[redacted]')
  return out
}

/** agy's own prompt lines: never a reason. */
const PROMPT_LINE_RES = [
  /^Open this link in a browser/i,
  /^Then paste the authorization code/i,
  /^login cancelled:/i
]

/**
 * The reason a failed run gives: agy's last meaningful output line (not a prompt, not a URL),
 * else its last non-URL line, else the exit status. Secrets redacted, capped.
 */
export function failureReason(
  lines: readonly string[],
  secrets: readonly string[],
  exit: { code: number | null; signal: NodeJS.Signals | null }
): string {
  const kept = lines.map((line) => line.trim()).filter((l) => l !== '' && !/^https?:\/\//i.test(l))
  const meaningful = kept.filter((l) => !PROMPT_LINE_RES.some((re) => re.test(l)))
  const last = meaningful.at(-1) ?? kept.at(-1)
  let text: string
  if (last) text = redact(last, secrets)
  else if (exit.signal) text = `Antigravity was stopped (${exit.signal}).`
  else text = `Antigravity exited with code ${exit.code ?? 'unknown'}.`
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1)}…` : text
}

/**
 * The spawn of `agy acp … <login args>`: `withLaunch` (a managed copy's
 * `AGY_CLI_DISABLE_AUTO_UPDATE=true` rides along), `NO_COLOR=1`, and no `ANTIGRAVITY_*` key, laid
 * last so a launch cannot re-add one.
 */
export function agySignInSpawnSpec(
  launch: HarnessLaunch,
  args: readonly string[],
  base: NodeJS.ProcessEnv = process.env
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const own: NodeJS.ProcessEnv = { NO_COLOR: '1' }
  const composed = withLaunch(launch, args, withoutAgyEnv({ ...base, ...own }))
  const env = withoutAgyEnv({ ...(composed.env ?? base), ...own })
  return { command: composed.command, args: composed.args, env }
}

/** The re-check after agy exited 0 (see the module comment). */
async function defaultAfterSignIn(): Promise<AgyProbeResult> {
  // A reader started before the sign-in may answer from what it read then.
  await agyAuxHost.dispose().catch(() => {})
  recheckAgyModels()
  const result = await probeAgyAccount()
  if (result.kind === 'ok') {
    void discoverAgyModels().catch(() => {})
    void refreshAgySessionList('explicit').catch(() => {})
  }
  return result
}

function defaultKillTree(child: ChildProcess, platform: NodeJS.Platform): void {
  if (child.pid === undefined) return
  if (platform === 'win32') child.kill('SIGKILL')
  else killTreeNow(child.pid, true)
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

interface Exit {
  code: number | null
  signal: NodeJS.Signals | null
}

/** One agy process and what it printed. */
interface Run {
  child: ChildProcess
  /** Complete output lines, stdout and stderr interleaved as they came, ANSI stripped. */
  lines: string[]
  partial: { out: string; err: string }
  bytes: { out: number; err: number }
  /** Set once the code was written: what to scrub from a reason. */
  secrets: string[]
  /** Settles when the process has closed. */
  closed: Promise<Exit>
  /** Settles when the run's outcome is final (after the re-check on a success). */
  settled: Promise<void>
  urlSeen: (url: string | null) => void
  urlFound: Promise<string | null>
  maxTimer?: NodeJS.Timeout
  cancelled: boolean
  timedOut: boolean
  exited: boolean
}

export class AgySignIn {
  private state: AgySignInPhase = { phase: 'idle' }
  /** The flow {@link state} describes. */
  private flowId: string | null = null
  private run: Run | null = null
  private starting: Promise<AgySignInState> | null = null

  constructor(private readonly deps: AgySignInDeps = {}) {}

  /**
   * Where the flow is (a copy). With `flowId`, where THAT flow is: one that is not the current
   * flow has ended (it was replaced, or the host forgot it).
   */
  status(flowId?: string | null): AgySignInState {
    if (flowId && flowId !== this.flowId) return { phase: 'failed', error: AGY_SIGN_IN_ENDED }
    return this.flowId ? { ...this.state, flowId: this.flowId } : { ...this.state }
  }

  /**
   * Start agy's sign-in and answer its link (`awaiting-code`), or why not (`failed`). A start while
   * one starts shares it; one waiting for its code answers that flow (it is never killed for
   * another start); one checking a code is refused.
   */
  start(): Promise<AgySignInState> {
    if (this.starting) return this.starting
    if (this.state.phase === 'verifying') {
      return Promise.reject(
        new AgySignInRefusal('An Antigravity sign-in is finishing. Try again in a moment.')
      )
    }
    if (this.run && this.state.phase === 'awaiting-code' && !this.run.exited) {
      return Promise.resolve(this.status())
    }
    const started = this.doStart().finally(() => {
      if (this.starting === started) this.starting = null
    })
    this.starting = started
    return started
  }

  /**
   * Relay `code` (trimmed) to agy once, and answer the outcome, or `verifying` when agy has not
   * answered within the wait. Refuses (throws {@link AgySignInRefusal}) bad input and a flow that
   * is not waiting for a code; the message never quotes the input.
   */
  async submit(code: string, flowId: string | null | undefined): Promise<AgySignInState> {
    const value = typeof code === 'string' ? code.trim() : ''
    const problem = typeof code === 'string' ? codeProblem(value) : 'Paste the code as text.'
    if (problem) throw new AgySignInRefusal(problem)
    if (typeof flowId !== 'string' || flowId === '' || flowId !== this.flowId) {
      throw new AgySignInRefusal(AGY_SIGN_IN_ENDED)
    }
    const run = this.run
    if (!run || this.state.phase !== 'awaiting-code' || run.exited) {
      throw new AgySignInRefusal('No Antigravity sign-in is waiting for a code. Start again.')
    }
    run.secrets = secretsOf(value)
    this.state = { phase: 'verifying' }
    const stdin = run.child.stdin
    try {
      if (!stdin || stdin.destroyed) throw new Error('stdin closed')
      // Once: the line, then EOF, so agy can never read a second one.
      stdin.end(`${value}\n`)
    } catch {
      // The exit handler reports what agy said; the code was not written.
      logger.warn(LOG, 'could not hand the code to Antigravity: its input is closed')
    }
    logger.info(LOG, 'code relayed to Antigravity; waiting for it to finish')
    let timer: NodeJS.Timeout | undefined
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.submitWaitMs ?? AGY_SIGN_IN_SUBMIT_WAIT_MS)
      timer.unref?.()
    })
    try {
      await Promise.race([run.settled, waited])
    } finally {
      clearTimeout(timer)
    }
    return this.status()
  }

  /**
   * Abandon flow `flowId`: EOF, then the tree after the grace. Another flow's id, or no flow, does
   * nothing. A flow whose code was sent is finishing and is left to exit (killing agy mid-write
   * could leave a half-written keyring entry); the flow's own bound still applies. Refuses a
   * missing id.
   */
  async cancel(flowId: string | null | undefined): Promise<void> {
    if (typeof flowId !== 'string' || flowId === '') {
      throw new AgySignInRefusal('Name the sign-in to cancel.')
    }
    const run = this.run
    if (flowId !== this.flowId || !run) return
    if (this.state.phase === 'verifying') {
      logger.info(LOG, 'cancel ignored: Antigravity is finishing the sign-in')
      return
    }
    await this.cancelRun(run)
  }

  /**
   * Quit, the part that may wait (core stop's `prepareStop`, which the host bounds): a flow
   * waiting for its code gets stdin EOF; then, as for a finishing flow, up to `waitMs` for agy to
   * exit. Never rejects.
   */
  async prepareQuit(waitMs = AGY_SIGN_IN_QUIT_WAIT_MS): Promise<void> {
    const run = this.run
    if (!run || run.exited) return
    if (this.state.phase !== 'verifying') this.eof(run, true)
    else logger.info(LOG, 'quit: waiting for Antigravity to finish the sign-in')
    await this.within(run.closed, waitMs)
  }

  /** Quit, synchronous (core stop's `stop`): EOF to a flow still waiting for its code. */
  stop(): void {
    const run = this.run
    if (run && !run.exited && this.state.phase !== 'verifying') this.eof(run, true)
  }

  /** stdin EOF, which agy exits on while it waits for a code (exit 1). */
  private eof(run: Run, cancelled: boolean): void {
    if (cancelled) run.cancelled = true
    try {
      run.child.stdin?.end()
    } catch {
      /* already closed */
    }
  }

  /** `promise`, or `undefined` after `ms`. */
  private async within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms)
      timer.unref?.()
    })
    try {
      return await Promise.race([promise, late])
    } finally {
      clearTimeout(timer)
    }
  }

  private async doStart(): Promise<AgySignInState> {
    // One agy at a time: a run still ending (killed, or exited and settling) goes first.
    if (this.run) await this.run.settled
    const locate = this.deps.locate ?? locateAgy
    const location = locate()
    if (!location) return this.fail('Antigravity is not installed.')
    let dirs: AgyDataDirs
    try {
      dirs = (this.deps.dataDirs ?? agyDataDirs)()
    } catch (err) {
      return this.fail(errorText(err))
    }
    const methods = (this.deps.authMethods ?? agyAuthMethods)()
    const args = [...AGY_ACP_ARGS, ...dirs.geminiDirArgs, ...agyLoginArgs(methods)]
    const spec = agySignInSpawnSpec(location.launch, args, this.deps.baseEnv)
    const platform = this.deps.platform ?? process.platform

    let child: ChildProcess
    try {
      child = (this.deps.spawnFn ?? spawn)(spec.command, spec.args, {
        cwd: this.deps.cwd ?? PERSISTED_SESSIONS_DIR,
        env: spec.env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(platform !== 'win32' ? { detached: true } : {})
      })
    } catch (err) {
      return this.fail(`Antigravity could not start: ${errorText(err)}`)
    }

    const run = this.track(child)
    this.run = run
    this.flowId = randomUUID()
    this.state = { phase: 'starting' }
    logger.info(LOG, `sign-in started (pid ${child.pid ?? 'none'})`)

    const urlWait = this.deps.urlWaitMs ?? AGY_SIGN_IN_URL_WAIT_MS
    let urlTimer: NodeJS.Timeout | undefined
    const noUrl = new Promise<null>((resolve) => {
      urlTimer = setTimeout(() => resolve(null), urlWait)
      urlTimer.unref?.()
    })
    const line = await Promise.race([run.urlFound, noUrl])
    clearTimeout(urlTimer)
    if (this.run !== run) return this.status()
    if (line === null) {
      if (run.exited) {
        await run.settled
        return this.status()
      }
      this.failRun(run, 'Antigravity did not offer a sign-in link.')
      return this.status()
    }
    const url = trustedSignInUrl(line)
    if (!url) {
      let host = 'an unreadable address'
      try {
        host = new URL(line).host || host
      } catch {
        /* unreadable */
      }
      logger.warn(LOG, `refused a sign-in link to ${host}: only ${AGY_SIGN_IN_HOST} is trusted`)
      this.failRun(
        run,
        `Antigravity offered a sign-in link to ${host}, which ClaudeUI does not trust.`
      )
      return this.status()
    }
    if (run.exited) {
      await run.settled
      return this.status()
    }
    this.state = { phase: 'awaiting-code', url }
    return this.status()
  }

  /** Wire a spawned child: output, the URL watch, the bound, the exit. */
  private track(child: ChildProcess): Run {
    let urlSeen!: (url: string | null) => void
    const urlFound = new Promise<string | null>((resolve) => {
      urlSeen = resolve
    })
    let markClosed!: (exit: Exit) => void
    const closed = new Promise<Exit>((resolve) => {
      markClosed = resolve
    })
    let markSettled!: () => void
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve
    })
    const run: Run = {
      child,
      lines: [],
      partial: { out: '', err: '' },
      bytes: { out: 0, err: 0 },
      secrets: [],
      closed,
      settled,
      urlSeen,
      urlFound,
      cancelled: false,
      timedOut: false,
      exited: false
    }

    const collect =
      (which: 'out' | 'err') =>
      (chunk: Buffer | string): void => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        if (run.bytes[which] >= OUTPUT_CAP) return
        run.bytes[which] += Buffer.byteLength(text)
        // Whole lines only: a link (or an escape sequence) split across reads is joined first.
        const joined = run.partial[which] + text
        const parts = joined.split('\n')
        run.partial[which] = parts.pop() ?? ''
        if (parts.length === 0) return
        const lines = parts.map(stripAnsi)
        run.lines.push(...lines)
        if (which === 'out') {
          const url = findSignInUrlLine(lines)
          if (url) run.urlSeen(url)
        }
      }
    // A multi-byte character split across reads decodes whole (a StringDecoder per stream).
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', collect('out'))
    child.stderr?.on('data', collect('err'))
    // A write to an agy that already exited must not crash the host.
    child.stdin?.on('error', () => {})

    run.maxTimer = setTimeout(() => {
      run.timedOut = true
      logger.warn(LOG, 'sign-in timed out: ending Antigravity')
      this.kill(run)
    }, this.deps.maxMs ?? AGY_SIGN_IN_MAX_MS)
    run.maxTimer.unref?.()

    let handled = false
    const onExit = (exit: Exit): void => {
      if (handled) return
      handled = true
      run.exited = true
      clearTimeout(run.maxTimer)
      // Flush a last line printed without a newline.
      for (const which of ['out', 'err'] as const) {
        if (run.partial[which] !== '') run.lines.push(stripAnsi(run.partial[which]))
        run.partial[which] = ''
      }
      run.urlSeen(null)
      markClosed(exit)
      void this.settle(run, exit).finally(markSettled)
    }
    child.on('error', (err: Error) => {
      // A spawn failure (no pid) may never be followed by 'close'.
      if (child.pid === undefined) {
        logger.warn(LOG, `Antigravity could not start: ${err.message}`)
        run.lines.push(`Antigravity could not start: ${err.message}`)
        onExit({ code: null, signal: null })
      }
    })
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) =>
      onExit({ code, signal })
    )
    return run
  }

  /** The run's final state, once its process closed. */
  private async settle(run: Run, exit: Exit): Promise<void> {
    logger.info(
      LOG,
      `Antigravity sign-in exited (${exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`})`
    )
    const current = (): boolean => this.run === run
    // A cancel agy beat to a clean exit is still a sign-in.
    if (run.cancelled && exit.code !== 0) {
      if (current()) {
        this.run = null
        this.flowId = null
        this.state = { phase: 'idle' }
      }
      return
    }
    if (run.timedOut) {
      if (current()) {
        this.run = null
        this.state = { phase: 'failed', error: 'The sign-in timed out. Start again.' }
      }
      return
    }
    // A failure `failRun()` already recorded stands.
    if (current() && this.state.phase === 'failed') {
      this.run = null
      return
    }
    // Exit 0 is success at any point (agy may have nothing to ask); anything else is a failure.
    if (exit.code !== 0) {
      if (current()) {
        this.run = null
        this.state = { phase: 'failed', error: failureReason(run.lines, run.secrets, exit) }
      }
      return
    }
    let result: AgyProbeResult
    try {
      result = await (this.deps.afterSignIn ?? defaultAfterSignIn)()
    } catch (err) {
      result = { kind: 'failed', error: errorText(err) }
    }
    if (!current()) return
    this.run = null
    if (result.kind === 'signed-out') {
      this.state = {
        phase: 'failed',
        error: `Antigravity finished, but still reports that it is signed out: ${result.message}`
      }
      return
    }
    // agy exited 0; a probe that could not answer does not undo that.
    logger.info(LOG, 'sign-in succeeded')
    this.state = { phase: 'succeeded' }
  }

  /** End the run with `error` (it is killed; the exit keeps the error). */
  private failRun(run: Run, error: string): void {
    this.state = { phase: 'failed', error }
    this.kill(run)
  }

  /** Cancel `run`: EOF, then the tree once the grace has passed; resolves when it has closed. */
  private async cancelRun(run: Run): Promise<void> {
    logger.info(LOG, 'sign-in cancelled')
    this.eof(run, true)
    const closed = await this.within(
      run.closed,
      this.deps.cancelGraceMs ?? AGY_SIGN_IN_CANCEL_GRACE_MS
    )
    if (closed === undefined) this.kill(run)
    // The close, not the settling: a cancel never waits on a re-check (review n1).
    await run.closed
  }

  private kill(run: Run): void {
    try {
      const killTree =
        this.deps.killTree ??
        ((child: ChildProcess) => defaultKillTree(child, this.deps.platform ?? process.platform))
      killTree(run.child)
    } catch {
      /* already gone */
    }
  }

  private fail(error: string): AgySignInState {
    this.state = { phase: 'failed', error }
    this.flowId = null
    return this.status()
  }
}

/** The host's one Antigravity sign-in. */
export const agySignIn = new AgySignIn()
