# Claude Code bump checklist

Authoritative procedure: `docs/protocol-cc/12-maintenance.md` §12.1. The design: ADR-127
(`docs/adr/harness-installs.md`). Since 2.1.339 Anthropic's binary is compiled ahead of time
(a `BUNAOT01` image): there is no JavaScript to extract or patch. ClaudeUI installs the official
binary into its managed store and changes one instruction, the gate in front of cli.js's own
`dictate` control request, at install time. This list is what past bumps forgot; it does not
replace §12.1.

## Find the target

- `npm view @anthropic-ai/claude-code dist-tags` — `latest` is the target unless the owner says
  otherwise (`curl -s https://downloads.claude.ai/claude-code-releases/latest` agrees). Read the
  CHANGELOG range between the pin and the target before touching anything.
- Server-side rollouts (e.g. the auto-mode default) are not in the changelog. If the owner says
  upstream behaviour changed, take it as a lead to verify, not a claim to rebut from the changelog.

## Files that move with the pin

- `src/shared/harness-manifests/claude.json`: `tested`, and `floor` only on the owner's word. Each
  of the six keys (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-arm64`,
  `win32-x64`) gets `binarySha256` and `size` from
  `https://downloads.claude.ai/claude-code-releases/<version>/manifest.json` (`checksum`, `size`;
  the musl keys are not used). Download each binary and check its SHA-256 yourself before pinning.
- macOS: the signing Team ID is still `Q6L2SF6YDW` (`codesign -dv` on the darwin binary);
  `ANTHROPIC_TEAM_ID` in `src/core/harness/install/sources.ts` otherwise.
- Tests that hard-code the version string: `grep -rn "<old version>" src --include=*.test.ts`.
- Protocol docs: `docs/protocol-cc/README.md` version banner, "verified against" notes. Doc 14
  (auto-mode classifier) is frozen at 2.1.334, the last JavaScript build.
- The model catalog mirror (context windows, aliases, pricing, default effort):
  `docs/protocol-cc/13-context-window.md` §13.5. With no JavaScript left, diff the `initialize`
  reply's catalog and the binary's strings against the mirror, in full: a half-mirrored catalog
  shipped once.

## The dictate gate, on all six keys

1. Run the shipping matcher (`src/core/harness/install/claude-dictate-gate.ts`, `findDictateGate`)
   against every key's official binary, not only the host's. Each must find exactly one gate; note
   the file offset, original and replacement bytes, and where the branch lands. A unique match can
   still be wrong: on 2.1.353 revision 1 landed at +68 on arm64 (a handler slow path, SIGSEGV).
   A key with none is a skipped patch for its users (on-device voice):
   tell the owner before pinning.
2. `bun run update-claude` installs the new Tested into the managed store through the real
   installer: download, digest, Team ID, the differential quick test, the patch, the quick test
   again. Its output names the patch or why it was skipped.
3. `bun scripts/verify-claude-install.mjs`: installed, `dictate` listed, a fresh quick test answers,
   and the patched bytes are exactly the one gate the matcher finds. CI runs it on every runner, so
   it is the only x64 proof before merge on a Mac.
4. Live: a dictation through the patched binary with real audio (the arc's `dictate_probe` recipe in
   12-maintenance §12.1; the active account's token read by a script, never echoed; an
   entry-level model for any model call).
5. Run the same offline `dictate` probe against the official binary: it must still answer
   `unsupported_request`. If upstream opened the gate itself, the installer records
   `patches: ['dictate']` with no `patch` field, and the patch can go: tell the owner.

## Suites

- `bun run test` (unit, component, e2e) and `CLAUDE_INTEGRATION_TESTS=1 bun run test:integration
src/integration/sdk-contract` against the managed Tested copy (the suites resolve it through
  `locateClaudeLaunch`; `claude-install.integration.test.ts` is the real-bytes patch check).
- `src/main/__tests__/cli-permission-tells.test.ts` scans the managed binary for the auto-mode
  wording ClaudeUI matches. It skips without the Tested copy: install it first.
- The live suites authenticate as whatever login the binary finds. An expired default login makes
  every live test fail like a regression: use 12-maintenance §12.1's token recipe.
- To tell "ClaudeUI's copy is broken" from "the test or the login is broken", run the same suite
  with `CLAUDEUI_CLAUDE_CLI=<official binary>`.
- Treat a flaky failure as real until a repeated run proves otherwise.
- Once per floor change, run the Claude suites against the floor version too (2.1.334 today:
  JavaScript, no patch, on-device voice).

## When the matcher misses or lands in the wrong place

- ADR-127 §3 and 01-transport §1.12: after the inline `x === "dictate"` compare and opening call,
  check for an immediate boolean first. In 2.1.353 both mismatches jump to the same next case;
  `cbz w0` (arm64, handler +8) or `test eax,eax; je rel32` (x64, +13) must satisfy
  `call start + 0x80 < reject < next case < code end`. Never fall back to the legacy scan for a
  malformed predicate. The inlined gate still requires at least two branches to one reject block.
- Re-derive with a disassembler on the new build. Keep the shipping matcher byte and bit patterns
  only, with exactly one match across all shapes or no patch. Bump `GATE_MATCHER_REVISION`, add
  hand-assembled positive and negative fixtures to `claude-dictate-gate.test.ts` (never Anthropic's
  bytes), and run the revised matcher on all six keys of both the previous pin and the candidate.
- Never widen the patch beyond the gate's opening instruction.
