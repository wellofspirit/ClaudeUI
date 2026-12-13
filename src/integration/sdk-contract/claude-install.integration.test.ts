/**
 * Layer 4: the managed Claude Code copy against ADR-127's promise (fix-check A):
 * the store's Tested version lists the `dictate` patch, answers `dictate` in a
 * fresh quick test, and its patched bytes are exactly the one gate the matcher
 * finds in Anthropic's bytes (the recorded original put back in memory). This
 * is the real-bytes check no unit fixture can make: no Anthropic bytes are
 * committed. CI runs the same check as its own step
 * (`scripts/verify-claude-install.mjs`).
 *
 * Gated behind CLAUDE_INTEGRATION_TESTS=1; skipped, with the reason, when the
 * Tested version is not installed here.
 */

// @vitest-environment node

import { describe, expect, it } from 'vitest'
import { harnessManifest } from '../../core/harness/manifests'
import { readInstallRecord } from '../../core/harness/store'
import { checkClaudeInstall } from '../../core/harness/install/claude-verify'

const TESTED = harnessManifest('claude').tested
const SKIP = !process.env.CLAUDE_INTEGRATION_TESTS || !readInstallRecord('claude', TESTED)

describe.skipIf(SKIP)(`the managed Claude Code ${TESTED}`, () => {
  it('is patched at the one gate, and answers dictate', async () => {
    const { problems, notes } = await checkClaudeInstall(TESTED)
    expect(problems).toEqual([])
    expect(notes).toContain('quick test: dictate answers')
  }, 120_000)
})
