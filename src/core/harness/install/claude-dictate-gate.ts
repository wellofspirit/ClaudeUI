/**
 * The dictate-gate matcher (ADR-127): finds the one check that keeps Claude
 * Code's own `dictate` control request closed to ClaudeUI, in Anthropic's
 * ahead-of-time compiled binary, and computes the one-instruction patch that
 * skips it. Byte and bit patterns only; no disassembler.
 *
 * Claude Code 2.1.339+ ships as a Bun executable whose JavaScript is compiled
 * to machine code: a `BUNAOT01` image inside the executable. Bun's compiler
 * emits `x === "dictate"` (seven characters) as two inline 32-bit compares,
 * "dict" at +0 and "tate" at +3 (WebKit `codegen/AOTStringEmitterComparisons.cpp`,
 * `packStringIntoRegister`). The fall-through after the second compare is the
 * `dictate` case of the control-request dispatch, and it opens with the gate:
 * a call, then either an immediate boolean test or several inlined checks
 * branching to one reject block (`Unsupported control request subtype`).
 * The patch replaces only the call with a branch to the handler.
 *
 * The contract is fail-closed: exactly one anchor with that shape, or no patch.
 * The installer's differential quick test (`claude-quick-test.ts`) is what
 * proves a patch is right; this module only proposes one.
 *
 * The file is read in windows with positional reads, never whole (a binary is
 * ~330 MB), yielding to the event loop between windows: it runs in the
 * desktop main process and in `claudeui-server`.
 */
import * as fsp from 'node:fs/promises'

export type GateArch = 'x64' | 'arm64'

export interface GatePatch {
  arch: GateArch
  /** Where the replaced instruction starts in the file. */
  fileOffset: number
  /** The bytes there before the patch (the call). */
  original: Buffer
  /** What replaces them (a branch to the gate's end). */
  replacement: Buffer
}

export type GateMatch =
  | { found: true; patch: GatePatch }
  | {
      found: false
      reason: string
      /**
       * A newer matcher (`GATE_MATCHER_REVISION`) could decide otherwise: the
       * pattern, or an image format it does not read yet. Absent when the file
       * itself decides: not an executable, another architecture, no image at
       * all (a JavaScript build).
       */
      matcherBound?: true
    }

/** Bump when the matching rules change: recorded in `version.json` (ADR-127). */
export const GATE_MATCHER_REVISION = 2

const MAGIC = Buffer.from('BUNAOT01', 'latin1')
const HEADER_BYTES = 512
/** Image format versions whose `size`/`codeOffset`/`codeSize`/`formatVersion` offsets are known. */
const KNOWN_FORMATS = new Set([5, 6])
const NEWEST_KNOWN_FORMAT = Math.max(...KNOWN_FORMATS)
/** Above this, a "format" read after the magic is not an image version (the magic as an immediate in code). */
const MAX_PLAUSIBLE_FORMAT = 0xff
const DICT = 0x74636964 // "dict"
const TATE = 0x65746174 // "tate"
/** The reject block lies beyond the gate: a target this close is something else. */
const REJECT_MIN = 0x80
const X64_SCAN_BYTES = 160
const ARM_SCAN_WORDS = 40
const WINDOW_BYTES = 8 * 1024 * 1024
/** More than the largest look-around of either architecture (x64 ~200 bytes, arm64 ~210). */
const OVERLAP_BYTES = 512

// ── Architecture from the file header ─────────────────────────────────────────

/**
 * The architecture an executable's own header declares: PE `Machine`, Mach-O
 * `cputype` (64-bit little-endian), ELF `e_machine`. Null when unknown.
 */
export function archOfHeader(head: Buffer): GateArch | null {
  if (head.length >= 0x40 && head[0] === 0x4d && head[1] === 0x5a) {
    const pe = head.readUInt32LE(0x3c)
    if (pe + 6 > head.length || head.readUInt32LE(pe) !== 0x00004550) return null
    const machine = head.readUInt16LE(pe + 4)
    return machine === 0x8664 ? 'x64' : machine === 0xaa64 ? 'arm64' : null
  }
  if (head.length >= 8 && head.readUInt32LE(0) === 0xfeedfacf) {
    const cpu = head.readUInt32LE(4)
    return cpu === 0x01000007 ? 'x64' : cpu === 0x0100000c ? 'arm64' : null
  }
  if (head.length >= 20 && head.readUInt32BE(0) === 0x7f454c46) {
    const machine = head.readUInt16LE(18)
    return machine === 0x3e ? 'x64' : machine === 0xb7 ? 'arm64' : null
  }
  return null
}

// ── Matching inside a window of code ──────────────────────────────────────────

interface Shaped {
  /** Code offset of the gate's opening call. */
  start: number
  /** Code offset just past the last branch to the reject block. */
  end: number
}

function sx(value: number, bits: number): number {
  return value & (1 << (bits - 1)) ? value - 2 ** bits : value
}

/** Window-relative targets may lie beyond this read, but must stay in the image's code. */
function booleanTargets(start: number, reject: number, nextCase: number, codeEnd: number): boolean {
  return start + REJECT_MIN < reject && reject < nextCase && nextCase < codeEnd
}

/** Legacy inlined gate: the most common forward target with at least two hits. */
function legacyGate(start: number, hits: Array<{ after: number; target: number }>): Shaped | null {
  const counts = new Map<number, number>()
  for (const h of hits) counts.set(h.target, (counts.get(h.target) ?? 0) + 1)
  let reject = -1
  let best = 0
  for (const [target, n] of counts) {
    if (n > best) {
      best = n
      reject = target
    }
  }
  if (best < 2) return null
  let end = -1
  for (const h of hits) if (h.target === reject && h.after > end) end = h.after
  return { start, end }
}

/**
 * x64 shapes in `buf` (which holds code from code offset `base`), for anchors
 * whose `cmp` instruction STARTS in `[from, to)` of `buf` (its "dict"
 * immediate two bytes later). Claiming by the instruction start, not the
 * immediate, gives every anchor exactly one window: an immediate at `step` or
 * `step + 1` belongs to an instruction that starts before `step`.
 */
export function x64GatesIn(
  buf: Buffer,
  base: number,
  from: number,
  to: number,
  codeSize = base + buf.length
): Shaped[] {
  const out: Shaped[] = []
  const dict = Buffer.alloc(4)
  dict.writeUInt32LE(DICT)
  const tate = Buffer.alloc(5)
  tate[0] = 0x03
  tate.writeUInt32LE(TATE, 1)
  let i = buf.indexOf(dict, from + 2)
  while (i >= 0 && i - 2 < to) {
    const next = (): number => buf.indexOf(dict, i + 1)
    // cmp dword ptr [reg], "dict": 81 /7 with mod=00 → modrm 0x38-0x3f.
    if (buf[i - 2] !== 0x81 || (buf[i - 1] & 0xf8) !== 0x38) {
      i = next()
      continue
    }
    // cmp dword ptr [reg+3], "tate"; jne rel32
    const j = buf.indexOf(tate, i + 4)
    if (j < 0 || j > i + 28 || buf[j - 2] !== 0x81 || (buf[j - 1] & 0xf8) !== 0x78) {
      i = next()
      continue
    }
    const jne = j + 5
    if (jne + 6 > buf.length || buf[jne] !== 0x0f || buf[jne + 1] !== 0x85) {
      i = next()
      continue
    }
    const start = jne + 6
    if (start + 13 > buf.length || buf[start] !== 0xe8) {
      i = next()
      continue
    }
    // A test of the call result owns this anchor, even if malformed. Never
    // reinterpret branches inside the handler as an inlined gate.
    const test = start + 5
    const opcode = (buf[test] & 0xf0) === 0x40 ? test + 1 : test // also reject prefixed tests
    const hasJcc = (buf.readUInt16BE(test + 2) & 0xfff0) === 0x0f80
    if ((buf[opcode] & 0xfe) === 0x84 || hasJcc) {
      const end = start + 13
      const nextCase = start + buf.readInt32LE(jne + 2)
      const reg = buf[i - 1] & 7
      if (
        j === i + 12 && // exactly one jne rel32 between the compares
        // Same base register; neither a SIB byte nor RIP-relative addressing.
        reg !== 4 &&
        reg !== 5 &&
        buf[j - 1] === (0x78 | reg) &&
        buf.readUInt16BE(i + 4) === 0x0f85 &&
        i + 10 + buf.readInt32LE(i + 6) === nextCase &&
        buf.readUInt32BE(test) === 0x85c00f84 && // test eax,eax; je rel32
        booleanTargets(start, end + buf.readInt32LE(test + 4), nextCase, codeSize - base)
      ) {
        out.push({ start: base + start, end: base + end })
      }
      i = next()
      continue
    }
    if (start + X64_SCAN_BYTES + 6 > buf.length) {
      i = next()
      continue
    }
    const hits: Array<{ after: number; target: number }> = []
    for (let k = start + 5; k < start + X64_SCAN_BYTES; k++) {
      if (buf[k] !== 0x0f || buf[k + 1] < 0x80 || buf[k + 1] > 0x8f) continue
      const after = k + 6
      const target = after + buf.readInt32LE(k + 2)
      if (target > start + REJECT_MIN) hits.push({ after: base + after, target: base + target })
    }
    const gate = legacyGate(base + start, hits)
    if (gate) out.push(gate)
    i = next()
  }
  return out
}

function armBranchTarget(word: number, pc: number): number | null {
  if ((word & 0xff000010) >>> 0 === 0x54000000) return pc + sx((word >>> 5) & 0x7ffff, 19) * 4 // b.cond
  if ((word & 0x7e000000) >>> 0 === 0x34000000) return pc + sx((word >>> 5) & 0x7ffff, 19) * 4 // cbz/cbnz
  if ((word & 0x7e000000) >>> 0 === 0x36000000) return pc + sx((word >>> 5) & 0x3fff, 14) * 4 // tbz/tbnz
  if ((word & 0xfc000000) >>> 0 === 0x14000000) return pc + sx(word & 0x3ffffff, 26) * 4 // b
  return null
}

const MOVZ_W = 0x52800000
const MOVK_W_LSL16 = 0x72a00000
const isMovzW = (w: number, imm: number): boolean =>
  (w & 0xffffffe0) >>> 0 === (MOVZ_W | (imm << 5)) >>> 0
const isMovkW16 = (w: number, imm: number): boolean =>
  (w & 0xffffffe0) >>> 0 === (MOVK_W_LSL16 | (imm << 5)) >>> 0

/** Both halves build one constant in Wm, consumed by cmp Wn, Wm. */
function armCompare(lo: number, hi: number, cmp: number): boolean {
  const reg = lo & 31
  const input = (cmp >>> 5) & 31
  return (
    reg !== 31 &&
    input !== 31 &&
    input !== reg &&
    (hi & 31) === reg &&
    (cmp & 0xfffffc1f) === (0x6b00001f | (reg << 16))
  )
}

/**
 * arm64 shapes in `buf` (code from code offset `base`, word-aligned), for
 * anchors whose first `movz` word lies in `[from, to)` of `buf`.
 */
export function arm64GatesIn(
  buf: Buffer,
  base: number,
  from: number,
  to: number,
  codeSize = base + buf.length
): Shaped[] {
  const out: Shaped[] = []
  const words = Math.floor(buf.length / 4)
  const word = (n: number): number => buf.readUInt32LE(n * 4)
  const first = Math.ceil(from / 4)
  const last = Math.min(Math.ceil(to / 4), words - 13) // through the instruction following bl
  for (let i = first; i < last; i++) {
    if (!isMovzW(word(i), 0x6964) || !isMovkW16(word(i + 1), 0x7463)) continue
    for (let k = i + 3; k < i + 10; k++) {
      if (!isMovkW16(word(k), 0x6574) || !isMovzW(word(k - 1), 0x6174)) continue
      // cmp, then b.ne (cond 0001)
      if ((word(k + 2) & 0xff00001f) >>> 0 !== 0x54000001) break
      const s = k + 3
      if ((word(s) & 0xfc000000) >>> 0 !== 0x94000000) break // the gate opens with bl
      // On 2.1.353 a later pair of branches shares a slow path. Scanning
      // through the immediate test would jump into the handler at +68.
      const test = word(s + 1)
      const reject = armBranchTarget(test, (s + 1) * 4)
      if (reject !== null) {
        const nextCase = armBranchTarget(word(k + 2), (k + 2) * 4)
        if (
          (test & 0xff00001f) === 0x34000000 && // cbz w0
          k === i + 6 &&
          armCompare(word(i), word(i + 1), word(i + 2)) &&
          (word(i + 3) & 0xff00001f) === 0x54000001 && // b.ne
          (word(i + 4) & 0xfffffc00) >>> 0 === 0xb8403000 && // ldur Wn, [Xm, #3]
          (word(i + 4) & 31) === ((word(k + 1) >>> 5) & 31) &&
          armCompare(word(k - 1), word(k), word(k + 1)) &&
          nextCase !== null &&
          armBranchTarget(word(i + 3), (i + 3) * 4) === nextCase &&
          booleanTargets(s * 4, reject, nextCase, codeSize - base)
        ) {
          out.push({ start: base + s * 4, end: base + (s + 2) * 4 })
        }
        break
      }
      if (i + ARM_SCAN_WORDS + 14 >= words) break
      const hits: Array<{ after: number; target: number }> = []
      for (let n = s + 1; n < s + ARM_SCAN_WORDS; n++) {
        const target = armBranchTarget(word(n), n * 4)
        if (target !== null && target > s * 4 + REJECT_MIN) {
          hits.push({ after: base + (n + 1) * 4, target: base + target })
        }
      }
      const gate = legacyGate(base + s * 4, hits)
      if (gate) out.push(gate)
      break
    }
  }
  return out
}

/** The bytes that replace the gate's opening call: a branch to its end. */
export function branchBytes(arch: GateArch, start: number, end: number): Buffer {
  if (arch === 'x64') {
    const b = Buffer.alloc(5)
    b[0] = 0xe9
    b.writeInt32LE(end - (start + 5), 1)
    return b
  }
  const delta = (end - start) / 4
  if (!Number.isInteger(delta) || delta <= 0 || delta >= 1 << 25) {
    throw new RangeError('arm64 branch out of range')
  }
  const b = Buffer.alloc(4)
  b.writeUInt32LE((0x14000000 | delta) >>> 0)
  return b
}

// ── The file ──────────────────────────────────────────────────────────────────

interface Image {
  /** File offset of the code region, and its length. */
  codeStart: number
  codeSize: number
}

async function readAt(fh: fsp.FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length)
  const { bytesRead } = await fh.read(buf, 0, length, position)
  return bytesRead === length ? buf : buf.subarray(0, bytesRead)
}

function u64(buf: Buffer, at: number): bigint {
  return buf.readBigUInt64LE(at)
}

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
}

/** The first `BUNAOT01` occurrence that is an image header whose code region lies in the file. */
async function findImage(
  fh: fsp.FileHandle,
  fileSize: number,
  windowBytes: number,
  signal: AbortSignal | undefined
): Promise<Image | { unknownFormat: number } | null> {
  const step = windowBytes - MAGIC.length
  // A header whose format is newer than this matcher reads.
  let unknownFormat: number | null = null
  for (let pos = 0; pos < fileSize; pos += step) {
    throwIfAborted(signal)
    const win = await readAt(fh, pos, Math.min(windowBytes, fileSize - pos))
    let i = win.indexOf(MAGIC)
    while (i >= 0) {
      const at = pos + i
      const head = await readAt(fh, at, HEADER_BYTES)
      if (head.length === HEADER_BYTES) {
        const format = head.readUInt32LE(72)
        const size = u64(head, 32)
        const codeOffset = u64(head, 40)
        const codeSize = u64(head, 48)
        const room = BigInt(fileSize - at)
        const fits = size > 0n && size <= room && codeSize > 0n && codeOffset + codeSize <= size
        if (fits && KNOWN_FORMATS.has(format)) {
          return { codeStart: at + Number(codeOffset), codeSize: Number(codeSize) }
        }
        // Not `fits`: a newer format may move the size fields too.
        if (format > NEWEST_KNOWN_FORMAT && format <= MAX_PLAUSIBLE_FORMAT) unknownFormat = format
      }
      i = win.indexOf(MAGIC, i + 1)
    }
    await yieldToLoop()
  }
  return unknownFormat === null ? null : { unknownFormat }
}

export interface FindGateOptions {
  signal?: AbortSignal
  /**
   * Bytes to see in place of the file's at `fileOffset`, in memory only: an
   * installed, patched binary is re-checked by putting back the `original` its
   * `version.json` recorded (the gate no longer opens with a call there).
   */
  substitute?: { fileOffset: number; bytes: Buffer }
  /** Tests only: the read window (default 8 MB; must exceed the 512-byte overlap). */
  windowBytes?: number
}

/**
 * Find the dictate gate in the executable at `file`, whose platform says it is
 * `expected`. Never throws for an unexpected file: every "no" is a reason.
 */
export async function findDictateGate(
  file: string,
  expected: GateArch,
  opts: FindGateOptions = {}
): Promise<GateMatch> {
  const fh = await fsp.open(file, 'r')
  const sub = opts.substitute
  /** A positional read with `substitute` laid over it. */
  const readCode = async (position: number, length: number): Promise<Buffer> => {
    const buf = await readAt(fh, position, length)
    if (sub) {
      const from = Math.max(position, sub.fileOffset)
      const to = Math.min(position + buf.length, sub.fileOffset + sub.bytes.length)
      if (from < to)
        sub.bytes.copy(buf, from - position, from - sub.fileOffset, to - sub.fileOffset)
    }
    return buf
  }
  try {
    const { size } = await fh.stat()
    const arch = archOfHeader(await readAt(fh, 0, 4096))
    if (arch === null) return { found: false, reason: 'the executable format is not recognised' }
    if (arch !== expected) {
      return { found: false, reason: `the executable is ${arch}, not the expected ${expected}` }
    }
    const windowBytes = opts.windowBytes ?? WINDOW_BYTES
    if (windowBytes <= OVERLAP_BYTES * 2) throw new RangeError('windowBytes too small')
    const image = await findImage(fh, size, windowBytes, opts.signal)
    if (!image) return { found: false, reason: 'no compiled-code image was found' }
    if ('unknownFormat' in image) {
      return {
        found: false,
        reason: `the compiled-code image is format ${image.unknownFormat}, which this ClaudeUI cannot read`,
        matcherBound: true
      }
    }

    const gates: Shaped[] = []
    const scan = arch === 'x64' ? x64GatesIn : arm64GatesIn
    const step = windowBytes - OVERLAP_BYTES
    for (let off = 0; off < image.codeSize; off += step) {
      throwIfAborted(opts.signal)
      const len = Math.min(windowBytes, image.codeSize - off)
      const win = await readCode(image.codeStart + off, len)
      const isLast = off + len >= image.codeSize
      // Each anchor is claimed by exactly one window: the one whose first `step` bytes hold its start.
      gates.push(...scan(win, off, 0, isLast ? win.length : step, image.codeSize))
      if (isLast) break
      await yieldToLoop()
    }
    if (gates.length !== 1) {
      return {
        found: false,
        reason: gates.length === 0 ? 'the pattern was not found' : 'the pattern is ambiguous',
        matcherBound: true
      }
    }
    const { start, end } = gates[0]
    const replacement = branchBytes(arch, start, end)
    const fileOffset = image.codeStart + start
    const original = await readCode(fileOffset, replacement.length)
    return { found: true, patch: { arch, fileOffset, original, replacement } }
  } finally {
    await fh.close()
  }
}

/**
 * Write `patch` into `file` (a copy, never an executable that has run): the
 * bytes at the offset must still be the ones the matcher read.
 */
export async function applyGatePatch(file: string, patch: GatePatch): Promise<void> {
  const fh = await fsp.open(file, 'r+')
  try {
    const now = await readAt(fh, patch.fileOffset, patch.original.length)
    if (!now.equals(patch.original)) {
      throw new Error('the bytes to patch changed after they were matched')
    }
    await fh.write(patch.replacement, 0, patch.replacement.length, patch.fileOffset)
  } finally {
    await fh.close()
  }
}
