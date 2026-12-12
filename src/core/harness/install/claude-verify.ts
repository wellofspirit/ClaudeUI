/**
 * Check an installed managed copy of Claude Code against ADR-127's promise:
 * it is installed and valid, its `version.json` lists the `dictate` patch, a
 * fresh quick test answers `dictate` (`claude-quick-test.ts`), and the bytes it
 * changed are exactly the one gate the matcher finds in the official binary
 * (the recorded `original` is put back in memory, never on disk).
 *
 * `scripts/verify-claude-install.mjs` runs this on every CI runner (the x64
 * proof of the patch and of the code behind the gate), and the gated
 * integration suite runs it against the developer's store. Reads only: it
 * never changes the install.
 */
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { payloadExecutable } from '../resolve'
import { installDir, readInstallRecord } from '../store'
import { findDictateGate, type GateArch } from './claude-dictate-gate'
import { quickTest, type QuickTestOptions } from './claude-quick-test'
import type { PatchRecord } from './claude-patch'

export interface ClaudeInstallCheck {
  /** Each failed promise, user-readable. Empty when the install keeps them all. */
  problems: string[]
  /** What was checked, or skipped and why. */
  notes: string[]
}

const HEX = /^(?:[0-9a-f]{2})+$/

async function bytesAt(file: string, offset: number, length: number): Promise<Buffer> {
  const fh = await fsp.open(file, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, offset)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

/** The host's architecture as the matcher names it, or null where Claude Code has no build. */
export function hostGateArch(arch: string = process.arch): GateArch | null {
  return arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : null
}

export async function checkClaudeInstall(
  version: string,
  opts: { quickTest?: QuickTestOptions; arch?: string } = {}
): Promise<ClaudeInstallCheck> {
  const problems: string[] = []
  const notes: string[] = []
  const dir = installDir('claude', version)
  if (!readInstallRecord('claude', version)) {
    problems.push(`Claude Code ${version} is not installed in ${dir}`)
    return { problems, notes }
  }
  const bin = payloadExecutable('claude', dir)
  if (!bin) {
    problems.push(`Claude Code ${version} in ${dir} has no executable`)
    return { problems, notes }
  }

  let record: Partial<PatchRecord>
  try {
    record = JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8')) as PatchRecord
  } catch (err) {
    problems.push(`version.json could not be read: ${(err as Error).message}`)
    return { problems, notes }
  }
  if (!Array.isArray(record.patches) || !record.patches.includes('dictate')) {
    problems.push(
      `version.json does not list the dictate patch${record.patchSkipped ? `: ${record.patchSkipped}` : ''}`
    )
  }

  const test = await quickTest(bin, opts.quickTest)
  if (test.outcome === 'works') notes.push('quick test: dictate answers')
  else problems.push(`quick test: ${test.outcome} (${test.detail})`)

  const patch = record.patch
  if (!patch) {
    if (record.patches?.includes('dictate')) {
      notes.push('no patch recorded: this version serves dictate unpatched; no bytes to check')
    }
    return { problems, notes }
  }
  const arch = hostGateArch(opts.arch)
  if (
    arch === null ||
    patch.arch !== arch ||
    !Number.isSafeInteger(patch.fileOffset) ||
    !HEX.test(patch.original) ||
    !HEX.test(patch.replacement) ||
    patch.original.length !== patch.replacement.length
  ) {
    problems.push('version.json records a patch this host cannot check')
    return { problems, notes }
  }
  const original = Buffer.from(patch.original, 'hex')
  const replacement = Buffer.from(patch.replacement, 'hex')
  const there = await bytesAt(bin, patch.fileOffset, replacement.length)
  if (!there.equals(replacement)) {
    problems.push(`the bytes at 0x${patch.fileOffset.toString(16)} are not the recorded patch`)
  }
  const found = await findDictateGate(bin, arch, {
    substitute: { fileOffset: patch.fileOffset, bytes: original }
  })
  if (!found.found) {
    problems.push(`the matcher finds no gate in the official bytes: ${found.reason}`)
  } else if (
    found.patch.fileOffset !== patch.fileOffset ||
    !found.patch.original.equals(original) ||
    !found.patch.replacement.equals(replacement)
  ) {
    problems.push(
      `the matcher's gate (0x${found.patch.fileOffset.toString(16)}) is not the one patched (0x${patch.fileOffset.toString(16)})`
    )
  } else {
    notes.push(`patch: one ${arch} gate at 0x${patch.fileOffset.toString(16)}, as recorded`)
  }
  return { problems, notes }
}
