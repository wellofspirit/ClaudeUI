#!/usr/bin/env bun
/**
 * `bun run ensure-antigravity` / `update-antigravity`: install the tested
 * Antigravity CLI into ClaudeUI's managed store (ADR-082 §8). The work is
 * `./ensure-harness.mjs`, over the app's own installer; see there for the
 * flags. Not part of `postinstall`; on Windows it skips (ClaudeUI does not run
 * Antigravity there yet).
 */
import { runEnsure } from './ensure-harness.mjs'

await runEnsure('antigravity')
