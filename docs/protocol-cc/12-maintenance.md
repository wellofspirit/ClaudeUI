# 12 — Maintenance

How to keep this documentation and the harness in sync with upstream cli.js.

---

## 12.1 When upstream cli.js version bumps

Trigger: Claude Code's tested version (`src/shared/harness-manifests/claude.json#tested`) changes. The `bump-harness` skill (`.claude/skills/bump-harness/`) carries the gate order; this section is the protocol side. Since 2.1.339 the binary is compiled ahead of time (01 §1.12): there is no cli.js text, so no minified names or char offsets to drift, and research works from the string literals that survive in the image's string pool, `--help`, the `initialize` reply and live probes. A bump invalidates our assumptions about:

- The `dictate` gate's machine code, which the install-time patch rewrites (01 §1.12, 07 §7.3)
- Control-request subtype names (rarely change, but possible)
- Stream-json message shapes (additive changes common, breaking changes rare)
- CLI flag set (additive — rarely removed)

### Step-by-step

1. **Pin the new version and install it**

   In `src/shared/harness-manifests/claude.json`, set `tested` (move `floor` only when the floor rule says so), and for each of the six platform keys (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-arm64`, `win32-x64`) copy `checksum` and `size` from `https://downloads.claude.ai/claude-code-releases/<version>/manifest.json` into `binarySha256` and `size`. The installer refuses a Tested download that does not match them.

   ```bash
   bun run ensure-claude      # installs the new Tested version into the managed store, patched
   ```

   It prints the install's `notice` when the patch was skipped: that is a bump failure, not a warning (step 2). Grep the tests for the old version string too (`grep -rn "<old>" src --include=*.test.ts`).

2. **Run the matcher on all six keys**

   The patch must apply on platforms this machine cannot run. Download the six binaries (each checked against the manifest's `checksum`) and run `findDictateGate` from `src/core/harness/install/claude-dictate-gate.ts` on each, with the key's architecture (a short bun script that imports it is enough). Each must report exactly one gate, and the file header's architecture must be the key's. No match, or more than one, means that platform would install the official binary with the patch skipped and on-device voice: find out why, and either extend the matcher (with synthetic fixtures in `src/core/harness/install/__tests__/claude-dictate-gate.test.ts`; never commit Anthropic's bytes, and bump `GATE_MATCHER_REVISION`) or record the gap. On macOS, confirm the new binary's Team ID (`codesign -dv --verbose=2 <binary>`) still equals `ANTHROPIC_TEAM_ID` in `src/core/harness/install/sources.ts`.

3. **Verify the installed copy, then the live `dictate` path**

   ```bash
   bun scripts/verify-claude-install.mjs
   CLAUDE_INTEGRATION_TESTS=1 bun run test:integration src/integration/sdk-contract
   ```

   The first is the CI step every runner runs: the Tested version is installed, `version.json` lists `dictate`, a fresh offline quick test answers `dictate`, and the patched bytes are exactly the one gate the matcher finds in the official bytes. The second includes the same check (`claude-install.integration.test.ts`). Both are offline: they prove the code after the gate runs, not transcription. Then probe `dictate` live on the patched copy with a real sign-in: `start`, a few seconds of recorded speech as `audio` requests of at most 64,000 bytes, `stop`; the `stop` reply must hold the spoken words (07 §7.3). In the app, Settings › Harnesses must show the Claude Code row as "ClaudeUI's copy … · cloud voice".

4. **Re-verify the assistant-snapshot ordering contract**

   The `sdk-contract` run in step 3 also covers it. No credentials and no network — it plays a canned SSE stream from a localhost
   server against an isolated `HOME`. It pins the invariant
   `src/core/services/claude-item-stream.ts` depends on: one single-block
   `assistant` line per content block, sharing `message.id`, emitted after the
   block's last delta and before its `content_block_stop`
   (`docs/protocol-cc/05-stream-events.md` §5.9). If this fails, the lifecycle's
   block placement is wrong for the new version — fix it and update §5.9 and
   `03-inbound-messages.md` §3.3 together.

5. **Re-verify the inbound message type set**

   Run a real session with DEBUG_SDK=1 and wireLogCapacity=5000:

   ```bash
   DEBUG_SDK=1 bun run dev
   # exercise a complex turn
   ```

   Dump `queryHandle.wireLog()` after the turn. Grep for `type` values that aren't in `docs/protocol-cc/03-inbound-messages.md`. Any new type → document it. With no source to diff, the wire log and the changelog are the main sources: a schema that exists but never fires in your session stays unseen.

6. **Re-verify the inbound control_request subtype set**

   Same wire log dump. Filter for `type === 'control_request'` (inbound). Grep for subtypes. Any new subtype → document in `docs/protocol-cc/08-control-inbound.md`. Also add a handler in `src/core/sdk/query.ts::handleControlRequest()` if it needs a real response (don't leave it on the unknown-subtype fallback).

7. **Re-verify CLI flags**

   Run the installed binary with `--help` to dump the flag catalog:

   ```bash
   ~/.claude/ui/harnesses/claude/<version>/bun-claude --help
   ```

   Diff against `docs/protocol-cc/02-cli-flags.md`. New flags → document. Hidden options cannot be read from source any more; search the binary's strings for a suspected name.

8. **Re-run the test suites**

   ```bash
   bun run test:unit
   bun run test:component
   bun run test:e2e
   bun run test:integration    # exercises real cli.js contracts
   ```

   `src/main/__tests__/cli-permission-tells.test.ts` (unit) searches the managed Tested binary's bytes for the auto-mode wording ClaudeUI matches, so a reworded string fails there; it skips, saying so, when the Tested version is not installed.

   The live suites authenticate as whatever login the spawned binary finds. On a
   machine where ClaudeUI manages the accounts, the default `~/.claude` login can be
   long expired: every session then answers `authentication_failed` as plain
   assistant text, and the suites fail at their first "used the tool" check,
   which looks like a wire break. Hand the harness the active ClaudeUI account's
   **access** token in `CLAUDE_CODE_OAUTH_TOKEN`, read by a script and never echoed.
   cli.js takes that credential with `refreshToken:null`, so it cannot rotate the
   refresh token the app's vault holds.

   The integration project is the one that catches real-world wire drift. `CLAUDEUI_TEST_MODEL` picks a cheaper model for the live suites.

9. **Re-verify the context-window mirror**

   New model generations and alias remaps land in cli.js's context-window
   resolver before anywhere else. Follow the drift check in
   `docs/protocol-cc/13-context-window.md` §13.5 and update
   `src/core/services/context-window.ts` if the implicit-1M model list or
   the `fable`/`opus` alias targets changed.

10. **Re-issue the session on the master protocol document**

    Update `docs/protocol-cc/README.md`'s version banner to the new cli.js version. Update any "verified against cli.js X.Y.Z" annotations in sub-docs.

11. **Re-verify the OAuth token endpoint, client id and refresh body**

    `src/core/services/claude-usage-api.ts`'s `CLI_OAUTH` block mirrors cli.js's
    own refresh exchange, and a wrong value there is silent: the refresh just
    returns 400 and the account reads as needing sign-in.

    ```bash
    BIN=~/.claude/ui/harnesses/claude/<version>/bun-claude
    # Each value CLI_OAUTH mirrors must still be in the binary; no output means gone or changed.
    grep -a -o -F "<CLI_OAUTH.tokenUrl>" "$BIN" | head -1
    grep -a -o -F "<CLI_OAUTH.clientId>" "$BIN" | head -1
    ```

    Through 2.1.334 the reads below were done in the JS (`TOKEN_URL:"…"`, `CLIENT_ID:"…"`, the
    `grant_type:"refresh_token"` body and the functions named here). An AOT build keeps the string
    constants, in the image's pool (Latin-1, or UTF-16LE for a string with a character above U+00FF), but
    not the object literals or function bodies around them: confirm each value is still present by string
    search, and confirm the shapes with a live sign-in and refresh (`src/core/auth/__tests__/claude-oauth.test.ts`
    pins what ClaudeUI sends). Several client ids appear; the one ClaudeUI needs is the production config
    object's, whose `BASE_API_URL` is `https://api.anthropic.com` (the others belonged to a localhost object
    and to a second scope family, `DESIGN_CLIENT_ID`). The refresh posts JSON (a form-encoded body nearby was
    the unrelated gateway refresh).

    The same `CLI_OAUTH` block also carries the **login** the in-app multi-account
    sign-in performs (`src/core/auth/claude-oauth.ts`). Re-check, in the same
    production config object: `CLAUDE_AI_AUTHORIZE_URL`, `MANUAL_REDIRECT_URL`,
    `CLAUDEAI_SUCCESS_URL`, `ROLES_URL` and `BASE_API_URL` (→ `/api/oauth/profile`);
    the login scope list `kCr()` = `U([...c, ...gqe()])` just above it (and whether
    `PLUGINS_SCOPE_REGISTERED` still adds `user:plugins`, and whether
    `PRIVACY_CONSENTS_SCOPE_REGISTERED` still appends `user:privacy_consents:write` after the dedupe); the authorize params and
    their append order in `_Ln` (find it by `searchParams.append("code","true")`);
    the exchange body in `M_r` (by `grant_type:"authorization_code"`); PKCE/state in
    the class with `startOAuthFlow(` (verifier + state = base64url of 32 random
    bytes, loopback `/callback` on `127.0.0.1`); and what `ILn`/`ab` store under
    `claudeAiOauth` plus `bLn`'s `organization_type` → `subscriptionType` map.
    `src/core/auth/__tests__/claude-oauth.test.ts` pins every one of these. (Names and finds as of 2.1.334.)

12. **Re-verify the host-token contract (multi-account)**

    Multi-account spawns run on a token the app hands cli.js (02 §2.14, "Host-owned
    OAuth token"), and nothing on the stream fails loudly if cli.js changes how it
    reads one. Re-check, by string search in the new binary and then live: the `oauth_token_refresh` gate (through 2.1.334, find
    `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH)&&` — the entrypoint set beside it must
    still hold `claude-desktop`); the response schema (`reason:` next to
    `accessToken:o().nullable()`) and its reason enum (`["signed_out",`); the 401
    handler that calls the host and adopts a DIFFERENT token (`SDK getOAuthToken
callback returned the same expired token`); the env-token credential — search
    for `refreshToken:null,expiresAt:null` (2.1.317: two hits, one in the shared
    builder and one in the `CLAUDE_CODE_OAUTH_TOKEN` variant; the minified object
    it hangs off changes every version, so never grep the whole
    `accessToken:…,refreshToken:null` shape) — and the scopes,
    subscription and tier variables it reads; the `update_environment_variables`
    allowlist (`new Set(["CLAUDE_CODE_SESSION_ACCESS_TOKEN"`) and its
    `control_response` on a `request_id`; and the child-env scrub that keeps the
    token out of Bash and MCP children. 08 §8.7 and 06 §6.7 carry the 2.1.280
    offsets. In an AOT build the code shapes quoted here are gone; the message strings
    (`SDK getOAuthToken callback returned the same expired token`, the variable names)
    remain, and the multi-account live drive (a resumed session across accounts, a refresh
    on 401) is the proof.

---

## 12.2 When the SDK layer changes

Triggers: new `QueryHandle` method, new `QueryOptions` field, new inbound subtype we choose to handle explicitly.

1. **Update types** in `src/core/sdk/types.ts`.
2. **Update `query.ts`** (either `makeHandle()` for outbound, or `handleControlRequest()` for inbound).
3. **Update `docs/protocol-cc/07-control-outbound.md`** (outbound) or `08-control-inbound.md` (inbound).
4. **Update `01-transport.md` §1.13 (harness module map)** if the change affects public API or architecture.
5. **Add test coverage** — add or extend the appropriate test in `src/core/sdk/__tests__/` or `src/integration/`.

---

## 12.3 Research workflow (for agents or humans)

The docs in this directory were built by running focused bundle-analyzer passes over the extracted `vendor/claude-cli/cli.js`. These commands need a JS build (2.1.334 or older); an AOT build (2.1.339+) has no JS to analyze, so use string search on the binary, the wire log and live probes instead. When re-validating or extending:

### Finding a message emitter

```bash
# Text-only signature of the outgoing shape:
bundle-analyzer.cmd find vendor/claude-cli/cli.js '"type":"<msg-type>"'
# or with escaping:
bundle-analyzer.cmd find vendor/claude-cli/cli.js 'type.*<msg-type>'

# List all string literals in the neighborhood:
bundle-analyzer.cmd strings vendor/claude-cli/cli.js --filter <keyword> --near 200

# Drill into a specific function containing a match:
bundle-analyzer.cmd extract-fn vendor/claude-cli/cli.js <char-offset>
```

### Finding a control_request handler

Inbound (cli.js handling our request): search the string literal of the subtype near a `switch` or long `if/else if` chain.

```bash
bundle-analyzer.cmd find vendor/claude-cli/cli.js '"<subtype>"' --compact
```

Outbound (cli.js emitting to us): similar, but the neighborhood will have `writer.write({...})` or a similar JSON serialization call.

### Locating the stdin reader

```bash
bundle-analyzer.cmd find vendor/claude-cli/cli.js 'process.stdin'
```

Usually a single call site. `extract-fn` to read the parser.

### Locating the stdout writer

```bash
bundle-analyzer.cmd find vendor/claude-cli/cli.js 'process.stdout.write'
bundle-analyzer.cmd find vendor/claude-cli/cli.js '"\\n"'   # the trailing newline
```

### Zod schema locations

cli.js validates control_request payloads with Zod discriminated unions. Typical shapes:

```bash
bundle-analyzer.cmd find vendor/claude-cli/cli.js '"behavior"' --compact
bundle-analyzer.cmd find vendor/claude-cli/cli.js '.discriminatedUnion'
```

Extract the schema function at the offset to see the exact field constraints.

---

## 12.4 Verification test

The single-best smoke test for protocol correctness:

```bash
DEBUG_SDK=1 bun run dev
```

1. Start a new session.
2. Issue a prompt that triggers a tool call (e.g., "list the files in this repo").
3. Deny the tool call.
4. Retry with a different action.
5. Check the terminal where `bun run dev` is running:
   - No `unknown inbound control subtype` lines (means we got a new subtype we don't handle)
   - No timeout rejections on outbound requests
   - No unparseable JSON errors

Repeat for: interrupt mid-turn, permission mode change, MCP toggle, resume session.

---

## 12.5 Document drift check

Periodically (every few cli.js version bumps, or before a release):

1. Dump a real session's wire log with `wireLogCapacity: 5000`.
2. Compare against the catalog in this directory.
3. Look for:
   - Unknown `type` at the top level → update `03-inbound-messages.md`
   - Unknown `subtype` on `system` → update `04-system-subtypes.md`
   - Unknown `event.type` inside `stream_event` → update `05-stream-events.md`
   - Unknown `subtype` on inbound `control_request` → update `08-control-inbound.md`
   - Unknown top-level field on a known message → update the field table for that message
4. Commit updates with the verifying cli.js version in the message.

Don't let drift accumulate. Docs go stale faster than code.
