/**
 * @vitest-environment node
 *
 * The patch procedure (ADR-127) over real files in a temp payload directory,
 * with the quick test, matcher and signer faked: every branch, and that the
 * official binary is restored whenever the patched copy is not kept.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { applyGatePatch, type GateMatch } from '../claude-dictate-gate'
import { ClaudeCannotRunError, patchClaudePayload, type PatchDeps } from '../claude-patch'
import type { QuickTestOutcome } from '../claude-quick-test'

let dir: string
const OFFICIAL = Buffer.from('OFFICIAL-BINARY-BYTES')

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-patch-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function setup(platform: NodeJS.Platform = 'linux'): { official: string; target: string } {
  const ext = platform === 'win32' ? '.exe' : ''
  const official = path.join(dir, `claude-official${ext}`)
  fs.writeFileSync(official, OFFICIAL)
  return { official, target: path.join(dir, `bun-claude${ext}`) }
}

const MATCH: GateMatch = {
  found: true,
  patch: {
    arch: 'x64',
    fileOffset: 9,
    original: OFFICIAL.subarray(9, 14),
    replacement: Buffer.from('PATCH')
  }
}

function deps(opts: {
  before: QuickTestOutcome
  after?: QuickTestOutcome
  match?: GateMatch
  sign?: 'ok' | 'skipped' | 'failed'
}): PatchDeps & { tested: string[] } {
  const tested: string[] = []
  return {
    tested,
    quickTest: async (exe) => {
      tested.push(path.basename(exe))
      const outcome = tested.length === 1 ? opts.before : (opts.after ?? 'works')
      return { outcome, detail: `stub ${outcome}` }
    },
    findDictateGate: async () => opts.match ?? MATCH,
    applyGatePatch,
    signAdHoc: async () =>
      opts.sign === 'failed'
        ? { status: 'failed', reason: 'no codesign' }
        : { status: opts.sign ?? 'skipped' },
    rename: async (from, to) => fs.renameSync(from, to)
  }
}

const input = (platform: NodeJS.Platform = 'linux') => ({
  payloadDir: dir,
  version: '2.1.400',
  platform,
  arch: 'x64' as const
})

describe('patchClaudePayload', () => {
  it('patches, re-tests and keeps the copy; the official binary is removed', async () => {
    const { official, target } = setup()
    const d = deps({ before: 'unsupported', after: 'works' })
    const record = await patchClaudePayload(input(), d)
    expect(record).toEqual({
      patches: ['dictate'],
      patch: {
        revision: expect.any(Number),
        arch: 'x64',
        fileOffset: 9,
        original: OFFICIAL.subarray(9, 14).toString('hex'),
        replacement: Buffer.from('PATCH').toString('hex')
      }
    })
    expect(fs.readFileSync(target).toString()).toBe('OFFICIAL-PATCHY-BYTES')
    expect(fs.existsSync(official)).toBe(false)
    expect(d.tested).toEqual(['claude-official', 'bun-claude'])
  })

  it('installs the official binary unmodified when upstream already opened dictate', async () => {
    const { official, target } = setup()
    const record = await patchClaudePayload(input(), deps({ before: 'works' }))
    expect(record).toEqual({ patches: ['dictate'] })
    expect(fs.readFileSync(target)).toEqual(OFFICIAL)
    expect(fs.existsSync(official)).toBe(false)
  })

  it('fails the install when the official binary cannot run here', async () => {
    setup()
    await expect(
      patchClaudePayload(input(), deps({ before: 'cannot-run' }))
    ).rejects.toBeInstanceOf(ClaudeCannotRunError)
  })

  it.each([
    [
      'the official binary answers unexpectedly',
      { before: 'broken' as const },
      /answered unexpectedly/
    ],
    [
      'no pattern is found',
      {
        before: 'unsupported' as const,
        match: { found: false, reason: 'the pattern was not found' } as GateMatch
      },
      /the pattern was not found/
    ],
    [
      'the patched copy fails its check',
      { before: 'unsupported' as const, after: 'broken' as const },
      /failed its check: stub broken/
    ],
    [
      'the patched copy cannot be signed',
      { before: 'unsupported' as const, sign: 'failed' as const },
      /could not be signed: no codesign/
    ]
  ])('skips the patch and ships the official binary when %s', async (_label, opts, why) => {
    const { official, target } = setup()
    const record = await patchClaudePayload(input(), deps(opts))
    expect(record.patches).toEqual([])
    expect(record.patchSkipped).toMatch(why)
    expect(record.patchSkipped).toMatch(
      /^Cloud voice is unavailable with Claude Code 2\.1\.400: .*on-device transcription\.$/
    )
    expect(fs.readFileSync(target)).toEqual(OFFICIAL)
    expect(fs.existsSync(official)).toBe(false)
  })

  it('skips the patch, keeping the official binary, when the copy cannot be written', async () => {
    const { official, target } = setup()
    const d = deps({ before: 'unsupported' })
    d.applyGatePatch = async () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    const record = await patchClaudePayload(input(), d)
    expect(record.patches).toEqual([])
    expect(record.patchSkipped).toMatch(/could not be written \(ENOSPC\)/)
    expect(fs.readFileSync(target)).toEqual(OFFICIAL)
    expect(fs.existsSync(official)).toBe(false)
    expect(d.tested).toEqual(['claude-official'])
  })

  it('retries a write a held file refused, then patches', async () => {
    const { target } = setup()
    const d = deps({ before: 'unsupported', after: 'works' })
    let refusals = 2
    d.applyGatePatch = async (file, patch) => {
      if (refusals-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return applyGatePatch(file, patch)
    }
    const record = await patchClaudePayload(input(), d)
    expect(record.patches).toEqual(['dictate'])
    expect(fs.readFileSync(target).subarray(9, 14).toString()).toBe('PATCH')
  })

  it('uses .exe names on Windows', async () => {
    const { target } = setup('win32')
    await patchClaudePayload(input('win32'), deps({ before: 'unsupported' }))
    expect(fs.existsSync(target)).toBe(true)
    expect(path.basename(target)).toBe('bun-claude.exe')
  })

  it('rethrows when cancelled', async () => {
    setup()
    const controller = new AbortController()
    const d = deps({ before: 'unsupported' })
    d.quickTest = vi.fn(async () => {
      controller.abort(new Error('cancelled'))
      return { outcome: 'unsupported' as const, detail: '' }
    })
    await expect(patchClaudePayload({ ...input(), signal: controller.signal }, d)).rejects.toThrow(
      'cancelled'
    )
  })
})
