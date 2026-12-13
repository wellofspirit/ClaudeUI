---
name: bump-harness
description: Bump or adopt a new version of an engine ClaudeUI drives — Claude Code (the official binary in ClaudeUI's managed store, with the install-time dictate-gate patch), opencode, pi or Antigravity. Use whenever asked to "bump <engine> to latest", check whether a new harness release is worth adopting, re-pin a harness, fix the dictate patch when a Claude Code update breaks it, or verify a harness version works. Carries the owner's standing bump contract, the gate order, per-engine checklists and the traps past bumps fell into.
---

# Bump a harness

The owner's bump requests are one line ("bump cc cli to latest version and fix all tests and run
test harness"). Everything below is what that line means. Do not ask the owner to restate it.

The workflow (who reads, implements, verifies, reviews; the gates; the design consult and the exit
gate) is the `orchestrate` skill with ADR-026 (`docs/adr/development-workflow.md`), which
also holds the rules for all work in this repo — live evidence over source reading, real-provider
testing on entry-level or free models with isolated homes, one worktree per arc, settled rulings
stay settled, reporting every gap. Read both first. This skill adds only what is specific to bumps.

## The contract

1. **Scope.** The latest release of the engine named, nothing else. "Bump Claude Code" means
   Claude Code only, pinned in one place (`src/shared/harness-manifests/claude.json#tested`,
   ADR-127). "Check the other harnesses" means a compatibility report first, not a bump.
2. **Research first, decide once.** Before changing anything, read the upstream changes between the
   current pin and the target (changelog, release notes, `git diff <old-tag> <new-tag>` in
   `vendor/<engine>-src`) and list every decision the owner must make, all in one message. Re-check
   the latest version right before implementing: upstream moves while decisions wait.
3. **Probe both binaries.** For Claude Code, an engine-behaviour question is probed on Anthropic's
   official binary and on ClaudeUI's patched copy (ADR-026's live-evidence rule).
4. **Every platform.** The dictate-gate matcher runs against all six Claude Code keys, not only
   the host's: the compiled code differs per platform within one version.
5. **The patch must still earn its place.** On every bump ask whether upstream now serves `dictate`
   to ClaudeUI's entrypoint itself; propose removing the patch if so. The product rule: with an
   unpatched binary the chat works and voice is on-device (ADR-101, ADR-127).
6. **One PR per bump batch.** Several engines bumped together go in one branch and one PR, one
   commit per item.

## Bump gates

These come before the orchestrate skill's checks and ADR-026 › Gates:

| #   | Gate                                  | How                                                                                     |
| --- | ------------------------------------- | --------------------------------------------------------------------------------------- |
| 0   | The installer installs and patches it | `bun run update-claude`, then `bun scripts/verify-claude-install.mjs`; Claude Code only |
| 1   | The dictate gate on every platform    | the matcher against all six keys (`references/claude-code.md`); Claude Code only        |
| 2   | The engine's own suite                | per engine, in the checklist; zero unexplained skips                                    |
| 3   | Real-app verifier drive               | the engine checklist names what to exercise                                             |

A suite that reports skipped tests has not passed. Find out why each test skipped (missing env
flag, HOME redirected, engine not installed, platform gate) and either run it or name the gap in
the PR.

## Per-engine checklists

- Claude Code → `references/claude-code.md`
- opencode → `references/opencode.md`
- pi → `references/pi.md`
- Antigravity → `references/antigravity.md`

Each lists the files that must move with the pin and links to the procedure that already exists
for that engine. Follow the linked procedure; the checklist is what past bumps forgot.

## Before you start

- Read `references/traps.md`. Every item there cost a past bump hours.
- Check out the new tag in `vendor/<engine>-src` before reading upstream code. The checkout is
  gitignored and per machine; the manifest pin is the contract.
- Keep the ADR-026 handoff doc (`.work/<engine>-bump/handoff.md` in the bump's own worktree).

## Briefs

`references/kickoffs.md` says what a bump adds to the brief for each role (`Explore`, `orch-implementer`,
`orch-verifier`, `orch-reviewer`).

## Reporting to the owner

Version from → to, what broke, what was fixed, which gates ran with their exact counts, and every
gap (platform not run, tests skipped, live path not exercised). Open decisions as a numbered list,
each with a recommendation.
