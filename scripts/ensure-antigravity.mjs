#!/usr/bin/env bun
/**
 * `bun run ensure-antigravity` / `update-antigravity`: install the tested
 * Antigravity CLI into ClaudeUI's managed store (ADR-082 §8). The work is
 * `./ensure-harness.mjs`, over the app's own installer; see there for the
 * flags. `postinstall` and `ensure` run this on every host; it skips with exit
 * 0 on a platform the manifest has no release for.
 */
import { runEnsure } from './ensure-harness.mjs'

await runEnsure('antigravity')
