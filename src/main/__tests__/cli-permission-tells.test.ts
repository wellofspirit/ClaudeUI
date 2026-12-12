/**
 * @vitest-environment node
 *
 * Pins the strings ClaudeUI recognises in Claude Code's auto-mode fallbacks against the tested
 * Claude Code binary (ADR-105 §3, slice B-3c).
 *
 * The frame of a denied `hand_back` carries no flag for "the classifier refused" or "the classifier
 * gave no verdict": `handBackReviewOf` tells them apart by cli.js's own wording. A Claude Code bump
 * that rewords one would silently downgrade a flagged report to a note (the other tell still
 * matches), so this fails loudly instead, in the harness bump's gates. The constants are imported
 * from the source, not copied, so the test cannot drift from what the code matches.
 *
 * Since 2.1.339 the binary is compiled ahead of time (ADR-127): no cli.js text is left, but the
 * string constants are, in the image's pool as JavaScriptCore keeps them: Latin-1 for an 8-bit
 * string, UTF-16LE for a 16-bit one (a string holding any character above U+00FF). The binary is
 * ClaudeUI's managed copy of the tested version in the developer's real store
 * (`CLAUDEUI_TEST_HARNESS_STORE`); without it the suite skips, saying so. CI installs it first.
 */

import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { harnessManifest } from '../../core/harness/manifests'
import {
  CLASSIFIER_UNAVAILABLE_REASON,
  COULD_NOT_EVALUATE_REASON,
  NO_VERDICT_MESSAGE_TELL,
  NO_VERDICT_STREAK_REASON,
  REFUSED_MESSAGE_TELL,
  TRANSCRIPT_TOO_LONG_CODE
} from '../../core/services/claude-permission-decision'

const TESTED = harnessManifest('claude').tested
const STORE = process.env.CLAUDEUI_TEST_HARNESS_STORE
const BINARY = STORE
  ? path.join(
      STORE,
      'claude',
      TESTED,
      process.platform === 'win32' ? 'bun-claude.exe' : 'bun-claude'
    )
  : ''
const PRESENT = BINARY !== '' && fs.existsSync(BINARY)

/** Each spelling JavaScriptCore may keep `text` in. */
function encodings(text: string): Buffer[] {
  const forms = [Buffer.from(text, 'utf16le')]
  if ([...text].every((c) => c.charCodeAt(0) <= 0xff)) forms.push(Buffer.from(text, 'latin1'))
  return forms
}

const WINDOW = 8 * 1024 * 1024

/** Which of `needles` occur in `file`: one pass, 8 MB windows overlapping by the longest needle. */
function findAll(file: string, needles: Buffer[]): boolean[] {
  const found = needles.map(() => false)
  const overlap = Math.max(...needles.map((n) => n.length))
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(WINDOW + overlap)
    let carry = 0
    for (let position = 0; ;) {
      const read = fs.readSync(fd, buf, carry, WINDOW, position)
      if (read === 0) break
      const view = buf.subarray(0, carry + read)
      needles.forEach((needle, i) => {
        if (!found[i] && view.includes(needle)) found[i] = true
      })
      position += read
      carry = Math.min(overlap, view.length)
      view.copy(buf, 0, view.length - carry)
    }
  } finally {
    fs.closeSync(fd)
  }
  return found
}

const WORDING: Array<[string, string]> = [
  ['refusal tell (message, yGt refused)', REFUSED_MESSAGE_TELL],
  ['no-verdict tell (message, yGt / Tvn / transcript too long)', NO_VERDICT_MESSAGE_TELL],
  ['"could not evaluate" reason (RHn)', COULD_NOT_EVALUATE_REASON],
  ['"classifier unavailable" reason (fFe)', CLASSIFIER_UNAVAILABLE_REASON],
  ['no-verdict streak reason (CHn)', NO_VERDICT_STREAK_REASON],
  ['transcript-too-long code', TRANSCRIPT_TOO_LONG_CODE]
]

describe('Claude Code auto-mode fallbacks ClaudeUI recognises', () => {
  const title = PRESENT
    ? `in the tested binary (${TESTED})`
    : `skipped: Claude Code ${TESTED} is not in the managed store (bun run ensure-claude)`
  describe.skipIf(!PRESENT)(title, () => {
    // ~330 MB: scanned once for every needle.
    const forms = WORDING.map(([, text]) => encodings(text))
    const hits = PRESENT ? findAll(BINARY, forms.flat()) : []
    let next = 0
    const foundFor = forms.map((f) => {
      const any = hits.slice(next, next + f.length).some(Boolean)
      next += f.length
      return any
    })

    it.each(WORDING.map(([what, text], i) => [what, text, i] as const))(
      '%s is still in the binary, as ClaudeUI matches it',
      (_what, text, i) => {
        expect(
          foundFor[i],
          `Claude Code ${TESTED} no longer contains ${JSON.stringify(text)}: update claude-permission-decision.ts (and docs/protocol-cc/14 §11) for the new wording`
        ).toBe(true)
      }
    )
  })
})
