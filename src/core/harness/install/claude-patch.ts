/**
 * Turn a downloaded, verified official Claude Code binary into the managed
 * copy's executable, with ClaudeUI's one patch when it can be applied safely
 * (ADR-127). Runs inside the install's private staging directory.
 *
 *   payloadDir/claude-official[.exe]   in: Anthropic's binary, never modified
 *   payloadDir/bun-claude[.exe]        out: what sessions run
 *
 * 1. Quick-test the official binary (`claude-quick-test.ts`):
 *    cannot-run  → the install fails (the binary does not start on this host);
 *    works       → upstream already opened `dictate`: install it unmodified;
 *    broken      → install it unmodified, patch skipped;
 *    unsupported → go on.
 * 2. Find the gate (`claude-dictate-gate.ts`); none → patch skipped.
 * 3. Clone the official binary (never patch a file that has run: macOS caches
 *    signatures per vnode), write the one instruction, re-sign ad hoc on macOS.
 * 4. Quick-test the copy: works → keep it; anything else → restore the official
 *    binary, patch skipped.
 *
 * "Patch skipped" is not a failure: the install succeeds with Anthropic's
 * binary, and the notice tells the user cloud voice is unavailable for that
 * version (on-device voice takes over).
 */
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { logger } from '../../services/logger'
import {
  GATE_MATCHER_REVISION,
  applyGatePatch,
  findDictateGate,
  type GateArch
} from './claude-dictate-gate'
import { quickTest, type QuickTestResult } from './claude-quick-test'
import { signAdHoc, type AdHocSignResult } from './macos-codesign'
import { renameWithRetry } from './store-writer'

/** What `version.json` records about the patch, beside the binary (`sdk/harness.ts` reads `patches`). */
export interface PatchRecord {
  patches: string[]
  /** User-readable: why cloud voice is unavailable with this copy. */
  patchSkipped?: string
  /**
   * With `patchSkipped`: could installing the same version again apply the
   * patch (the Installed row's Reinstall)? True for what can change on a second
   * try: the copy could not be written or signed, or a quick test got no
   * answer for a reason outside the bytes (no answer in time, could not
   * start). False for what the same bytes do again: the official binary's own
   * unexpected answer, the finder's every "no", a patched copy that answered
   * wrongly or exited.
   */
  patchRetryable?: boolean
  /**
   * With a skip the matcher decided (the finder's "no", a patched copy that
   * answered wrongly): the `GATE_MATCHER_REVISION` that decided it. A later
   * ClaudeUI with a newer matcher may decide otherwise, so it offers Reinstall
   * again (`sdk/harness.ts`).
   */
  patchRevision?: number
  patch?: {
    revision: number
    arch: GateArch
    fileOffset: number
    original: string
    replacement: string
  }
}

export interface PatchDeps {
  quickTest: (exe: string, opts: { signal?: AbortSignal }) => Promise<QuickTestResult>
  findDictateGate: typeof findDictateGate
  applyGatePatch: typeof applyGatePatch
  signAdHoc: (
    file: string,
    opts: { platform: NodeJS.Platform; signal?: AbortSignal }
  ) => Promise<AdHocSignResult>
  rename: (from: string, to: string) => Promise<void>
}

const DEFAULT_DEPS: PatchDeps = {
  quickTest: (exe, opts) => quickTest(exe, opts),
  findDictateGate,
  applyGatePatch,
  signAdHoc: (file, opts) => signAdHoc(file, opts),
  rename: (from, to) => renameWithRetry(from, to)
}

/** The official binary does not start on this host: the install must fail with this message. */
export class ClaudeCannotRunError extends Error {
  override name = 'ClaudeCannotRunError'
}

export const OFFICIAL_NAME = 'claude-official'
export const EXECUTABLE_NAME = 'bun-claude'

export interface PatchInput {
  payloadDir: string
  version: string
  platform: NodeJS.Platform
  arch: GateArch
  signal?: AbortSignal
}

function skipped(version: string, why: string): string {
  return (
    `Cloud voice is unavailable with Claude Code ${version}: ClaudeUI could not apply its voice ` +
    `patch (${why}). Voice uses on-device transcription.`
  )
}

async function removeQuietly(file: string): Promise<void> {
  await fsp.rm(file, { force: true, maxRetries: 5, retryDelay: 200 }).catch((err: unknown) => {
    logger.warn('harness', `could not remove ${path.basename(file)}`, err)
  })
}

/**
 * Produce `payloadDir/bun-claude[.exe]` from `payloadDir/claude-official[.exe]`
 * and return what `version.json` records. Throws `ClaudeCannotRunError` when the official
 * binary cannot run on this host; rethrows when cancelled.
 */
const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES'])
const LOCK_RETRY = { attempts: 20, delayMs: 250 }

/** `fn`, retried while the file is held (about 5 s), as `renameWithRetry` does for a rename. */
async function retryWhileLocked(fn: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (!code || !LOCKED.has(code) || attempt >= LOCK_RETRY.attempts) throw err
      signal?.throwIfAborted()
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY.delayMs))
    }
  }
}

export async function patchClaudePayload(
  input: PatchInput,
  deps: PatchDeps = DEFAULT_DEPS
): Promise<PatchRecord> {
  const { payloadDir, version, platform, arch, signal } = input
  const ext = platform === 'win32' ? '.exe' : ''
  const official = path.join(payloadDir, `${OFFICIAL_NAME}${ext}`)
  const target = path.join(payloadDir, `${EXECUTABLE_NAME}${ext}`)
  const log = (outcome: string): void =>
    logger.info('harness', `claude ${version} ${platform}-${arch}: ${outcome}`)

  /** Ship the official binary unmodified. */
  const keepOfficial = async (record: PatchRecord): Promise<PatchRecord> => {
    if (fs.existsSync(target)) await removeQuietly(target)
    await deps.rename(official, target)
    return record
  }
  const skip = async (why: string, retryable: boolean, byMatcher = false): Promise<PatchRecord> => {
    log(`voice patch skipped (${why})${retryable ? '' : ', for good'}`)
    return keepOfficial({
      patches: [],
      patchSkipped: skipped(version, why),
      patchRetryable: retryable,
      ...(byMatcher ? { patchRevision: GATE_MATCHER_REVISION } : {})
    })
  }

  const before = await deps.quickTest(official, { signal })
  signal?.throwIfAborted()
  if (before.outcome === 'cannot-run') {
    log(`official binary cannot run (${before.detail})`)
    throw new ClaudeCannotRunError(
      `Claude Code ${version} cannot run on this computer (${before.detail}). ` +
        'Choose an older version or a System install.'
    )
  }
  if (before.outcome === 'works') {
    log('dictate already open upstream; installed unmodified')
    return keepOfficial({ patches: ['dictate'] })
  }
  if (before.outcome === 'broken') {
    // Anthropic's own bytes: an answer repeats on a second download; a run that
    // did not get that far may not.
    return before.transient
      ? skip(`its voice support did not answer: ${before.detail}`, true)
      : skip(`its voice support answered unexpectedly`, false)
  }

  const match = await deps.findDictateGate(official, arch, { signal })
  signal?.throwIfAborted()
  // Only a matcher-bound "no" can change with a newer matcher (`patchRevision`).
  if (!match.found) return skip(match.reason, false, match.matcherBound === true)

  try {
    await fsp.copyFile(official, target, fs.constants.COPYFILE_FICLONE)
    // A fresh copy can sit behind an on-access antivirus scan for a moment (Windows).
    await retryWhileLocked(() => deps.applyGatePatch(target, match.patch), signal)
    if (platform !== 'win32') await fsp.chmod(target, 0o755)
  } catch (err) {
    signal?.throwIfAborted()
    const code = (err as NodeJS.ErrnoException).code ?? (err as Error).message
    return skip(`the patched copy could not be written (${code})`, true)
  }
  const signed = await deps.signAdHoc(target, { platform, signal })
  signal?.throwIfAborted()
  if (signed.status === 'failed')
    return skip(`the patched copy could not be signed: ${signed.reason}`, true)

  const after = await deps.quickTest(target, { signal })
  signal?.throwIfAborted()
  if (after.outcome !== 'works') {
    const why = `the patched copy failed its check: ${after.detail}`
    // An answer or an exit of its own, not a run cut short: the matcher picked the wrong place.
    return after.transient ? skip(why, true) : skip(why, false, true)
  }

  // The official binary is no longer needed; a leftover file never fails the install.
  await removeQuietly(official)
  const { patch } = match
  log(`voice patch applied at 0x${patch.fileOffset.toString(16)}`)
  return {
    patches: ['dictate'],
    patch: {
      revision: GATE_MATCHER_REVISION,
      arch: patch.arch,
      fileOffset: patch.fileOffset,
      original: patch.original.toString('hex'),
      replacement: patch.replacement.toString('hex')
    }
  }
}
