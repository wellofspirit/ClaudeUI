#!/usr/bin/env bun
/**
 * `bun scripts/verify-claude-install.mjs`: the CI step ADR-127 adds on every
 * runner. Fails (exit 1) unless the manifest's tested Claude Code is in the
 * managed store, its `version.json` lists the `dictate` patch, a fresh quick
 * test answers `dictate`, and the patched bytes are exactly the one gate the
 * matcher finds in the official binary. The work is
 * `src/core/harness/install/claude-verify.ts`; it changes nothing.
 *
 * A host ClaudeUI cannot install Claude Code on (no reviewed release) exits 0
 * with a skip line, as `ensure-claude` does.
 */
import { harnessManifest } from '../src/core/harness/manifests.ts'
import { harnessInstallable } from '../src/core/harness/installable.ts'
import { checkClaudeInstall } from '../src/core/harness/install/claude-verify.ts'

const tag = '[verify-claude-install]'
if (!harnessInstallable('claude')) {
  console.log(
    `${tag} skipped: no reviewed Claude Code release for ${process.platform}-${process.arch}`
  )
  process.exit(0)
}
const version = harnessManifest('claude').tested
const { problems, notes } = await checkClaudeInstall(version)
for (const note of notes) console.log(`${tag} ${note}`)
if (problems.length > 0) {
  for (const problem of problems) console.error(`${tag} FAILED: ${problem}`)
  process.exit(1)
}
console.log(`${tag} Claude Code ${version} (${process.platform}-${process.arch}): ok`)
