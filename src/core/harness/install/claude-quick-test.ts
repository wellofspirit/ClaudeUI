/**
 * The differential quick test (ADR-127): does a Claude Code binary start, and
 * does it answer its own `dictate` control request? Run on Anthropic's official
 * binary first and on the patched copy after, it proves the patch is what
 * opened the gate.
 *
 * One offline stream-json exchange in an isolated home: `initialize`, then
 * `dictate {op:'start'}` (a patched binary answers with a structured reply,
 * offline `unavailable / not_signed_in`, which runs the code past the gate),
 * then `dictate {op:'cancel'}` (`ok`, `done`). Nothing reaches the network: the
 * API base URL is a closed local port and the API key is fake.
 *
 *   cannot-run   no `initialize` answer (the binary dies on this host: e.g. an
 *                x64 CPU without AVX2, or a hardened Linux)
 *   unsupported  `Unsupported control request subtype` (the gate is closed)
 *   works        the structured `start` reply and a done `cancel`
 *   broken       anything else
 */
import { spawn as realSpawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { killProcessTree } from '../../services/process-tree'
import { logger } from '../../services/logger'

export type QuickTestOutcome = 'cannot-run' | 'unsupported' | 'works' | 'broken'

export interface QuickTestResult {
  outcome: QuickTestOutcome
  /** Why, for the log (never user audio or credentials). */
  detail: string
  /**
   * The run got no answer for a reason outside the bytes (no answer in time,
   * could not start: an antivirus scan, a held file), so a second run can
   * differ. Absent when the binary answered, or exited on its own: the same
   * bytes do that again.
   */
  transient?: true
}

export interface QuickTestOptions {
  /** For the whole exchange (default 60 s: a fresh executable's first run can wait on an antivirus scan). */
  timeoutMs?: number
  signal?: AbortSignal
  spawn?: typeof realSpawn
  /** Parent of the throwaway home (default: the OS temp dir). */
  tmpRoot?: string
  /** How long to wait for the killed child to exit before giving up on it (default 10 s). */
  exitWaitMs?: number
}

export const QUICK_TEST_TIMEOUT_MS = 60_000
const EXIT_WAIT_MS = 10_000
const MAX_LINE_BYTES = 1024 * 1024

/** Host variables the child keeps (matched case-insensitively: Windows has `Path`). */
const ENV_ALLOWLIST = new Set(
  [
    'PATH',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'SystemRoot',
    'SystemDrive',
    'windir',
    // Windows: where Git Bash is when it is not on PATH; real sessions inherit it too.
    'CLAUDE_CODE_GIT_BASH_PATH'
  ].map((k) => k.toLowerCase())
)

/** The child's whole environment: the allowlist, a throwaway home, and an offline API. */
export function quickTestEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && ENV_ALLOWLIST.has(k.toLowerCase())) env[k] = v
  }
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    ANTHROPIC_API_KEY: 'sk-ant-quick-test-not-a-real-key',
    CLAUDE_CODE_MAX_RETRIES: '0',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_ENTRYPOINT: 'claude-desktop'
  }
}

interface Reply {
  subtype?: unknown
  error?: unknown
  error_code?: unknown
  response?: Record<string, unknown>
}

function isUnsupported(r: Reply): boolean {
  return (
    r.error_code === 'unsupported_request' ||
    (typeof r.error === 'string' && r.error.startsWith('Unsupported control request subtype'))
  )
}

/** Kill `child`'s whole tree and wait (bounded) for it to exit, so its file can be renamed. */
async function stop(child: ChildProcess, waitMs: number): Promise<void> {
  // Never started (no pid), or already gone: nothing to wait for.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    killProcessTree(child)
  } catch {
    // Already gone.
  }
  await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, waitMs))])
}

/** Run the quick test against the executable `exe`. Never throws, except when cancelled. */
export async function quickTest(
  exe: string,
  opts: QuickTestOptions = {}
): Promise<QuickTestResult> {
  const spawnFn = opts.spawn ?? realSpawn
  const home = fs.mkdtempSync(path.join(opts.tmpRoot ?? os.tmpdir(), 'claudeui-quick-test-'))
  let child: ChildProcess | undefined
  try {
    child = spawnFn(
      exe,
      ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      {
        cwd: home,
        env: quickTestEnv(home),
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true
      }
    )
    return await exchange(child, opts)
  } catch (err) {
    if (opts.signal?.aborted) throw err
    return {
      outcome: 'cannot-run',
      detail: err instanceof Error ? err.message : String(err),
      transient: true
    }
  } finally {
    if (child) await stop(child, opts.exitWaitMs ?? EXIT_WAIT_MS)
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    } catch (err) {
      // A child that outlived its kill can still hold the directory (Windows): the
      // result stands, and the OS temp directory takes the leftover.
      logger.warn(
        'harness',
        `quick test: its temp home stays (${(err as NodeJS.ErrnoException).code ?? err})`
      )
    }
  }
}

function exchange(child: ChildProcess, opts: QuickTestOptions): Promise<QuickTestResult> {
  return new Promise<QuickTestResult>((resolve, reject) => {
    const waiting = new Map<string, (r: Reply) => void>()
    let initialized = false
    let settled = false
    let partial = ''

    const done = (result: QuickTestResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const failRun = (detail: string, transient: boolean): void =>
      done({
        outcome: initialized ? 'broken' : 'cannot-run',
        detail,
        ...(transient ? { transient: true as const } : {})
      })

    const timer = setTimeout(
      () => failRun('no answer in time', true),
      opts.timeoutMs ?? QUICK_TEST_TIMEOUT_MS
    )
    const onAbort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('cancelled'))
    }
    if (opts.signal?.aborted) return onAbort()
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => failRun(`could not start: ${err.message}`, true))
    child.on('exit', (code, signal) => failRun(`exited (${signal ?? code})`, false))
    child.stdin?.on('error', () => {
      // EPIPE when the child died: the exit handler reports it.
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      partial += chunk.toString('utf-8')
      if (partial.length > MAX_LINE_BYTES) partial = partial.slice(-MAX_LINE_BYTES)
      let nl: number
      while ((nl = partial.indexOf('\n')) >= 0) {
        const line = partial.slice(0, nl)
        partial = partial.slice(nl + 1)
        let msg: { type?: unknown; response?: Reply & { request_id?: unknown } }
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        const r = msg.response
        if (msg.type !== 'control_response' || !r || typeof r.request_id !== 'string') continue
        waiting.get(r.request_id)?.(r)
      }
    })

    const ask = (id: string, request: Record<string, unknown>): Promise<Reply> =>
      new Promise<Reply>((answer) => {
        waiting.set(id, answer)
        child.stdin?.write(
          `${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`
        )
      })

    void (async () => {
      const init = await ask('init', { subtype: 'initialize' })
      if (init.subtype !== 'success')
        return done({ outcome: 'cannot-run', detail: 'initialize failed' })
      initialized = true
      const start = await ask('start', { subtype: 'dictate', op: 'start', language: 'en' })
      if (start.subtype === 'error') {
        return done(
          isUnsupported(start)
            ? { outcome: 'unsupported', detail: 'dictate is closed' }
            : { outcome: 'broken', detail: 'dictate start errored' }
        )
      }
      const status = start.response?.status
      if (start.subtype !== 'success' || (status !== 'ok' && status !== 'unavailable')) {
        return done({ outcome: 'broken', detail: 'dictate start gave no structured reply' })
      }
      const cancel = await ask('cancel', { subtype: 'dictate', op: 'cancel' })
      if (
        cancel.subtype === 'success' &&
        cancel.response?.status === 'ok' &&
        cancel.response.done === true
      ) {
        return done({ outcome: 'works', detail: `start answered ${String(status)}` })
      }
      done({ outcome: 'broken', detail: 'dictate cancel gave no done reply' })
    })()
  })
}
