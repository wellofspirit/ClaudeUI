# 01 — Transport

How we spawn `cli.js` and talk to it. Covers process layout, stdio pipes, newline-delimited JSON, environment variables, and startup sequencing. Everything above this layer (messages, control requests, MCP routing) rides on top of this.

See `src/core/sdk/query.ts`, `src/core/sdk/protocol.ts`, `src/core/sdk/args.ts`, `src/core/sdk/locate.ts`, and `src/core/sdk/wire-log.ts` for implementations.

---

## 1.1 Process model

```
┌─────────────────────────────────────────┐
│ ClaudeUI main process (Electron Node)   │
│                                         │
│ src/core/sdk/query.ts                   │
│   spawn(executable, [...args])          │
│   pipe:  stdin ─→ cli.js                │
│          stdout ←─ cli.js               │
│          stderr ←─ cli.js               │
└────────────────┬────────────────────────┘
                 │
                 ▼
┌─────────────────────────────────────────┐
│ cli.js (native subprocess)              │
│  Anthropic's Claude Code executable:    │
│  a Bun binary, compiled ahead of time   │
│  since 2.1.339                          │
└─────────────────────────────────────────┘
```

cli.js is not an interactive binary in this mode — it is a JSON-RPC-like protocol engine. It reads newline-delimited JSON off stdin, emits newline-delimited JSON on stdout, and writes human-readable diagnostics to stderr. This manual keeps the name cli.js for the program, whatever form the executable takes.

### The executable

ClaudeUI spawns Anthropic's official Claude Code executable directly: ClaudeUI's managed copy, `bun-claude[.exe]` (the name is kept from the rebundled builds), or a System install. No Node wrapper, no argv injection of a JS path:

```
<bun-claude> <flags>...
```

Through 2.1.334 the executable was a Bun standalone binary whose module graph carried cli.js as minified JS chunks, and ClaudeUI extracted, patched and rebundled them (ADR-006, retired). Since 2.1.339 Anthropic compiles the whole program ahead of time: the executable holds a `BUNAOT01` machine-code image and no JS source, so there is nothing to extract (§1.12). ClaudeUI runs the official bytes, with one instruction changed at install time to open cli.js's own `dictate` control request (§1.12, 07 §7.3; **ADR-127** in `docs/adr/harness-installs.md`). Everything cli.js needs at run time (ripgrep, its `.node` addons) rides inside the executable; ClaudeUI ships none of it.

Before ADR-006, ClaudeUI unwrapped `cli.js` and spawned it under Electron-as-Node (`ELECTRON_RUN_AS_NODE=1`) with a `Module._resolveFilename` shim redirecting Bun's virtual paths to our vendored locations — fragile against CI-baked absolute paths that the shim didn't cover.

### Where the binary lives on disk

The app carries no Claude Code, in development or packaged (ADR-127). Claude Code resolves like opencode, pi and Antigravity (ADR-082 §2): the env override, then the user's selection.

| Selection                                                      | Path                                                                                                                                                 |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| ClaudeUI's copy: Tested (default), Latest, or an exact version | `~/.claude/ui/harnesses/claude/<version>/bun-claude[.exe]`, beside `version.json` and `install.json` (`CLAUDEUI_HARNESS_STORE` moves the store root) |
| System                                                         | The `claude` harness detection found (`src/core/harness/detect/`), e.g. the upstream installer's `~/.local/bin/claude`                               |

Resolved by `resolveHarness('claude')` in `src/core/harness/resolve.ts`; `locateBunClaude()` and `locateClaudeLaunch()` in `src/core/sdk/locate.ts` delegate to it. When nothing resolves they return where the Tested copy would be, so the spawn error names that path. `locateCliJs()` is kept as a deprecated alias returning the same path — lingering external callers.

**Tested-pin bridge** (ADR-127): when the selection is the Tested version and it is not installed yet (an app update moved the pin), the resolver answers with the newest installed managed version in `[floor, ceiling)`, with the reason "Running Claude Code <x>: <tested> is not installed". Only when no managed version is installed is Claude Code unavailable. At core boot, `src/core/harness/install/claude-boot-install.ts` starts one background install of the selected or Tested version when it is missing (managed selection, no env override; a no-op under `CLAUDEUI_DISABLE_HARNESS_DETECTION=1`).

`CLAUDEUI_CLAUDE_CLI=<path>` overrides the selection, in dev and in a packaged build: the app spawns that binary instead (a relative path resolves against the cwd; a path that names no file falls back to the selection with one warning). This is how the app runs against Anthropic's unpatched binary. What the spawned binary can do is read from the `version.json` beside it (§1.12, "version.json `patches`"); the official binary and a System install have none, so the app treats them as unpatched.

### How the binary gets there

ClaudeUI's harness installer (`src/core/harness/install/`) downloads Anthropic's binary for the chosen version, checks its size and SHA-256 (and, for the Tested version, the reviewed digest in `src/shared/harness-manifests/claude.json`), checks Anthropic's signature on macOS, then applies the `dictate` patch when it can do so safely. Development runs the same installer: `bun run ensure-claude` (`postinstall` runs it) installs the Tested version, and `bun run update-claude` reinstalls it. Full details in §1.12 below.

---

## 1.2 Stdio wiring

```ts
spawn(executable, args, {
  cwd: options.cwd,
  env: buildEnv({ ...process.env, ...(options.env ?? {}) }),
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true
})
```

- `stdin` — we write newline-delimited JSON messages here (prompts + control_request + control_response)
- `stdout` — cli.js writes newline-delimited JSON messages here (assistant/user/system/result/stream_event + control_request + control_response + control_cancel_request)
- `stderr` — human-readable diagnostics. Never JSON; always a pass-through to `options.stderr` callback.

`windowsHide: true` suppresses the console window flash on Windows.

### Spawn override

Callers may pass `options.spawnClaudeCodeProcess` to substitute a custom launcher (containerized, sandboxed, etc.). SDK-parity hook. Signature:

```ts
;(opts: {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}) => ChildProcess
```

---

## 1.3 Wire format: newline-delimited JSON

**Every line is exactly one JSON object terminated by `\n`.** Both directions. No framing, no length prefix, no partial lines — cli.js's reader and ours both require the line to be complete when the `\n` arrives.

### Reader

`NdjsonReader` in `src/core/sdk/protocol.ts`:

- Accumulates chunks into a string buffer.
- Splits on `\n` inside the buffer. Leaves trailing partial line for the next `data` event.
- Skips empty lines (including surrounding whitespace).
- Calls `JSON.parse` on each complete line. Parse failures call `onError(err)` but do NOT terminate the stream — the next line still gets processed.
- Flushes the buffer on `end` if it contains any non-whitespace content.

### Writer

`NdjsonWriter` in `src/core/sdk/protocol.ts`:

- Writes `JSON.stringify(obj) + '\n'`.
- Silently no-ops after `stream.writable` flips false (post-close/post-error) — avoids spamming EPIPEs during teardown.

### Stability rules

- **Never** embed a literal newline inside a JSON string value if you can help it. JSON encodes `\n` as `\\n`, so this is fine with compliant encoders, but some minified readers are strict.
- **Never** write more than one JSON object per line. Splitting on `\n` counts on exactly-one-per-line.
- Each write must be complete before the next starts. `JSON.stringify + '\n'` in one `stream.write()` call does that — but beware of manual chunked writes.

---

## 1.4 Argv structure

```
<executable> <executableArgs>... <cliPath> <flags>...
```

Built by `src/core/sdk/args.ts::buildArgs()`. The prefix is always exactly:

```
--output-format stream-json --verbose --input-format stream-json
```

Everything else is optional, except `--forward-subagent-text`, which follows the stream flags on every spawn (02-cli-flags §2.1). See `docs/protocol-cc/02-cli-flags.md` for the complete flag reference.

**Flag order matters.** cli.js's parser is tolerant, but we mirror the upstream SDK's order exactly so future diffs against `sdk.mjs` stay clean. Never reorder without re-checking.

---

## 1.5 Environment variables

### Set by the harness at spawn time

| Var                                     | Source                                                  | Effect                                                                                                                                                                                                                                                                                                           |
| --------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLAUDE_CODE_ENTRYPOINT=claude-desktop` | `buildEnv()`, always (`APP_ENTRYPOINT`)                 | Claude Desktop's entrypoint. Also half of the `oauth_token_refresh` gate (08 §8.7).                                                                                                                                                                                                                              |
| `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`  | `buildEnv()`, always                                    | Since 2.1.345 a non-interactive run stops before continuing a session another account or API key started; this lets it continue (multi-account resumes across accounts on purpose). Older builds ignore it.                                                                                                      |
| `DISABLE_AUTOUPDATER=1`                 | The launch of ClaudeUI's managed copy (`resolve.ts`)    | Keeps cli.js's own updater from replacing the verified copy in the store; updates go through the installer (ADR-127). A System install keeps its own update policy.                                                                                                                                              |
| `CLAUDE_CODE_OAUTH_TOKEN` and four more | `buildEnv()`, multi-account without an endpoint profile | The active account's host-owned token with its scopes, plan, tier and `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH=1`, on Claude Desktop's contract (02 §2.14, "Host-owned OAuth token"). `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_CUSTOM_HEADERS` are removed. No readable token = the spawn is refused. |
| `DEBUG=1`                               | `buildEnv()` when `DEBUG_CLAUDE_AGENT_SDK` is set       | Enables cli.js's internal debug trace.                                                                                                                                                                                                                                                                           |
| `NODE_OPTIONS`                          | Deleted                                                 | Prevents the child from inheriting debug attach / loader flags that would confuse startup. Harmless under Bun but kept for defensive consistency.                                                                                                                                                                |

Historically the table also carried `ELECTRON_RUN_AS_NODE=1` (when we spawned cli.js under Electron-as-Node) and `NODE_PATH` (pointing the unwrapped cli.js at our `node_modules` for `ws`/`undici`/`ajv`/etc.). Both retired with ADR-006 — the rebundled Bun binary is self-contained. `buildEnv()` still exists and still supports the `options.env` overlay so callers can pass per-spawn env without mutating `process.env`; that machinery is useful independently of the retired vars.

### Env vars cli.js itself reads (non-exhaustive — full list in `02-cli-flags.md`)

- `DEBUG` — enables internal event trace
- `CLAUDE_CODE_SYNC_PLUGIN_INSTALL` — forces synchronous plugin installation at startup. ClaudeUI does not set it: `query()` sends `reload_plugins` after initialize instead, which connects plugin MCP servers (07 §7.4, `reload_plugins`)
- `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` — gates `system/session_state_changed` emissions
- `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` — credential sources
- `ANTHROPIC_BASE_URL`, `ANTHROPIC_SMALL_FAST_MODEL`, `ANTHROPIC_MODEL` — API endpoint / model overrides

---

## 1.6 Startup sequence

```
t=0      spawn() returns. pipes attached.
t=0      NdjsonReader attaches to child.stdout.
t=0      NdjsonWriter writes first control_request:
         { type: 'control_request', request_id: '<id>',
           request: { subtype: 'initialize', ...initPayload } }
t=0      User's first prompt (string) is written:
         { type: 'user', message: { role: 'user', content: '...' } }
         (NOT awaiting initialize response — cli.js queues it.)
t=~50ms  First stdout byte. Typically an `assistant` partial or
         `system/init` message.
t=~100ms `system/init` arrives. Exposes session_id, tools,
         mcp_servers, slash_commands, skills.
t=~300ms First `assistant` message or `stream_event` deltas.
t=~Xs    `control_response { subtype: 'success', request_id: <init> }`
         carrying models / commands / agents / skills / plugins /
         account / output_style / pid.
t=...    Normal turn progression: stream_events → assistant → tool
         invocations → user (tool_result) → repeat → result.
```

**Key ordering invariant:** we do NOT await the initialize response before sending the first user prompt. cli.js queues incoming `user` messages and processes them after initialize is handled. Blocking would add user-visible latency to every session's first turn.

**Init timeout:** 60 s. If the initialize promise hasn't resolved in that window, log to stderr and surface empty `supportedModels/Commands/Agents` rather than stall indefinitely. See `src/core/sdk/query.ts` around `control.request(initPayload, { timeoutMs: 60_000 })`.

---

## 1.7 Teardown sequence

### Graceful (preferred for normal shutdown)

1. Call `queryHandle.endSession()` — sends `control_request { subtype: 'end_session' }`.
2. cli.js flushes any pending messages, writes a final `result`, breaks its read loop.
3. cli.js exits with code 0.
4. Our `child.on('exit', ...)` handler fires, `rejectAll()` clears any remaining pending control_requests, `writer.end()` closes stdin, `queue.finish()` ends the consumer iterator.

### Hard (SIGTERM)

1. `options.abortController.abort()` — triggers `child.kill('SIGTERM')`.
2. On Windows, `SIGTERM` is emulated as `TerminateProcess` — no graceful cleanup chance.
3. Same cleanup path on our side.

### Child-teardown race

After we call `endSession()` or `SIGTERM`, our outbound writer might still be asked to emit a trailing control_response by an in-flight inbound handler. A `childClosed` flag short-circuits the writer. Any write after `end()` is silently ignored; EPIPE on race is swallowed.

---

## 1.8 Diagnostics

### `DEBUG_SDK=1` (our harness)

Emits stderr timestamps for:

- `+Xms spawn` — child process created
- `+Xms first cli.js stdout byte`
- `+Xms init system event` — first `type:'system', subtype:'init'`
- `+Xms first assistant message`
- `+Xms initialize response`
- `+Xms first user message sent (string)`

And logs every outbound `control_request` with its first 200 chars of payload, plus the matching response or error.

### `DEBUG_CLAUDE_AGENT_SDK=1` (cli.js internal)

Passes `--debug-to-stderr` + sets `DEBUG=1` in the child env. cli.js writes its internal event trace to stderr. Very verbose — use when investigating a specific hang or state corruption.

### Wire log

Every query owns a ring buffer (`WireLog` in `src/core/sdk/wire-log.ts`) capturing every ndjson line with sequence, timestamp (ms since query start), direction, and parsed object.

```ts
const q = query({...})
// ...later:
const entries = q.wireLog()  // WireEntry[]
// dump to disk for analysis:
fs.writeFileSync('debug.jsonl',
  entries.map(e => JSON.stringify(e)).join('\n'))
```

Default capacity 1000 entries. Override with `options.wireLogCapacity` — bump only when a specific debug dump needs more history (stream_event deltas dominate the line rate at ~100/turn).

The two outbound frames that carry an OAuth token are recorded masked (`[redacted]`): the values of `update_environment_variables` (06 §6.7) and the `accessToken` of an `oauth_token_refresh` answer (08 §8.7).

A `dictate` capture (07 §7.3) is recorded without its audio or words (`src/core/sdk/dictate-wire.ts`): `audio` requests and their answers are not recorded one by one but collapse into one `{type: 'dictate_audio', count}` line before the next other `dictate` op, and every other `dictate` answer is recorded with its `text` and `interim` masked to their lengths. `DEBUG_SDK` prints mask them the same way.

---

## 1.9 Signals

| Signal                  | Handler                                                           | Effect                                                                            |
| ----------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `SIGTERM`               | cli.js's default Node handler                                     | Terminate, no cleanup. Our `child.on('exit', ...)` fires with `signal='SIGTERM'`. |
| `SIGINT`                | cli.js traps (REPL-mode); in stream-json mode the default handler | Normally we never send this.                                                      |
| `child.kill()` w/o args | sends SIGTERM                                                     | Same as above.                                                                    |

Windows has no UNIX signals. `child.kill('SIGTERM')` maps to `TerminateProcess`. Use `endSession()` for a graceful path.

---

## 1.10 Backpressure

`NdjsonWriter.write()` pushes to the pipe synchronously — Node's stream buffer absorbs writes until the kernel pipe is full. Under normal loads (a few KB/turn) this never matters.

Under pathological loads (very large tool inputs or huge streaming JSON), the pipe can block the write. There is no flow control in the protocol. If cli.js is slow to drain, our `stream.write()` returns `false` but we don't observe that. This has not been a problem in practice — the upstream SDK has the same design.

---

## 1.11 Quick reference — creating a query

```ts
import { query } from 'src/core/sdk'

const handle = query({
  prompt: 'hello',
  options: {
    cwd: '/path/to/repo',
    model: 'claude-opus-4-7-1m',
    // The defaults already resolve `bun-claude[.exe]` via locateBunClaude()
    // and set standaloneExecutable: true, so no executable/env overrides
    // needed for the normal path. Override only for tests or alt runtimes.
    canUseTool: async (name, input, ctx) => {
      return { behavior: 'allow', updatedInput: input }
    },
    abortController: new AbortController()
  }
})

// Consume messages:
for await (const msg of handle) {
  // msg: SDKMessage (see 03-inbound-messages.md)
}

// Control plane:
await handle.interrupt()
await handle.setPermissionMode('plan')
const status = await handle.mcpServerStatus()
```

---

## 1.12 Install pipeline: download → verify → patch

How ClaudeUI's managed `bun-claude[.exe]` gets into the store. Decision: **ADR-127** (`docs/adr/harness-installs.md`), which retired ADR-006's extract → patch → rebundle pipeline. The code is `src/core/harness/install/`: `acquireClaude` in `sources.ts`, the procedure in `claude-patch.ts`, the matcher in `claude-dictate-gate.ts` and the differential test in `claude-quick-test.ts`.

```
downloads.claude.ai/claude-code-releases/<ver>/manifest.json         (checksum + size per platform key)
downloads.claude.ai/claude-code-releases/<ver>/<key>/claude[.exe]    (Anthropic's binary)
          │
          ▼
acquireClaude                            (size + SHA-256 against Anthropic's manifest, and against
                                          claude.json's reviewed digest for the Tested version;
                                          macOS: Anthropic's Developer ID signature)
          │
          ▼
<staging>/claude-official[.exe]          (never modified)
          │
          ▼
patchClaudePayload                       (quick test → matcher → clone + one-instruction write
                                          → ad-hoc re-sign on macOS → quick test)
          │
          ▼
~/.claude/ui/harnesses/claude/<ver>/bun-claude[.exe]  + version.json + install.json
```

### Versions and pins

- **Version list.** The npm registry's abbreviated metadata for `@anthropic-ai/claude-code` (`src/core/harness/install/upstream.ts`): `dist-tags.latest` is Latest, and the versions up to it in `[floor, ceiling)` are the exact choices. A version only on another dist-tag is not offered.
- **Binaries.** Only from `downloads.claude.ai`, over HTTPS with no redirects (`CLAUDE_DOWNLOADS` in `download.ts`).
- **Pin.** `src/shared/harness-manifests/claude.json`: `tested`, `floor` (2.1.334, the last JS build: an escape hatch for hosts where the AOT builds do not start, such as x64 CPUs without AVX2/BMI2, Linux with `vm.overcommit_memory=2` or a low `ulimit -d`, or Rosetta), `ceiling`, and per platform key the Tested build's `binarySha256` and `size`, copied from Anthropic's manifest at bump time.
- **Platform keys.** `claudePlatformKey(platform, arch)` in `sources.ts`: `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-arm64`, `win32-x64`. Linux means glibc; musl hosts are unsupported.

### Acquire

1. Fetch `<ver>/manifest.json` as untrusted JSON. Its `version` must be the requested one, and `platforms[<key>]` must carry a 64-hex `checksum` and a positive integer `size`. For the Tested version both must equal `claude.json`'s `binarySha256` and `size`.
2. Refuse a `size` over 1 GiB (`CLAUDE_MAX_BINARY_BYTES`) or the install's budget. Download `<ver>/<key>/claude[.exe]`; the byte count must equal `size` and the SHA-256 must equal `checksum`.
3. Move it into the payload as `claude-official[.exe]` (mode 0755). On macOS, before it ever runs, `verifyCodeSignature` (`macos-codesign.ts`) requires Anthropic's Developer ID signature with Team ID `Q6L2SF6YDW` (`ANTHROPIC_TEAM_ID`), for every version; a mismatch fails the install. Windows Authenticode is not checked.
4. The patch step (below), progress phase `patching` between `verifying` and `checking`.
5. Write `version.json`. The installer's `--version` probe then runs `bun-claude`, the file sessions will run, and commits the version directory. `install.json` records `verified: 'reviewed'` for the Tested version and `'publisher'` otherwise; either covers the official bytes, before the patch.

The managed copy is about 330 MB per version (about 660 MB while the clone exists) and is collected by the store's GC like the other engines' copies.

### The patch: opening the `dictate` gate

cli.js has its own cloud dictation behind the `dictate` control request (07 §7.3), but Anthropic's binary answers every entrypoint ClaudeUI could use with `Unsupported control request subtype: dictate`. The patch changes one instruction: the call that opens the gate becomes a branch past it.

**Where the gate is (`claude-dictate-gate.ts`).** Byte and bit patterns only, no disassembler, and the file is never loaded whole (positional reads in 8 MB windows, yielding to the event loop between them):

- **Image.** Scan for `BUNAOT01` and take the first occurrence that is a header: format version (u32 at +72) 5 or 6, and `size` (u64 at +32), `codeOffset` (+40) and `codeSize` (+48) inside the file. The x64 runtimes also carry the magic as an immediate in code, which the bounds rule out. A JS build (2.1.334) has no image: "no compiled-code image was found".
- **Architecture** from the file's own header (PE `Machine`, Mach-O `cputype`, ELF `e_machine`), which must match the host's; anything else is "no pattern".
- **Anchor.** Bun's compiler emits `x === "dictate"` as two inline 32-bit compares, `"dict"` (0x74636964) at +0 and `"tate"` (0x65746174) at +3. x64: `cmp dword [reg], "dict"`, then within 28 bytes `cmp dword [reg+3], "tate"` and `jne rel32`. arm64: `movz/movk` pairs building both constants, `cmp`, `b.ne`.
- **Immediate boolean gate (2.1.353).** Both compares must jump on mismatch (`jne rel32` / `b.ne`) to the same next case. The fall-through must be `call rel32; test eax,eax; je rel32` (x64) or `bl; cbz w0` (arm64). The zero branch goes to rejection; the handler starts immediately after it, 13 or 8 bytes from the call respectively. Require `call start + 0x80 < reject < next case < code end`, even when targets are in a later read window. A malformed predicate disqualifies the anchor: never scan into the handler for a different gate.
- **Legacy inlined gate (2.1.346).** The case also opens with a call (`E8 rel32` / `bl`). Among branches over the next 160 bytes (x64 `0F 8x rel32`) or 40 words (arm64 b.cond, cbz/cbnz, tbz/tbnz, b) whose targets lie more than 0x80 past the call, the most common target, with at least two hits, is the reject block; the gate ends after the last branch to it.
- **Fail closed.** Exactly one shaped anchor across both forms and all windows. None or several skips the patch. Short `jcc rel8` forms and unknown image versions also fail.
- **Replacement.** x64: the 5-byte call becomes `E9 rel32` to the gate end. arm64: the `bl` becomes `b imm26`. `GATE_MATCHER_REVISION` is bumped when the rules change.

Revision 2 finds one gate on all six keys of both 2.1.346 (three reject branches; arm64 100 bytes, x64 92 bytes) and 2.1.353 (immediate boolean). On 2.1.353 revision 1 found nothing on x64 and mistook two branches to a shared slow path on arm64 for the gate: landing at +68 instead of +8 crashed the macOS probe. Both macOS architectures passed the differential quick test with the immediate targets.

**Differential quick test (`claude-quick-test.ts`).** One offline stream-json exchange: `initialize`, `dictate {op:'start', language:'en'}`, `dictate {op:'cancel'}`, in a throwaway home (HOME, USERPROFILE, APPDATA, XDG_CONFIG_HOME and CLAUDE_CONFIG_DIR inside it), with an env allowlist (PATH, the temp dirs, LANG, SystemRoot, SystemDrive, windir) plus `ANTHROPIC_BASE_URL=http://127.0.0.1:9`, a fake `ANTHROPIC_API_KEY`, `CLAUDE_CODE_MAX_RETRIES=0`, `DISABLE_AUTOUPDATER=1` and `CLAUDE_CODE_ENTRYPOINT=claude-desktop`. Nothing reaches the network. 60 s for the whole exchange (a fresh executable's first run can wait on an antivirus scan); the process tree is killed and its exit awaited before the file is touched.

| Outcome       | When                                                                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `cannot-run`  | No `initialize` answer: the binary does not start on this host                                                                            |
| `unsupported` | `start` errors with `error_code: 'unsupported_request'`, or a message starting `Unsupported control request subtype` (the gate is closed) |
| `works`       | `start` answers `status: 'ok'` or `'unavailable'` (offline: `unavailable` / `not_signed_in`), and `cancel` answers `ok` with `done: true` |
| `broken`      | Anything else                                                                                                                             |

**Procedure (`claude-patch.ts`),** in the install's private staging directory:

1. Quick-test `claude-official`. `cannot-run` fails the install ("Claude Code <v> cannot run on this computer … Choose an older version or a System install."). `works` means upstream opened `dictate` itself: it is installed unmodified with `patches: ['dictate']`. `broken` skips the patch. `unsupported` goes on.
2. Run the matcher. No pattern skips the patch.
3. Clone `claude-official` to `bun-claude` (`COPYFILE_FICLONE`, falling back to a copy; a file that has run is never patched, since macOS caches code signatures per vnode), check that the bytes at the offset are the expected call, write the replacement, and on macOS re-sign ad hoc (`codesign --force --sign -`; this drops Anthropic's hardened runtime and entitlements, and the binary runs without them).
4. Quick-test `bun-claude`. `works` keeps it and deletes `claude-official`; anything else restores the official binary as `bun-claude` and skips the patch.

**Skipping the patch is not a failure.** The install succeeds with Anthropic's binary, unmodified and with its signature; `version.json` records `patchSkipped` (for example "Cloud voice is unavailable with Claude Code 2.1.334: ClaudeUI could not apply its voice patch (no compiled-code image was found). Voice uses on-device transcription."), the `done` progress carries it as `notice`, and Settings › Harnesses offers Reinstall only when a second try could change the outcome. `patchRetryable: true` records the clone could not be written or ad-hoc signed, or a quick test got no answer for a reason outside the bytes (no answer in time, could not start). What the same bytes do again records `patchRetryable: false`: the official binary's own unexpected `dictate` answer, every finder "no", a patched clone that answered wrongly or exited on its own. The skips a newer matcher could decide otherwise (no or an ambiguous pattern, an image format the matcher does not read yet, a patched clone that answered wrongly or exited) also record `patchRevision` (`GATE_MATCHER_REVISION`): a later ClaudeUI whose matcher revision is higher offers Reinstall for them again. The file decides the rest for good: not an executable, another architecture, no compiled-code image at all (the JavaScript builds such as 2.1.334). A `version.json` with neither field reads as not retryable. Voice then uses the on-device worker (ADR-101). One log line records version, platform, outcome and offset, never bytes. System installs are never patched.

`scripts/verify-claude-install.mjs` (every CI runner) and `src/integration/sdk-contract/claude-install.integration.test.ts` (gated) check an installed copy through `claude-verify.ts`: `version.json` lists `dictate`, a fresh quick test answers `works`, and the bytes at the recorded offset are the replacement for the one gate the matcher finds once the recorded original is put back in memory.

### Retired: the extract → patch → rebundle pipeline (through 2.1.334)

Until ADR-127, `bun run ensure-cli` downloaded the Bun binary, concatenated the JS chunks out of its standalone module graph into `vendor/claude-cli/cli.js`, applied content-regex patches (`subagent-streaming`, `voice-server`, `bash-output-streaming`), re-injected the chunks into the binary as `vendor/claude-cli/bun-claude[.exe]`, and boot-probed it; the packaged app carried that binary. 2.1.339's ahead-of-time build left no JS to extract, so the pipeline, its scripts and the three patches were deleted. ClaudeUI already passes `--forward-subagent-text` (02 §2.1), so subagent text and thinking still arrive as complete messages; the token deltas and the unbuffered Bash output those patches added are gone, and voice moved to `dictate`. The full description of the pipeline and of Bun's standalone module-graph format is this section as of commit `5e7938a4` (`git show 5e7938a4:docs/protocol-cc/01-transport.md`).

### version.json `patches`

The installer writes `version.json` beside the managed binary. A patched copy (2.1.341, linux-x64):

```jsonc
{
  "version": "2.1.341",
  "patches": ["dictate"],
  "patch": {
    "revision": 1, // GATE_MATCHER_REVISION
    "arch": "x64",
    "fileOffset": 158798384, // 0x9771230
    "original": "e8d9beb106", // call rel32
    "replacement": "e957000000" // jmp rel32 past the gate
  }
}
```

A skipped patch writes `patches: []`, `patchSkipped` (the user-readable reason), `patchRetryable` and, when the matcher decided, `patchRevision`, and no `patch`; a binary whose `dictate` upstream already opened writes `patches: ["dictate"]` and no `patch`.

The app reads it back through `src/core/sdk/harness.ts`: `readHarnessInfo(binaryPath)` parses the version.json beside whatever binary `locateBunClaude()` returns (cached per path until the file's mtime changes), and `harnessHasPatch(name)` answers for the binary the app spawns. A missing or malformed file, or a missing field, reads as version `'unknown'` with no patches, so a surface that needs a patch falls back or goes dark rather than failing on use (ADR-030). Anthropic's binary and a System install ship no version.json and read as unpatched. Consumers today: `ClaudeSession` reads `dictate` for the binary it spawned (cloud voice through `dictate`, else the on-device worker), the harness state shows `patches` / `patchSkipped` / `patchRetryable` in Settings › Harnesses, and `getCliVersion()` reads `version` from the same file.

---

## 1.13 Harness module map (`src/core/sdk/`)

| File                | Responsibility                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`          | Public exports: `query`, `tool`, `createSdkMcpServer`, `locateBunClaude`, `locateCliJs` (deprecated alias), `readHarnessInfo`, `harnessHasPatch`, `getCliVersion`, + types.                                                          |
| `types.ts`          | `QueryOptions`, `QueryHandle`, `SDKMessage`, `McpServerConfig`, `PermissionUpdate`, `HooksConfig`, etc. `QueryOptions.standaloneExecutable` defaults to `true` — skips `cliPath` argv injection for self-contained binaries.         |
| `locate.ts`         | Resolves the Claude Code binary through the harness resolver: the `CLAUDEUI_CLAUDE_CLI` override, else the selected managed copy or System install (§1.1).                                                                           |
| `harness.ts`        | Reads the `version.json` beside the spawned binary: `readHarnessInfo`, `harnessHasPatch`, `getCliVersion` (§1.12, "version.json `patches`").                                                                                         |
| `args.ts`           | Builds argv. Exact port of sdk.mjs arg-builder (flag order + syntax). `buildEnv()` / `buildSpawnEnv()` merge the `options.env` overlay onto `process.env` and apply the scoped proxy, endpoint, model and host-token env.            |
| `host-token.ts`     | The multi-account host-token seam: `hostTokenDir()`, `readHostTokenSpawn()`, `ensureHostTokenFresh()`, `HostTokenUnavailableError`, and the `HostTokenSource` the token keeper (`src/core/services/claude-host-token.ts`) publishes. |
| `protocol.ts`       | `NdjsonReader` / `NdjsonWriter` — newline-delimited JSON over stdio.                                                                                                                                                                 |
| `control.ts`        | `ControlChannel` — outbound control_request + response correlation, inbound AbortController registry for cancellation, `onPendingPermissionRequests` hook.                                                                           |
| `mcp-host.ts`       | In-process MCP hosting. Real `McpServer` from `@modelcontextprotocol/sdk` connected via a custom `PairedTransport` that bridges cli.js JSON-RPC ↔ our server.                                                                        |
| `create-sdk-mcp.ts` | `createSdkMcpServer()` + `tool()` helpers. Zod-raw-shape passes directly through to `McpServer.registerTool()`.                                                                                                                      |
| `query.ts`          | Orchestration: spawn child, wire reader/writer, initialize control_request, inbound dispatch, expose QueryHandle.                                                                                                                    |
| `wire-log.ts`       | Per-query ring buffer of every ndjson line (§1.8). Snapshot via `queryHandle.wireLog()`.                                                                                                                                             |
| `dictate-wire.ts`   | `DictateWireTap`: what the wire log keeps of `dictate` (§1.8): audio requests collapsed, transcripts masked.                                                                                                                         |

`SDKMessage` is a discriminated union over `type`; each variant carries an index signature (`[k: string]: unknown`) so unknown upstream fields stay forward-compatible. `UnknownSDKMessage` is exported but NOT part of `SDKMessage` — it's for raw stream-json parsing (wire log, tests) where unknown types may appear.

Two SDK features are intentionally not ported from `sdk.mjs`: `transcriptMirror` (transcript replication batcher — nothing uses it) and `isSingleUserTurn` accounting (fine-grained turn accounting — our `interrupt()` is whole-query).
