# Antigravity (agy) bump checklist

Wire notes: `docs/protocol-agy/README.md`. ClaudeUI drives the unmodified `agy acp`; assess
compatibility at its supported interfaces (ADR-124), not from a binary diff.

## Research

- Read the release notes and `agy changelog` across the range, especially ACP, hooks, MCP and
  `conversations clean`. Re-read the Antigravity Additional Terms §6 **before adopting**; revisit
  ADR-124 if the boundary moved. Do not quote the Terms in public docs.
- Compare the advertised modes/options, hook decisions that really raise permission requests,
  the busy-refusal text and the per-conversation database/brain layout. A successful launch or
  a matching ACP version says nothing about those contracts.

## Files that move with the pin

- Before reviewing the new release's digests into the manifest, verify its binary on macOS
  with `codesign --verify --strict` against the Developer ID requirement for Google's team
  `EQHXZ8M8AV` (`src/core/harness/install/macos-codesign.ts`). The installer makes this check
  for an untested version, **not** after that version becomes the tested pin.
- `src/shared/harness-manifests/antigravity.json`: move `tested` and `floor` together. Review the
  release's six asset names (macOS and Linux tarballs, Windows zips; arm64 and x64) and `archiveSha256` values against the GitHub release
  API's `assets[].digest` for `google-antigravity/antigravity-cli` (tag `<version>`, no `v`),
  checking each downloaded archive, the Windows zips too (the installer does no Authenticode check, so the
  digest is the only proof there). No `SHA256SUMS` file. Live sessions
  and dispatch targets check `initialize.agentInfo.version` against the manifest floor before
  new/resume; an older or unreadable version is refused. The H4 table assumes that floor.
- Update the tested-version stamps in `docs/protocol-agy/README.md`. Separate behaviour verified
  on the new pin from historical findings; publish wire behaviour and ClaudeUI design only.

## Isolation and mandatory re-probes

- Give every ACP probe, including a mere list, an explicit isolated `--gemini-dir`. Never use
  the real `~/.gemini`. agy alone uses the existing sign-in; never login, logout, `authenticate`
  or read credentials. Set `AGY_CLI_DISABLE_AUTO_UPDATE=true`. Keep paid turns few and use
  `gemini-4-hydrogen` with effort `low`.
- On **every bump**, re-probe `PreToolUse`: nonzero exit, garbage, truncated JSON, unknown decision,
  timeout, missing binary, lone-surrogate output, `{}`, empty stdout and a well-formed deny control.
  Record whether the call ran, the ACP status/output, and what appeared only in agy's log.
- Re-probe the H4 `force_ask` table by **root vs child**, tool and mode (`default`, `plan`,
  `accept-edits`, `auto`). Verify a request surfaces and rejecting it blocks the effect; distinguish
  native asks from hook-triggered asks using a control. Record unprobed cells as such; do not expand
  the gate allowlist on the strength of an advertised capability.
- `clean` has **no** `--gemini-dir` on the old pin. Check the new help first. Only under a
  private `HOME` pointing `.gemini` at the isolated directory, confirm a dry run finds the exact
  fixture id before allowing a real clean. Do not substitute the real HOME if isolation fails.
- Create a disposable root with a subagent. Compare `agy conversations clean --dry-run <root>`
  and `--yes <root>` output against `src/core/antigravity/__tests__/agy-clean-fixtures.ts`.
  Check the main and child rows and the not-found diagnostic; a changed table can stop deletes
  or leave child brains behind. Verify the parser, don't loosen the deletion checks (ADR-025).
- Re-probe the disk outcome (P-D3): before, exactly one `conversations/<id>.db` per conversation;
  after, the matched databases gone but `brain/<id>/` left alone for root and child. ClaudeUI
  only removes a brain after confirming its database is gone (for a ghost also require agy's own
  not-found answer). Confirm link targets survive; state which hosts' HOME isolation was tested.
- Steer while a question/approval is pending. Check the **second** prompt gets `-32603` with
  wording about waiting for a permission or question answer; the running prompt must stay open
  until the original question is answered. If it changes, revisit the matcher in
  `src/core/antigravity/agy-runner.ts` and the fixture in `src/core/antigravity/__tests__/AntigravitySession.test.ts`.

- Windows: re-run the Windows hook probe on the new binary, in an isolated profile (`HOME` and `USERPROFILE`
  both pointing at a scratch folder, `--model gemini-4-hydrogen-low`). Check that agy still runs a hook as
  `cmd /s /c "<command>"` without `/d`; that a printed decision with CRLF is honoured and a deny's reason
  reaches the model; that a hook error and a second erroring handler still behave as ADR-126's Windows
  subsection records; that a `cmd.bat` in the workspace defeats the hook without
  `NoDefaultCurrentDirectoryInExePath=1` and not with it; that a 24 KB payload needs no stdin drain; and the
  entry matrix (switch off, runtime ok, crash, missing script, missing runtime, unset variable, a path with
  spaces, `&`, `%`, parentheses and a non-ASCII segment) against the real entry strings. Also confirm
  `session/list` still answers `/C:/…` cwds and `conversations clean` still reads `USERPROFILE`. The entry
  self-test (`agy-entry-selftest.ts`) must pass on the new binary.

- Re-probe an image read (`read_file` on a PNG, isolated `--gemini-dir`). Check that the completed update still
  answers `Showing binary file of type image/png` with the path in `locations` and `rawInput.Path`, or whether
  agy now sends image content itself. `src/core/antigravity/agy-read-image.ts` depends on the marker and
  `IMAGE_READ_TOOLS`.

- Re-capture `agy usage --json` (the quota the usage popup and dashboard show, `src/core/antigravity/agy-quota.ts`).
  Check `status`, `command.data.groups[].buckets[]` with `id`, `window`, `remaining_fraction` and
  optional `reset_time` (omitted on 1.6.1 or the epoch on 1.5.25), that it still takes no `--gemini-dir`, and replace
  `src/core/antigravity/__tests__/fixtures/agy-usage-<version>.json` if the shape moved.

## Gates

- `postinstall` and `bun run ensure` install the tested managed copy on every host with a manifest asset
  (macOS, Linux and Windows).
  `bun run update-antigravity` reinstalls it after a bump. The suite does not select that
  copy automatically: set `CLAUDEUI_ANTIGRAVITY_CLI` to the executable just installed.
- `AGY_INTEGRATION_TESTS=1 bun run test:integration src/integration/antigravity`. Check that
  actual model calls ran; a skipped suite has not passed. Keep other agy runs closed: the suite
  attempts one isolated `session/new` (no prompt) and runs files serially. This may reduce the
  risk of upstream #1959; it does not confirm a refresh. Report skips and untested platforms.
- Real-app verifier with isolated agy data: a tool approval and denial, steer/cancel, child,
  MCP and hosted tools, reopen with usage, and delete a disposable conversation. Exercise both
  dispatch directions, including target hand-back and continuation. Record evidence and gaps.
