/**
 * Who signed a macOS executable (ADR-082 §4): Antigravity versions whose digest
 * nobody reviewed into this repo must carry Google's Developer ID signature
 * before ClaudeUI keeps or runs them (`sources.ts`). GitHub's release digest
 * proves only that the download is the file the release lists, not who
 * published it.
 *
 * Two runs of `/usr/bin/codesign` (absolute path, no shell, a timeout; it
 * reports on stderr):
 *
 *   codesign -dv --verbose=4 <file>   what the signature says: unsigned, ad hoc,
 *                                     or which `TeamIdentifier` (for the reason)
 *   codesign --verify --strict --verbose=2 -R=<requirement> <file>
 *                                     the signature is intact AND chains to
 *                                     Apple's Developer ID CA with a leaf
 *                                     certificate whose OU is the team
 *
 * The requirement is the gate: the `TeamIdentifier` that `-dv` prints is a
 * field the signer writes into the code directory, and `-dv` succeeds on
 * modified code; only the verified requirement ties the team to an
 * Apple-issued Developer ID certificate and an intact signature.
 * Gatekeeper never sees ClaudeUI's copy (a `fetch` download carries no
 * quarantine attribute), so nothing else checks it.
 *
 * Off macOS the check is skipped (`skipped`).
 */
import { execFile as nodeExecFile, type ExecFileException } from 'node:child_process'

export const CODESIGN = '/usr/bin/codesign'

/** A fresh, large executable's first read can sit behind an on-access scan. */
export const CODESIGN_TIMEOUT_MS = 60_000

const MAX_OUTPUT_BYTES = 256 * 1024

/** Apple Team IDs are ten upper-case letters and digits. */
const TEAM_ID_RE = /^[A-Z0-9]{10}$/

/** The `execFile` overload this module uses (string output). */
export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    timeout: number
    killSignal: NodeJS.Signals
    maxBuffer: number
    windowsHide: boolean
    signal?: AbortSignal
  },
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void
) => unknown

export type CodesignResult =
  { status: 'ok'; teamId: string } | { status: 'skipped' } | { status: 'refused'; reason: string }

export interface CodesignOptions {
  platform: NodeJS.Platform
  /** The Apple Team ID the Developer ID certificate must belong to. */
  teamId: string
  execFile?: ExecFileFn
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * Apple's Developer ID Application requirement for one team: anchored at
 * Apple, issued by the Developer ID CA (`6.2.6`), a Developer ID Application
 * leaf (`6.1.13`) whose subject OU is the team.
 */
export function developerIdRequirement(teamId: string): string {
  return (
    'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and ' +
    `certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "${teamId}"`
  )
}

interface Run {
  code: number | null
  stderr: string
  /** Why codesign gave no answer at all (did not start, timed out, cancelled). */
  failure?: string
}

function runCodesign(
  execFile: ExecFileFn,
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<Run> {
  return new Promise<Run>((resolve) => {
    const options = {
      timeout: timeoutMs,
      killSignal: 'SIGKILL' as const,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
      ...(signal ? { signal } : {})
    }
    try {
      execFile(CODESIGN, args, options, (error, _stdout, stderr) => {
        const text = String(stderr ?? '')
        if (!error) return resolve({ code: 0, stderr: text })
        if (error.name === 'AbortError') {
          return resolve({ code: null, stderr: text, failure: 'the check was cancelled' })
        }
        if (error.killed) {
          return resolve({
            code: null,
            stderr: text,
            failure: `codesign did not finish within ${Math.round(timeoutMs / 1000)} s`
          })
        }
        if (typeof error.code === 'number') return resolve({ code: error.code, stderr: text })
        resolve({
          code: null,
          stderr: text,
          failure: `codesign could not run (${String(error.code ?? error.message)})`
        })
      })
    } catch (err) {
      resolve({
        code: null,
        stderr: '',
        failure: `codesign could not run (${err instanceof Error ? err.message : String(err)})`
      })
    }
  })
}

/** Lines codesign prints around a failure that are not its reason. */
const NOT_A_REASON =
  /^In architecture: |: valid on disk$|: satisfies its Designated Requirement$|: explicit requirement satisfied$/

/**
 * codesign's own words for a failure (`invalid signature (code or signature
 * have been modified)`, `test-requirement: code failed to satisfy ...`),
 * without the file path it prefixes.
 */
function codesignSays(stderr: string, file: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const line = lines.filter((l) => !NOT_A_REASON.test(l)).at(-1) ?? lines.at(-1)
  if (!line) return 'no output'
  return line.startsWith(`${file}: `) ? line.slice(file.length + 2) : line
}

/** A `key=value` line of `codesign -dv` output (the first), or null. */
function field(stderr: string, key: string): string | null {
  const m = new RegExp(`^${key}=(.*)$`, 'm').exec(stderr)
  return m ? m[1].trim() : null
}

/**
 * Is `file` signed by `teamId`'s Apple Developer ID with an intact signature?
 * Never throws; on anything but macOS answers `skipped` without running
 * anything.
 */
export async function verifyCodeSignature(
  file: string,
  opts: CodesignOptions
): Promise<CodesignResult> {
  if (opts.platform !== 'darwin') return { status: 'skipped' }
  const { teamId } = opts
  if (!TEAM_ID_RE.test(teamId)) {
    return { status: 'refused', reason: `${teamId} is not an Apple Team ID` }
  }
  const execFile = opts.execFile ?? (nodeExecFile as unknown as ExecFileFn)
  const timeoutMs = opts.timeoutMs ?? CODESIGN_TIMEOUT_MS

  const shown = await runCodesign(execFile, ['-dv', '--verbose=4', file], timeoutMs, opts.signal)
  if (shown.failure) return { status: 'refused', reason: shown.failure }
  if (shown.code !== 0) {
    const said = codesignSays(shown.stderr, file)
    return {
      status: 'refused',
      reason: /not signed at all/.test(said)
        ? 'it is not signed'
        : `codesign could not read its signature (${said})`
    }
  }
  const signer = field(shown.stderr, 'TeamIdentifier')
  if (signer !== teamId) {
    if (!signer || signer === 'not set') {
      const adhoc = field(shown.stderr, 'Signature') === 'adhoc'
      return {
        status: 'refused',
        reason: adhoc ? 'it has only an ad hoc signature' : 'its signature names no Team ID'
      }
    }
    return { status: 'refused', reason: `it is signed by Team ID ${signer}` }
  }

  const verified = await runCodesign(
    execFile,
    ['--verify', '--strict', '--verbose=2', `-R=${developerIdRequirement(teamId)}`, file],
    timeoutMs,
    opts.signal
  )
  if (verified.failure) return { status: 'refused', reason: verified.failure }
  if (verified.code !== 0) {
    return {
      status: 'refused',
      reason: `its signature does not verify (${codesignSays(verified.stderr, file)})`
    }
  }
  return { status: 'ok', teamId }
}

export type AdHocSignResult =
  { status: 'ok' } | { status: 'skipped' } | { status: 'failed'; reason: string }

/**
 * Give `file` an ad hoc signature (`codesign --force --sign -`), replacing the
 * one a byte patch invalidated (ADR-127: the patched Claude Code copy). Never
 * throws; on anything but macOS answers `skipped` without running anything.
 */
export async function signAdHoc(
  file: string,
  opts: Omit<CodesignOptions, 'teamId'>
): Promise<AdHocSignResult> {
  if (opts.platform !== 'darwin') return { status: 'skipped' }
  const execFile = opts.execFile ?? (nodeExecFile as unknown as ExecFileFn)
  const timeoutMs = opts.timeoutMs ?? CODESIGN_TIMEOUT_MS
  const run = await runCodesign(execFile, ['--force', '--sign', '-', file], timeoutMs, opts.signal)
  if (run.failure) return { status: 'failed', reason: run.failure }
  if (run.code !== 0) return { status: 'failed', reason: codesignSays(run.stderr, file) }
  return { status: 'ok' }
}
