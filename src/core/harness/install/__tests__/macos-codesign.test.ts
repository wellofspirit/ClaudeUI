/**
 * @vitest-environment node
 *
 * The macOS code-signature check (`macos-codesign.ts`) against a fake
 * `execFile` replaying what `/usr/bin/codesign` prints (on stderr) for each
 * case, captured on macOS 27 from `agy` 1.5.22, an unsigned file, an ad hoc
 * copy and a tampered copy of `/bin/echo`. One darwin-only case runs the real
 * `codesign` read-only against `~/.local/bin/agy` when it is there.
 */
import { describe, expect, it } from 'vitest'
import type { ExecFileException } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  CODESIGN,
  developerIdRequirement,
  verifyCodeSignature,
  type ExecFileFn
} from '../macos-codesign'

const TEAM = 'EQHXZ8M8AV'
const FILE = '/store/.staging/antigravity-1.5.30-x/payload/antigravity'

/** What `codesign -dv --verbose=4` prints for a Developer ID signature of `team`. */
function shown(
  team: string,
  signature = `Authority=Developer ID Application: Google LLC (${team})`
): string {
  return [
    `Executable=${FILE}`,
    'Identifier=cli',
    'Format=Mach-O thin (arm64)',
    'CodeDirectory v=20500 size=454671 flags=0x10000(runtime) hashes=14203+2 location=embedded',
    'Signature size=8991',
    signature,
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    'Timestamp=2 Dec 2026 at 2:01:50 pm',
    `TeamIdentifier=${team}`,
    'Runtime Version=27.0.0',
    ''
  ].join('\n')
}

const VERIFIED = [
  `${FILE}: valid on disk`,
  `${FILE}: satisfies its Designated Requirement`,
  `${FILE}: explicit requirement satisfied`,
  ''
].join('\n')

const UNSIGNED = `${FILE}: code object is not signed at all\n`

type Reply =
  { code: number; stderr: string } | { timeout: true } | { spawn: string } | { abort: true }

function execError(fields: Partial<ExecFileException> & { message?: string }): ExecFileException {
  return Object.assign(new Error(fields.message ?? 'Command failed'), fields) as ExecFileException
}

/** A fake `execFile`: `-dv` and `--verify` each answer with their reply; every call is recorded. */
function fakeExec(display: Reply, verify: Reply = { code: 0, stderr: VERIFIED }) {
  const calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> =
    []
  const execFile: ExecFileFn = (file, args, options, callback) => {
    calls.push({ file, args, options: options as unknown as Record<string, unknown> })
    const reply = args[0] === '-dv' ? display : verify
    queueMicrotask(() => {
      if ('timeout' in reply) {
        callback(execError({ killed: true, signal: 'SIGKILL', code: undefined }), '', '')
      } else if ('spawn' in reply) {
        callback(execError({ code: reply.spawn as unknown as number }), '', '')
      } else if ('abort' in reply) {
        callback(
          Object.assign(execError({ code: 'ABORT_ERR' as unknown as number }), {
            name: 'AbortError'
          }),
          '',
          ''
        )
      } else if (reply.code === 0) {
        callback(null, '', reply.stderr)
      } else {
        callback(execError({ code: reply.code, killed: false }), '', reply.stderr)
      }
    })
    return undefined
  }
  return { execFile, calls }
}

const darwin = { platform: 'darwin' as const, teamId: TEAM }

describe('verifyCodeSignature', () => {
  it("accepts an intact Developer ID signature from the team, checked with Apple's requirement", async () => {
    const fx = fakeExec({ code: 0, stderr: shown(TEAM) })
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: fx.execFile })).toEqual({
      status: 'ok',
      teamId: TEAM
    })
    // Absolute codesign, argv only (no shell), a timeout on each run.
    expect(fx.calls.map((c) => [c.file, c.args])).toEqual([
      [CODESIGN, ['-dv', '--verbose=4', FILE]],
      [
        CODESIGN,
        ['--verify', '--strict', '--verbose=2', `-R=${developerIdRequirement(TEAM)}`, FILE]
      ]
    ])
    for (const c of fx.calls) {
      expect(c.file).toBe('/usr/bin/codesign')
      expect(c.options).toMatchObject({ timeout: 60_000, killSignal: 'SIGKILL' })
      expect(c.options).not.toHaveProperty('shell')
    }
  })

  it("names the Developer ID CA, the Application leaf and the team's OU in the requirement", () => {
    expect(developerIdRequirement(TEAM)).toBe(
      'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and ' +
        'certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "EQHXZ8M8AV"'
    )
  })

  it('refuses another team, without verifying further', async () => {
    const fx = fakeExec({ code: 0, stderr: shown('ABCDE12345') })
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: fx.execFile })).toEqual({
      status: 'refused',
      reason: 'it is signed by Team ID ABCDE12345'
    })
    expect(fx.calls).toHaveLength(1)
  })

  it('refuses an ad hoc signature, and an Apple platform signature naming no team', async () => {
    const adhoc = shown('not set', 'Signature=adhoc')
    const a = fakeExec({ code: 0, stderr: adhoc })
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: a.execFile })).toEqual({
      status: 'refused',
      reason: 'it has only an ad hoc signature'
    })
    const apple = shown('not set', 'Authority=macOS Software Signing')
    const b = fakeExec({ code: 0, stderr: apple })
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: b.execFile })).toEqual({
      status: 'refused',
      reason: 'its signature names no Team ID'
    })
  })

  it('refuses an unsigned binary', async () => {
    const fx = fakeExec({ code: 1, stderr: UNSIGNED })
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: fx.execFile })).toEqual({
      status: 'refused',
      reason: 'it is not signed'
    })
    expect(fx.calls).toHaveLength(1)
  })

  it("refuses the team's name on a signature that does not verify (modified code)", async () => {
    // `-dv` only displays: it succeeds on a tampered file.
    const fx = fakeExec(
      { code: 0, stderr: shown(TEAM) },
      {
        code: 1,
        stderr: `${FILE}: invalid signature (code or signature have been modified)\nIn architecture: arm64\n`
      }
    )
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: fx.execFile })).toEqual({
      status: 'refused',
      reason:
        'its signature does not verify (invalid signature (code or signature have been modified))'
    })
  })

  it('refuses a team ID the code directory claims but no Apple-issued certificate backs (ad hoc, spoofed)', async () => {
    const fx = fakeExec(
      { code: 0, stderr: shown(TEAM, 'Signature=adhoc') },
      {
        code: 3,
        stderr: [
          `${FILE}: valid on disk`,
          `${FILE}: satisfies its Designated Requirement`,
          'test-requirement: code failed to satisfy specified code requirement(s)',
          ''
        ].join('\n')
      }
    )
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: fx.execFile })).toEqual({
      status: 'refused',
      reason:
        'its signature does not verify (test-requirement: code failed to satisfy specified code requirement(s))'
    })
  })

  it.each([
    ['displaying', { timeout: true } as Reply, { code: 0, stderr: VERIFIED } as Reply],
    ['verifying', { code: 0, stderr: shown(TEAM) } as Reply, { timeout: true } as Reply]
  ])('refuses when codesign times out while %s', async (_label, display, verify) => {
    const fx = fakeExec(display, verify)
    expect(
      await verifyCodeSignature(FILE, { ...darwin, execFile: fx.execFile, timeoutMs: 5_000 })
    ).toEqual({ status: 'refused', reason: 'codesign did not finish within 5 s' })
  })

  it('refuses when codesign cannot run, or the check is cancelled', async () => {
    const missing = fakeExec({ spawn: 'ENOENT' })
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: missing.execFile })).toEqual({
      status: 'refused',
      reason: 'codesign could not run (ENOENT)'
    })
    const thrown: ExecFileFn = () => {
      throw new Error('spawn EAGAIN')
    }
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: thrown })).toEqual({
      status: 'refused',
      reason: 'codesign could not run (spawn EAGAIN)'
    })
    const controller = new AbortController()
    const aborted = fakeExec({ abort: true })
    expect(
      await verifyCodeSignature(FILE, {
        ...darwin,
        execFile: aborted.execFile,
        signal: controller.signal
      })
    ).toEqual({ status: 'refused', reason: 'the check was cancelled' })
    expect(aborted.calls[0].options.signal).toBe(controller.signal)
  })

  it('refuses any other codesign failure with its words', async () => {
    const fx = fakeExec({ code: 1, stderr: `${FILE}: No such file or directory\n` })
    expect(await verifyCodeSignature(FILE, { ...darwin, execFile: fx.execFile })).toEqual({
      status: 'refused',
      reason: 'codesign could not read its signature (No such file or directory)'
    })
  })

  it('refuses a malformed team before running anything', async () => {
    const fx = fakeExec({ code: 0, stderr: shown(TEAM) })
    const r = await verifyCodeSignature(FILE, {
      platform: 'darwin',
      teamId: 'X" or true',
      execFile: fx.execFile
    })
    expect(r).toEqual({ status: 'refused', reason: 'X" or true is not an Apple Team ID' })
    expect(fx.calls).toEqual([])
  })

  it.each(['linux', 'win32'] as const)('skips on %s without running anything', async (platform) => {
    const fx = fakeExec({ code: 1, stderr: UNSIGNED })
    expect(
      await verifyCodeSignature(FILE, { platform, teamId: TEAM, execFile: fx.execFile })
    ).toEqual({ status: 'skipped' })
    expect(fx.calls).toEqual([])
  })
})

describe.skipIf(process.platform !== 'darwin')('the real codesign (macOS)', () => {
  it('refuses a file that is not signed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesign-'))
    try {
      const file = path.join(dir, 'antigravity')
      fs.writeFileSync(file, '#!/bin/sh\necho 1.5.30\n', { mode: 0o755 })
      expect(await verifyCodeSignature(file, darwin)).toEqual({
        status: 'refused',
        reason: 'it is not signed'
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Read-only: the real codesign against the official installer's copy, when present.
// Tests run under a throwaway HOME (`src/test/setup/process-reset.ts`); `userInfo()`
// asks the OS, as the agy integration suites do. codesign only reads the file.
const SYSTEM_AGY = path.join(os.userInfo().homedir, '.local', 'bin', 'agy')
const HAS_SYSTEM_AGY = process.platform === 'darwin' && fs.existsSync(SYSTEM_AGY)

describe.skipIf(!HAS_SYSTEM_AGY)('the real codesign (macOS, ~/.local/bin/agy present)', () => {
  it("confirms the installed agy as Google's, and refuses it for another team", async () => {
    expect(await verifyCodeSignature(SYSTEM_AGY, darwin)).toEqual({ status: 'ok', teamId: TEAM })
    expect(await verifyCodeSignature(SYSTEM_AGY, { ...darwin, teamId: 'ABCDE12345' })).toEqual({
      status: 'refused',
      reason: `it is signed by Team ID ${TEAM}`
    })
  })
})
