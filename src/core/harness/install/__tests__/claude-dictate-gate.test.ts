/**
 * @vitest-environment node
 *
 * The dictate-gate matcher (ADR-127). Every fixture is hand-assembled here: a
 * tiny PE / ELF / Mach-O shell holding a `BUNAOT01` image header and a code
 * region with the gate's shape written instruction by instruction. No bytes of
 * Anthropic's binary are in the repository; the real binaries are checked by
 * the gated real-bytes test and CI's `verify-claude-install` step.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  applyGatePatch,
  archOfHeader,
  branchBytes,
  findDictateGate,
  type GateArch
} from '../claude-dictate-gate'

let tmp: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dictate-gate-'))
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

// ── Assembling ────────────────────────────────────────────────────────────────

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n >>> 0)
  return b
}
const i32 = (n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeInt32LE(n)
  return b
}

/**
 * An x64 dictate case at `at` in a code buffer: the two compares, the gate's
 * call, `hits` conditional branches to one reject block, then filler.
 * Returns the gate's start and end (code offsets).
 */
function x64Case(code: Buffer, at: number, hits = 3): { start: number; end: number } {
  const parts: Buffer[] = [
    Buffer.from([0x81, 0x3a]),
    u32(0x74636964), // cmp dword [rdx], "dict"
    Buffer.from([0x0f, 0x85]),
    i32(0x4000), // jne far
    Buffer.from([0x81, 0x7a, 0x03]),
    u32(0x65746174), // cmp dword [rdx+3], "tate"
    Buffer.from([0x0f, 0x85]),
    i32(0x4000) // jne far
  ]
  let pos = at
  for (const p of parts) {
    p.copy(code, pos)
    pos += p.length
  }
  const start = pos
  Buffer.concat([Buffer.from([0xe8]), i32(0x1000)]).copy(code, pos) // call
  pos += 5
  const reject = start + 0x400
  let end = -1
  for (let h = 0; h < hits; h++) {
    Buffer.from([0x48, 0x39, 0xc8]).copy(code, pos) // cmp rax, rcx
    pos += 3
    Buffer.from([0x0f, 0x84]).copy(code, pos) // je reject
    i32(reject - (pos + 6)).copy(code, pos + 2)
    pos += 6
    end = pos
    Buffer.from([0x90, 0x90, 0x90]).copy(code, pos)
    pos += 3
  }
  return { start, end }
}

const MOVZ_W = (rd: number, imm: number): number => (0x52800000 | (imm << 5) | rd) >>> 0
const MOVK_W16 = (rd: number, imm: number): number => (0x72a00000 | (imm << 5) | rd) >>> 0
const B_COND = (from: number, to: number, cond: number): number =>
  (0x54000000 | ((((to - from) / 4) & 0x7ffff) << 5) | cond) >>> 0
const BL = (from: number, to: number): number =>
  (0x94000000 | (((to - from) / 4) & 0x3ffffff)) >>> 0
const NOP = 0xd503201f

/** An arm64 dictate case at `at` (word-aligned). `openWithBl: false` is the unrelated second site. */
function arm64Case(
  code: Buffer,
  at: number,
  opts: { hits?: number; openWithBl?: boolean } = {}
): { start: number; end: number } {
  const hits = opts.hits ?? 3
  let pos = at
  const put = (w: number): void => {
    code.writeUInt32LE(w >>> 0, pos)
    pos += 4
  }
  put(MOVZ_W(5, 0x6964))
  put(MOVK_W16(5, 0x7463))
  put(0x6b05009f) // cmp w4, w5
  put(B_COND(pos, pos + 0x2000, 1)) // b.ne far
  put(0xb8403042) // ldur w2, [x2, #3]
  put(MOVZ_W(1, 0x6174))
  put(MOVK_W16(1, 0x6574))
  put(0x6b01005f) // cmp w2, w1
  put(B_COND(pos, pos + 0x2000, 1)) // b.ne far
  const start = pos
  put(opts.openWithBl === false ? 0xd10043ff : BL(pos, pos - 0x10000)) // bl, or sub sp,sp,#16
  const reject = start + 0x400
  let end = -1
  for (let h = 0; h < hits; h++) {
    put(0xeb01001f) // cmp x0, x1
    put(B_COND(pos, reject, 0)) // b.eq reject
    end = pos
    put(NOP)
  }
  return { start, end }
}

/** The short predicate gate. Optionally put two unrelated slow-path branches
 * in the handler: the old arm64 scan would have patched the call to land at +68. */
function booleanCase(
  arch: GateArch,
  code: Buffer,
  at: number,
  opts: { firstCase?: number; nextCase?: number; reject?: number; slowPath?: boolean } = {}
): number {
  const { start } = arch === 'x64' ? x64Case(code, at, 0) : arm64Case(code, at, { hits: 0 })
  const nextCase = opts.nextCase ?? start + 0x900
  const firstCase = opts.firstCase ?? nextCase
  const reject = opts.reject ?? start + 0x800
  const slow = start + 0x500
  if (arch === 'x64') {
    code.writeInt32LE(firstCase - (at + 12), at + 8)
    code.writeInt32LE(nextCase - start, start - 4)
    Buffer.from([0x85, 0xc0, 0x0f, 0x84]).copy(code, start + 5) // test eax,eax; je
    code.writeInt32LE(reject - (start + 13), start + 9)
    if (opts.slowPath) {
      for (const pos of [start + 32, start + 62]) {
        code.writeUInt16BE(0x0f85, pos)
        code.writeInt32LE(slow - (pos + 6), pos + 2)
      }
    }
  } else {
    code.writeUInt32LE(B_COND(at + 12, firstCase, 1), at + 12)
    code.writeUInt32LE(B_COND(start - 4, nextCase, 1), start - 4)
    const imm19 = ((reject - (start + 4)) / 4) & 0x7ffff
    code.writeUInt32LE(0x34000000 | (imm19 << 5), start + 4) // cbz w0
    if (opts.slowPath) {
      for (const pos of [start + 32, start + 64]) code.writeUInt32LE(B_COND(pos, slow, 0), pos)
    }
  }
  return start
}

type Format = 'pe' | 'elf' | 'macho'

/** An executable shell of `format` for `arch`, with an AOT image whose code region is `code`. */
function executable(
  format: Format,
  arch: GateArch,
  code: Buffer,
  opts: { imageFormat?: number; sizeOverflow?: boolean } = {}
): Buffer {
  const head = Buffer.alloc(0x1000)
  if (format === 'pe') {
    head.write('MZ', 0, 'latin1')
    head.writeUInt32LE(0x80, 0x3c)
    head.writeUInt32LE(0x00004550, 0x80)
    head.writeUInt16LE(arch === 'x64' ? 0x8664 : 0xaa64, 0x84)
  } else if (format === 'elf') {
    head.writeUInt32BE(0x7f454c46, 0)
    head.writeUInt16LE(arch === 'x64' ? 0x3e : 0xb7, 18)
  } else {
    head.writeUInt32LE(0xfeedfacf, 0)
    head.writeUInt32LE(arch === 'x64' ? 0x01000007 : 0x0100000c, 4)
  }
  // A decoy magic in "runtime code": not an image header (no known format).
  head.write('BUNAOT01', 0x200, 'latin1')

  const header = Buffer.alloc(0x400)
  header.write('BUNAOT01', 0, 'latin1')
  const codeOffset = 0x400
  const imageSize = codeOffset + code.length
  header.writeBigUInt64LE(BigInt(opts.sizeOverflow ? imageSize * 4 : imageSize), 32)
  header.writeBigUInt64LE(BigInt(codeOffset), 40)
  header.writeBigUInt64LE(BigInt(code.length), 48)
  header.writeUInt32LE(opts.imageFormat ?? 5, 72)
  return Buffer.concat([head, header, code])
}

/** Where the code region starts in a file built by {@link executable}. */
const CODE_AT = 0x1000 + 0x400

function write(name: string, bytes: Buffer): string {
  const p = path.join(tmp, name)
  fs.writeFileSync(p, bytes)
  return p
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('archOfHeader', () => {
  it.each([
    ['pe', 'x64'],
    ['pe', 'arm64'],
    ['elf', 'x64'],
    ['elf', 'arm64'],
    ['macho', 'x64'],
    ['macho', 'arm64']
  ] as const)('reads %s %s', (format, arch) => {
    expect(archOfHeader(executable(format, arch, Buffer.alloc(0x100)))).toBe(arch)
  })

  it('is null for anything else', () => {
    expect(archOfHeader(Buffer.from('#!/bin/sh\n'))).toBeNull()
    const pe = executable('pe', 'x64', Buffer.alloc(0x100))
    pe.writeUInt16LE(0x14c, 0x84) // i386
    expect(archOfHeader(pe)).toBeNull()
  })
})

describe('findDictateGate', () => {
  it('finds the x64 gate and branches from its call to its end (PE and ELF)', async () => {
    for (const format of ['pe', 'elf'] as const) {
      const code = Buffer.alloc(0x4000, 0xcc)
      const { start, end } = x64Case(code, 0x1000)
      const file = write(`x64.${format}`, executable(format, 'x64', code))
      const r = await findDictateGate(file, 'x64')
      expect(r).toEqual({
        found: true,
        patch: {
          arch: 'x64',
          fileOffset: CODE_AT + start,
          original: Buffer.concat([Buffer.from([0xe8]), i32(0x1000)]),
          replacement: Buffer.concat([Buffer.from([0xe9]), i32(end - (start + 5))])
        }
      })
    }
  })

  it('finds the arm64 gate and branches from its bl to its end (Mach-O)', async () => {
    const code = Buffer.alloc(0x4000)
    const { start, end } = arm64Case(code, 0x1000)
    const file = write('arm64.macho', executable('macho', 'arm64', code))
    const r = await findDictateGate(file, 'arm64')
    expect(r.found).toBe(true)
    if (!r.found) return
    expect(r.patch.fileOffset).toBe(CODE_AT + start)
    expect(r.patch.replacement).toEqual(u32(0x14000000 | ((end - start) / 4)))
    expect(r.patch.original).toEqual(code.subarray(start, start + 4))
  })

  it('ignores an arm64 dictate compare whose case does not open with bl', async () => {
    const code = Buffer.alloc(0x6000)
    arm64Case(code, 0x800, { openWithBl: false })
    const real = arm64Case(code, 0x3000)
    const r = await findDictateGate(write('two.macho', executable('macho', 'arm64', code)), 'arm64')
    expect(r.found && r.patch.fileOffset).toBe(CODE_AT + real.start)
  })

  it('refuses two shaped anchors as ambiguous', async () => {
    const code = Buffer.alloc(0x6000, 0xcc)
    x64Case(code, 0x800)
    x64Case(code, 0x3000)
    const r = await findDictateGate(write('dup.exe', executable('pe', 'x64', code)), 'x64')
    expect(r).toEqual({ found: false, reason: 'the pattern is ambiguous', matcherBound: true })
  })

  it.each(['x64', 'arm64'] as const)('refuses one legacy reject branch on %s', async (arch) => {
    const code = Buffer.alloc(0x4000)
    if (arch === 'x64') x64Case(code, 0x1000, 1)
    else arm64Case(code, 0x1000, { hits: 1 })
    const r = await findDictateGate(write('one.exe', executable('pe', arch, code)), arch)
    expect(r).toEqual({ found: false, reason: 'the pattern was not found', matcherBound: true })
  })

  describe.each(['arm64', 'x64'] as const)('%s boolean gate', (arch) => {
    const at = 0x2400 - 4 // straddle the second window boundary; both targets are in a later read
    const scan = (code: Buffer) => {
      // The file extends past the code region: targets in its trailer are still invalid.
      const file = write(
        'case',
        Buffer.concat([executable('elf', arch, code), Buffer.alloc(0x100)])
      )
      return findDictateGate(file, arch, { windowBytes: 0x1400 })
    }
    const refused = { found: false, reason: 'the pattern was not found', matcherBound: true }

    it.each([false, true])(
      'jumps just past the test across windows (slow path: %s)',
      async (slowPath) => {
        const code = Buffer.alloc(0x5000)
        const start = booleanCase(arch, code, at, { slowPath })
        const replacement = arch === 'arm64' ? u32(0x14000002) : Buffer.from([0xe9, 8, 0, 0, 0])
        expect(await scan(code)).toEqual({
          found: true,
          patch: {
            arch,
            fileOffset: CODE_AT + start,
            original: code.subarray(start, start + replacement.length),
            replacement
          }
        })
      }
    )

    it('counts a legacy gate and a boolean gate in separate windows as ambiguous', async () => {
      const code = Buffer.alloc(0x5000)
      if (arch === 'x64') x64Case(code, 0x100, 2)
      else arm64Case(code, 0x100, { hits: 2 })
      booleanCase(arch, code, at)
      expect(await scan(code)).toEqual({ ...refused, reason: 'the pattern is ambiguous' })
    })

    it.each([
      'reversed',
      'wrong register',
      'wrong width',
      'first condition',
      'second condition',
      'compare'
    ] as const)('never falls through to the slow path: %s', async (fault) => {
      const code = Buffer.alloc(0x5000)
      const start = booleanCase(arch, code, at, { slowPath: true })
      if (arch === 'arm64') {
        if (fault === 'reversed') code[start + 7] ^= 1 // cbnz
        if (fault === 'wrong register') code[start + 4] |= 1 // w1
        if (fault === 'wrong width') code[start + 7] |= 0x80 // x0
        if (fault === 'first condition') code[at + 12] ^= 1
        if (fault === 'second condition') code[start - 4] ^= 1
        if (fault === 'compare') code.writeUInt32LE(NOP, at + 8)
      } else {
        if (fault === 'reversed') code[start + 8] ^= 1 // jne
        if (fault === 'wrong register') code[start + 6] = 0xc9 // ecx
        if (fault === 'wrong width') code[start + 5] = 0x84 // al
        if (fault === 'first condition') code[at + 7] ^= 1
        if (fault === 'second condition') code[start - 5] ^= 1
        if (fault === 'compare') code[at + 1] ^= 1 // different base
      }
      expect(await scan(code)).toEqual(refused)
    })

    it.each([
      ['mismatched cases', { firstCase: at + 0xa00 }],
      ['backward reject', { reject: at }],
      ['reject at minimum', { reject: at + (arch === 'arm64' ? 36 : 25) + 0x80 }],
      ['same target', { reject: 0x3000, nextCase: 0x3000 }],
      ['reject after next case', { reject: 0x3100, nextCase: 0x3000 }],
      ['next case outside code', { nextCase: 0x5000 }]
    ] as const)('rejects invalid targets despite a repeated slow path: %s', async (_, opts) => {
      const code = Buffer.alloc(0x5000)
      booleanCase(arch, code, at, { ...opts, slowPath: true })
      expect(await scan(code)).toEqual(refused)
    })
  })

  it('refuses a file with no anchor', async () => {
    const r = await findDictateGate(
      write('none', executable('elf', 'arm64', Buffer.alloc(0x2000))),
      'arm64'
    )
    expect(r).toEqual({ found: false, reason: 'the pattern was not found', matcherBound: true })
  })

  it('refuses an executable of another architecture than the platform says', async () => {
    const code = Buffer.alloc(0x4000, 0xcc)
    x64Case(code, 0x1000)
    const r = await findDictateGate(write('arch.exe', executable('pe', 'x64', code)), 'arm64')
    expect(r).toEqual({ found: false, reason: 'the executable is x64, not the expected arm64' })
  })

  it('refuses an image format it does not read yet: a newer matcher may (matcherBound)', async () => {
    const code = Buffer.alloc(0x4000, 0xcc)
    x64Case(code, 0x1000)
    const v7 = {
      found: false,
      reason: 'the compiled-code image is format 7, which this ClaudeUI cannot read',
      matcherBound: true
    }
    expect(
      await findDictateGate(write('v7', executable('elf', 'x64', code, { imageFormat: 7 })), 'x64')
    ).toEqual(v7)
    // A newer format may lay its header out differently: its version alone decides.
    const moved = write(
      'v7-moved',
      executable('elf', 'x64', code, { imageFormat: 7, sizeOverflow: true })
    )
    expect(await findDictateGate(moved, 'x64')).toEqual(v7)
  })

  it('finds no image in a header that does not fit the file, or with no plausible format', async () => {
    const code = Buffer.alloc(0x4000, 0xcc)
    x64Case(code, 0x1000)
    const noImage = { found: false, reason: 'no compiled-code image was found' }
    const big = write('big', executable('elf', 'x64', code, { sizeOverflow: true }))
    expect(await findDictateGate(big, 'x64')).toEqual(noImage)
    const junk = write('junk', executable('elf', 'x64', code, { imageFormat: 0x1234 }))
    expect(await findDictateGate(junk, 'x64')).toEqual(noImage)
    const old = write('old', executable('elf', 'x64', code, { imageFormat: 4 }))
    expect(await findDictateGate(old, 'x64')).toEqual(noImage)
  })

  it('refuses a file that is not an executable', async () => {
    const r = await findDictateGate(write('text', Buffer.from('hello')), 'x64')
    expect(r).toEqual({ found: false, reason: 'the executable format is not recognised' })
  })

  it('finds an anchor that straddles a read window exactly once', async () => {
    for (const arch of ['x64', 'arm64'] as const) {
      const code = Buffer.alloc(0x6000, arch === 'x64' ? 0xcc : 0)
      // Windows of 0x1400 bytes step by 0x1400 - 512 = 0x1200: put the anchor across the first boundary.
      const at = 0x1200 - 0x10
      const { start } = arch === 'x64' ? x64Case(code, at) : arm64Case(code, at)
      const file = write(`straddle-${arch}`, executable('elf', arch, code))
      const r = await findDictateGate(file, arch, { windowBytes: 0x1400 })
      expect(r.found && r.patch.fileOffset).toBe(CODE_AT + start)
    }
  })

  it('claims an x64 anchor exactly once whichever side of a window edge its immediate falls', async () => {
    // Steps of 0x1200: an instruction starting at step-3..step-1 has its "dict" immediate at
    // step-1..step+1, the bytes the previous claim-by-immediate rule left to neither window.
    for (const delta of [-4, -3, -2, -1, 0, 1]) {
      const code = Buffer.alloc(0x6000, 0xcc)
      const { start } = x64Case(code, 0x1200 + delta)
      const file = write(`edge-${delta}`, executable('elf', 'x64', code))
      const r = await findDictateGate(file, 'x64', { windowBytes: 0x1400 })
      expect(r.found && r.patch.fileOffset, `delta ${delta}`).toBe(CODE_AT + start)
    }
  })

  it('reports two shaped x64 anchors as ambiguous even when one sits at a window edge', async () => {
    for (const delta of [-3, -2, -1]) {
      const code = Buffer.alloc(0x6000, 0xcc)
      x64Case(code, 0x1200 + delta)
      x64Case(code, 0x3000)
      const file = write(`edge-two-${delta}`, executable('elf', 'x64', code))
      expect(await findDictateGate(file, 'x64', { windowBytes: 0x1400 })).toEqual({
        found: false,
        reason: 'the pattern is ambiguous',
        matcherBound: true
      })
    }
  })

  it('sees substituted bytes in place of the file’s (re-checking a patched copy)', async () => {
    const code = Buffer.alloc(0x4000, 0xcc)
    x64Case(code, 0x1000)
    const file = write('patched.exe', executable('pe', 'x64', code))
    const first = await findDictateGate(file, 'x64')
    if (!first.found) throw new Error('fixture did not match')
    await applyGatePatch(file, first.patch)
    expect(await findDictateGate(file, 'x64')).toEqual({
      found: false,
      reason: 'the pattern was not found',
      matcherBound: true
    })
    const again = await findDictateGate(file, 'x64', {
      substitute: { fileOffset: first.patch.fileOffset, bytes: first.patch.original }
    })
    expect(again).toEqual(first)
  })

  it('stops when cancelled', async () => {
    const code = Buffer.alloc(0x4000, 0xcc)
    x64Case(code, 0x1000)
    const file = write('cancel.exe', executable('pe', 'x64', code))
    await expect(
      findDictateGate(file, 'x64', { signal: AbortSignal.abort(new Error('stop')) })
    ).rejects.toThrow('stop')
  })
})

describe('applyGatePatch', () => {
  it('writes the replacement only over the bytes it matched', async () => {
    const code = Buffer.alloc(0x4000, 0xcc)
    x64Case(code, 0x1000)
    const file = write('apply.exe', executable('pe', 'x64', code))
    const r = await findDictateGate(file, 'x64')
    if (!r.found) throw new Error('fixture did not match')
    const before = fs.readFileSync(file)
    await applyGatePatch(file, r.patch)
    const after = fs.readFileSync(file)
    expect(after.subarray(r.patch.fileOffset, r.patch.fileOffset + 5)).toEqual(r.patch.replacement)
    const diff = [...after].filter((b, i) => b !== before[i]).length
    expect(diff).toBeLessThanOrEqual(5)
    // The same patch again: the bytes are no longer the matched ones.
    await expect(applyGatePatch(file, r.patch)).rejects.toThrow('changed after they were matched')
  })
})

describe('branchBytes', () => {
  it('encodes x64 jmp rel32 and arm64 b imm26', () => {
    expect(branchBytes('x64', 0x100, 0x157)).toEqual(Buffer.from('e952000000', 'hex'))
    expect(branchBytes('arm64', 0x100, 0x164)).toEqual(Buffer.from('19000014', 'hex'))
  })

  it('refuses an arm64 branch that is not forward or not word-aligned', () => {
    expect(() => branchBytes('arm64', 0x100, 0x100)).toThrow(RangeError)
    expect(() => branchBytes('arm64', 0x100, 0x102)).toThrow(RangeError)
  })
})
