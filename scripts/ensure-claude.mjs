#!/usr/bin/env bun
/**
 * `bun run ensure-claude` / `update-claude`: install the tested Claude Code into
 * ClaudeUI's managed store, with the install-time `dictate` patch (ADR-127). The
 * work is `./ensure-harness.mjs`, over the app's own installer; see there for
 * the flags.
 */
import { runEnsure } from './ensure-harness.mjs'

await runEnsure('claude')
