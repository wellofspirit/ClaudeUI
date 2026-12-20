# Antigravity (agy) ACP protocol

ClaudeUI drives the **unmodified** Antigravity CLI through `agy acp`. These observations began on
**1.5.22**; hooks, edit approvals, steering and deletion were rechecked on **1.5.25**. On **1.5.29**
the macOS arm64 probe confirmed the handshake, modes, configuration ids, MCP discovery and
disposable root cleanup (database removed, brain and linked target retained; no child probe).
Model quota blocked verification of eager schema visibility and tool execution. These observations are not
promises made by every ACP agent. The engine-neutral transport lives in
`src/core/acp/`; `src/core/antigravity/` owns the agy-specific settings, hooks and session policy.
[ADR-124](../adr/harness-installs.md#antigravity-runs-as-the-unmodified-agy-acp-claudeui-never-touches-its-credentials-adr-124)
sets the boundary: use agy's own interfaces and sign-in; do not patch agy or use it as a model proxy.

**1.6.1, macOS arm64.** The live suite exercised approvals, MCP and hosted tools,
dispatch and removal of a disposable root and child. An isolated `session/load` from a
neutral directory preserved the original workspace on `session/list`. During a pending
permission request, the second prompt returned `-32603`; rejecting the original request
failed that tool call and the original prompt finished normally.

## Pin and platforms

- Engine id: `antigravity`. `src/shared/harness-manifests/antigravity.json#tested` pins **1.6.1**;
  the floor is the pin and the exclusive ceiling is **2.0.0**.
- The managed assets are the macOS and Linux (glibc) tarballs and the Windows zips, for arm64 and
  x64 (the Windows executable in the zip is `antigravity.exe`). Development `postinstall` and
  `bun run ensure` install the tested copy on every one of these hosts. See [Windows](#windows).
- The tested archive comes directly from the release URL and must match the reviewed manifest
  digest; it needs no GitHub API quota. For an untested version the installer checks the named
  asset's SHA-256 in the GitHub release API. On macOS an untested
  download must pass `codesign --verify --strict` for Google's Developer ID team `EQHXZ8M8AV`
  before the staged executable is run; on Windows the digest is the only check (no Authenticode).
  See [ADR-082](../adr/harness-installs.md).
- Managed launches carry `AGY_CLI_DISABLE_AUTO_UPDATE=true`: replacing the executable in place
  would break the pin. ClaudeUI does not manage updates of a system install.

## Windows

Probed on 1.5.25, Windows x64 (`antigravity.exe`). The policy is in ADR-126's Windows subsection
([permissions](../adr/permissions.md)); these are the observations it rests on.

- **Install.** The official installer puts `agy.exe` at `%LOCALAPPDATA%\agy\bin\agy.exe`; detection
  searches it besides PATH, and the version floor refuses an older copy there. The managed copy is
  `<store>/antigravity/<version>/antigravity.exe`.
- **Hook invocation.** agy runs a hook as `cmd /s /c "<command>"` (read from `%CMDCMDLINE%`), without
  `/d`: a Command Processor `AutoRun` runs first and prints into the same stdout, and `/s` makes the
  command run exactly as written. A `PreToolUse` payload carries Windows paths, `toolCall.name`
  (for example `read_file`) and `lastUserInput`.
- **Answers.** A decision printed by `echo` (CRLF-terminated) is honoured; a deny's reason reaches
  the model verbatim. A hook error (exit 1, no stdout) fails open, as on POSIX. A hook that never
  reads stdin works with a 24 KB payload, so no drain is needed (`more` pauses at 65,534 lines).
  `cmd /s /c` waits for a GUI-subsystem runtime (Electron with `ELECTRON_RUN_AS_NODE`) as for
  `node.exe`. A second `PreToolUse` handler that errors does not defeat a deny.
- **A `cmd.bat` in agy's working directory defeats the hook**: agy (Go) refuses to run a bare command
  that resolves to a file in its working directory, the hook fails to start and fails open. With
  `NoDefaultCurrentDirectoryInExePath=1` in agy's environment the deny holds again. The cost: a
  command agy runs through `cmd` no longer finds a program in the current folder without `.\`.
  agy's agent runs its commands in PowerShell.
- **Sessions.** `session/list` answers a row's `cwd` as a URI path, `/C:/Users/me/ws`; ClaudeUI
  reads it as `C:\Users\me\ws` (`agyRowCwd` in `src/core/services/antigravity-session-list.ts`).
- **Delete and homes.** agy finds its home through `USERPROFILE` (not `HOME`), so a clean private
  home sets both. `agy --gemini-dir` is an `acp` flag only: print mode and `conversations clean` are
  isolated by the home folder. The private home's `.gemini` is a directory symlink, with a junction
  when the symlink needs privileges the user lacks. The sign-in is in the per-user Windows
  Credential Manager whatever the home folder.
- **Brain reads.** Windows has no `O_NOFOLLOW`: the reader of a child's brain folder relies on its
  `lstat` (a link is not a file), the inode and link-count comparison after the open and the
  directory-chain recheck (`agy-brain.ts`).

## Sign-in loss: upstream #1959

On macOS, agy processes for the same user share one keychain item (service `gemini`, account
`antigravity`), even when their `--gemini-dir` folders differ. If two processes refresh the sign-in at the same time, agy can
purge that item, signing the user out of **every** agy session, including the standalone CLI.
We suspect [upstream #1959](https://github.com/google-antigravity/antigravity-cli/issues/1959).
If this happens, sign in to agy again.

This is not just a startup race. Long-lived agy processes refresh about five minutes before expiry,
so two open ClaudeUI sessions can race without the user starting another one. ClaudeUI cannot
prevent the race inside agy. Before the integration tests, one agy attempts ACP `initialize` and
`session/new` in a temporary workspace and data folder. This starts the backend without a prompt
or model call, giving agy a chance to refresh before test files run one at a time. A warm-up
failure is logged and the tests still run. This may reduce the risk; it does not guarantee a
refresh or coordinate with other CLI processes, app sessions or separate test runs.

## Transport and processes

One ClaudeUI session runs one `agy acp --disable-telemetry` process. Although a single agy can
serve multiple sessions, ClaudeUI doesn't multiplex live sessions onto one process: a session
owns its permission gate, hosted tools, conversation claim and process lifetime.

- JSON-RPC 2.0 in both directions, one object per line, stdout for frames, stderr for diagnostics.
  `AcpConnection` splits on LF only, accepting CRLF. Client requests have numeric ids. Echo the
  id on an agent request as received: agy uses strings for permission requests. A notification
  (including `session/cancel`) has no response of its own.
- `agy-data-dirs.ts` takes one data-folder snapshot for a spawn. An override goes to agy as
  `--gemini-dir <dir>` and to ClaudeUI's gate as the same directory. Without an override they use
  the default folder. Launches clear inherited `ANTIGRAVITY_*` and compose the executable, argv
  and environment with `withLaunch`, so selecting a managed copy has the same effect on the live
  process, the auxiliary reader, sign-in and `conversations clean`.
- `agy-aux.ts` shares **one auxiliary ACP process** for list, cold load and the account/model
  probes. It runs jobs serially in a neutral cwd behind a deny-all gate. A job can read updates
  and list, load or create a session; it cannot prompt or grant permission. Creating a probe
  session consumes no model turn but can leave an empty conversation hidden from the list.
- The auxiliary process starts on demand and lingers briefly. Even `session/list` can start agy's
  global MCP servers when the backend first boots; ordinary sidebar polling reads the cache or
  rides a warm reader rather than starting one each time.
- Graceful ACP teardown is `AcpConnection.dispose()`: snapshot the process tree, end stdin,
  allow up to two seconds for real exit, then kill the remaining verified processes. A terminal
  connection is not proof of exit; conversation claims last until `exited`. Tearing down a live
  turn first gives its prompt up to 500 ms to answer a cancel. A safety trip kills immediately.

## Handshake and settings

1. `initialize` exchanges protocol version **1**, agent/client info and capabilities. ClaudeUI
   does not offer client-side filesystem or terminal tools. A version mismatch stops startup.
   1.6.1 advertises images, audio and embedded context; HTTP MCP; list, load, resume, close,
   additional directories and fork, but not delete.
   ClaudeUI does not use `session/fork` or 1.5.25's `autoReview` metadata. Live sessions and dispatch targets
   require a readable `agentInfo.version` at or above the manifest floor; deny-all auxiliary reads do not.
   The handshake alone works signed out: it is **not** a sign-in check.
2. `session/new` takes `cwd` and `mcpServers`, returning a UUID `sessionId`, `models`, `modes`
   and `configOptions`. Initial backend startup took about 1.3–1.5 s in probes, much longer
   than `initialize`. The answer can name the account tier in `_meta.antigravity.tier`.
3. Use `_meta.antigravity.systemPrompt.append` on **new** for ClaudeUI's additions. The standard
   `systemPrompt` option was ignored. Sending a fresh append on resume added to the original
   rather than replacing it; the runner resumes without appending again.
4. Set mode with `session/set_mode` and model/effort with `session/set_config_option`
   (`configId`, `value`). Observe the returned options and subsequent `config_option_update`.
   The advertised options describe the session, not a global configuration change.

**Model and effort.** `model` takes the bare model id, `thought_level` a value offered **for that
model**. agy's legacy `availableModels` also flattens models and levels into composite ids.
Changing models can change the offered levels, or remove the effort option entirely; an
unsupported level was rejected with `-32602`. Apply the model first, then its supported effort.
ClaudeUI caches the account's catalog from new, resume and load answers rather than spending a
turn on discovery. An auxiliary `session/new` can refresh it when needed.

A model switch isn't always applied even when the answer echoes the requested model: the
model named by subsequent root hooks has differed. Do not treat a successful option response
as proof of the model used for a turn. Load/resume can report the account defaults rather than
the conversation's last settings. On every live start (new or resume), the runner reads the answer and
applies mode, requested model and effort as needed; it does not change the model in a read-only replay.

**Mode.** agy offers `default`, `accept-edits`, `plan` and, when available, `auto`. ClaudeUI maps
Ask to `default`, Plan to `plan`, and Auto to agy's **own** `auto`. If agy doesn't offer auto,
ClaudeUI starts in Ask rather than substituting its judge ([ADR-125](../adr/auto-mode-judge.md)).
Accept Edits also runs agy in `default`: the hook grants ordinary workspace edits and can still
require an approval for an exceptional one. agy's `accept-edits` mode can't do the latter.

## Turns, tools and permission requests

`session/prompt` takes a `sessionId` and content blocks. Keep the request open: `session/update`
notifications carry the work and the **prompt response** carries its `stopReason` and optional
`usage`. A `tool_call_update` ending one tool does not end the turn.

| Update                                       | Meaning in ClaudeUI                                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `agent_message_chunk`, `agent_thought_chunk` | Append assistant text or thinking. Replayed text may have different chunk boundaries.            |
| `user_message_chunk`                         | Restore the user's message on load; do not wait for this to echo live input.                     |
| `tool_call`, `tool_call_update`              | Start or update the tool identified by `toolCallId`; use terminal content/output for the result. |
| `session_info_update`                        | agy's title, which can arrive during the turn.                                                   |
| `config_option_update`                       | Refresh reported settings; these can change after the initial answer.                            |
| `available_commands_update`                  | Native slash commands; agy repeats them, so deduplicate.                                         |
| `usage_update`                               | `used` of `size` tokens in the context window, **not** a usage ledger delta.                     |

Tool calls include the name, kind, title, `rawInput` (also seen as `args`) and status. The title
is for display: the gate uses the actual tool and arguments. `write_file` and `edit_file` may
supply diff content; `oldText` need not exist for a new file. `run_command` can carry output
and exit code in `rawOutput`. MCP tools have flattened names, not separate server/tool ids.

**Image reads send no bytes** (live probe, 1.5.25). A completed `read_file` / `view_file` on an
image answers only the text `Showing binary file of type image/png`, with the file in `locations`
and the input; the image goes to the model alone. `src/core/antigravity/agy-read-image.ts` reads
the file itself for the card:

- Live: only for a frame that passed the gate's tripwire, never the permission request's
  announcement.
- Cold load: any path in a conversation ClaudeUI has opened (new or resumed); otherwise only
  inside the conversation's working folder (never the home folder or a root).
- The file must be a regular file of at most 10 MiB, opened without following a link (POSIX),
  whose bytes are a PNG, JPEG, GIF or WebP.

For a gated call the observed order is:

1. `tool_call` with `in_progress` — an **announcement**, not evidence the tool ran.
2. `tool_call_update` with `pending`, then agy **requests** `session/request_permission`
   with the call, its inputs (including edit diffs when present) and its options.
3. The client returns a selected option id or a cancelled outcome. agy only offers kinds
   `allow_once` and `reject_once`. Remembering a grant for the session or writing an allow rule
   is ClaudeUI's job; neither is an ACP permission outcome.
4. agy updates the call to `in_progress`, then `completed` or `failed`. A reject fails the
   call. An ACP reject cannot supply a custom reason to the model; a hook denial can.

### Cancel and steering

Send the `session/cancel` notification to interrupt a turn without discarding the session.
What it interrupted matters for accounting:

| Cancel point                                   | What 1.5.22 returned on the outstanding prompt                                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Waiting on permission                          | `cancelled` **with usage**; agy failed the call before the client answered the open request.                                   |
| Streaming model output                         | `cancelled` **without usage**. No usage row can be reconstructed from this answer.                                             |
| Immediately after the tool's `completed` frame | `cancelled` **with usage** (about 2 ms later in four dispatch hand-back runs). This is the post-tool boundary, not mid-stream. |

A steer is another `session/prompt`, not a special method. During a running tool, the displaced
prompt answered immediately (`end_turn`, usage so far); its replacement carried the rest of the
work. The steer took effect after the tool. A written prompt cannot be retracted.

A pending permission or question is different: the **new** request can fail immediately with
`-32603` and a message saying the running prompt is waiting for a permission or question answer.
The original prompt stays open (1.5.25: unchanged refusal text and code).
The runner holds the steer and retries at a later boundary; it
does not count the refusal as acceptance or as a finished turn. Other internal errors are not
blanket-retried as busy.

ClaudeUI's acceptance rule (owner, 2026-12-05): **a fresh prompt is accepted on write; a steer
is accepted when agy answers the prompt it displaced**. This is when ClaudeUI consumes the
queued item and presents it in order with the assistant stream. Ending one displaced request
is not the end of the UI turn while another remains outstanding.

## Sessions: list, replay, resume and delete

- `session/list` returns `sessions` rows with `sessionId`, `cwd` (on Windows `/C:/…`, see
  [Windows](#windows)), `title`, `updatedAt`. Earlier probes found that agy
  ignored the `cwd` filter and cursor and returned no `nextCursor`. The list spans workspaces;
  child conversations and new sessions without prompts did not appear. ClaudeUI groups by cwd.
- `session/load` streams the replay **before its response**: user text, thoughts if the turn had
  them, final-state tool calls with the output agy retained, and assistant text. Do not expect
  the live sequence of intermediate tool statuses, identical chunk sizes or per-prompt usage.
  The same ACP mapper feeds live and cold conversion. The load answer carries model/mode/config.
- Commands, window usage and title can trail the load response by milliseconds. The cold reader
  waits briefly for these. A promptless `session/close` answers with an empty object but can
  suppress trailing updates and add a hidden cancellation notice to a conversation with children.
  The reader lets its process exit rather than closing the session after loading it.
- `session/resume` retains context **without replay**. The live runner uses it after reopening;
  the UI already has its history. A load of an unknown full id reports `-32002`; this is not a
  reason to present all load failures (for example, loss of sign-in) as empty transcripts.

**Disk boundary.** agy keeps a per-conversation database and a `brain/<id>/` folder, including
for child conversations. Neither the sidebar nor the history reader decodes the private database;
`src/core/services/antigravity-session-list.ts` uses the auxiliary ACP reader.

**Delete is not an ACP method.** ClaudeUI uses `agy conversations clean`. It takes **no**
`--gemini-dir`. When targeting a non-default directory, use a private `HOME` whose `.gemini`
points to the isolated data directory. Dry-run the isolated id before a real delete. This HOME
isolation was probed on macOS and Windows (there with `USERPROFILE` as well), **not Linux**.

- A dry run names the main conversation and subagents it would delete. ClaudeUI admits full,
  lowercase ids, not CLI prefixes, locks the conversations and quiesces its holders before the
  real run. `clean` itself is **not** an in-use check.
- `clean --yes <id>` removed the matched databases but left the brains intact. On 1.5.25 the dry-run, delete
  and not-found output and the root/child disk layout were unchanged. An exit code
  of zero alone doesn't establish deletion. The host checks the database is gone before
  removing its brain without following links. For child brains the preview and actual table
  must agree on the exact set. For an unlisted, previously opened ghost, absence of the database
  **and** agy's own not-found answer are required. See `src/core/services/antigravity-session-delete.ts`.

## Subagents

`invoke_subagent` returns as soon as the asynchronous child starts. The parent's prompt stays
open until the children finish. A permission request for a child arrives on the **parent's**
session, with `toolCallId` of the form `<child-conversation-id>:call_<n>`. Do not route it by a
second session id or treat it as a root tool grant. Unasked child steps and child assistant text
do not form a separate ACP stream.

In an interactive session `agy-subagents.ts` starts the task on a successful root invoke,
associates child observations with it, and ends it on the fully idle child `Stop`. Rejection
can leave neither a child report nor a `Stop`; the end of the root turn closes outstanding tasks.
Child progress is not a token receipt: the prompt response reports **the root's usage only**.

## The approval hook

[ADR-126](../adr/permissions.md#antigravitys-approvals-claudeuis-rule-ladder-through-a-pretooluse-hook-with-acp-permission-requests-as-the-cards-adr-126)
is the policy; the ACP card is the human interaction, **not** the first line of enforcement.
Default-mode workspace reads, for example, can run without agy ever requesting permission.
A global `PreToolUse` hook sees both root and child calls in every mode. Its versioned,
path-free entry in `<gemini-dir>/config/hooks.json` is inert outside a ClaudeUI launch.
The running hook asks its session's gate for the shared ladder's verdict over loopback.

- `deny` supplies the reason to the model. `force_ask` requests an ACP card where that is known
  to work. `auto_approve` grants the call; `allow` **defers to agy**, not necessarily to a card.
  A user's or workspace hook can tighten the outcome: the most severe decision wins.
- In agy's auto mode ClaudeUI enforces denials and human asks before deferring ordinary native
  calls to agy. For a uniquely attributed ClaudeUI-passed or hosted MCP call, explicit allow
  rules and session grants can authorize the call. Since 1.6.0 consumer Auto can approve a
  server's `readOnlyHint: true` when `destructiveHint` is not true. The host never turns
  those annotations into a grant. Explicit restrictions and hosted grant checks still apply.
  In a 1.6.1 Auto probe the annotated echo ran on deferral, not on a hook deny or a rejected
  `force_ask` card. In default mode, a saved deny blocked both `allow` and `auto_approve`;
  a saved ask raised a card on `allow`.
  For a card, the gate evaluates the actual request again and rechecks path facts on answer.
- From 1.5.25 a hook error (nonzero exit, timeout, missing runtime, invalid JSON or unknown decision) **fails open**.
  Empty stdout defers; `{}` used to deny with no reason but defers from 1.5.30. On 1.6.1
  the workspace read completed for both, for nonzero exit, garbage, truncated JSON, invalid
  decision, timeout and a hook that failed to exec its helper. A well-formed deny and a deny
  with a lone surrogate in its reason both blocked the read. agy runs the entry with `sh -c` (on Windows `cmd /s /c`,
  see [Windows](#windows)). The POSIX wrapper drains stdin and returns an explicit decision with exit
  zero, denying unless the script returned a recognized decision with its completion marker; the
  Windows entry drains nothing, prints the script's bare JSON (no marker) or the deny, and always exits zero. The script's deadline
  is 15 s from process start. If agy cannot spawn the wrapper or kills it at its 60 s timeout, the call can run.
- The file itself can fail open in agy. Valid JSON isn't enough: one malformed sibling can
  prevent **all** hooks in that file from loading. For example, `timeout` must be an integer
  literal; a handler of the wrong type or a tool event of the wrong shape can invalidate it.
  ClaudeUI checks the hook schema before spawn and prompt, and watches/polls for changes.
- A separate **record-only** `PostToolUse`/`Stop` entry reports identities and completion to the
  host; its stdout never reaches agy. It cannot approve a call, alter a result or request
  another turn. In particular a post-tool record can expose a child that finished without the
  required card, even when its call never appeared on ACP.

### Which calls can actually ask (H4)

This is the **gate's allowlist** by agy's effective mode. Outside it an **ask becomes a denial**
with the reason: returning `force_ask` for a tool that ignores it would grant the call silently.
The table describes policy, not a claim that every tool/mode combination was reached in a probe.

| Caller and tool                            | Modes in which the gate can return `force_ask`        |
| ------------------------------------------ | ----------------------------------------------------- |
| Root: `read_file`, `run_command`, `mcp_*`  | All four                                              |
| Root: `write_file`, `edit_file`            | All four                                              |
| Child: `read_file`, `run_command`          | All four                                              |
| Child: `write_file`, `edit_file`, `mcp_*`  | `default`, `accept-edits`, `auto`; excluded in `plan` |
| Anything else, including web/browser tools | None                                                  |

On 1.6.1 macOS arm64, root and child reads, commands, edits and annotated MCP calls raised
cards under `force_ask` in all four modes. Rejecting MCP prevented execution in each.
In plan mode a card alone does not establish whether the hook forced it or it was
native; the gate still refuses child edit and MCP asks there. A PNG read still
returned the text marker and path, without an inline image.

In `accept-edits` and `auto`, root and child edit requests carry `autoReview.trigger.type = force_ask_hook`.
In `default`, a child edit asks natively too, so honouring the hook there is inferred. Accept Edits still grants
ordinary workspace edits directly. A default-mode root read of the workspace's top-level `.env`, `.git/…` or
`.vscode/…` can ask natively even after `auto_approve`. Web tools are refused where policy would ask. The calling
conversation's own artifact directory is writable in every mode, plan included; the path and rule
checks still apply.

**Tripwire.** `agy-tripwire.ts` compares live tool transitions and permission requests against
the calls the hook saw. A post-hook frame (`pending`, a permission request or a terminal status)
for an unseen call trips the session. An initial `in_progress` may precede the hook: if still
unseen after a grace period, a broken `hooks.json` trips it; a sound file earns one extension,
not an indefinite wait. A `force_ask` call that ran unasked or a `deny` that completed also trips
the session. On a trip ClaudeUI withdraws cards, kills the tree and refuses prompts until reopened.

A `failed` frame is excused if an explicitly allowlisted built-in returns agy's plain-string `tool call denied by pre-tool hook:`
from an earlier denial, or if the user's stop is pending. A command's own output arrives inside an object; an MCP
server's text is verbatim. JSON hook errors now appear only in agy's log, not as terminal failures. A third exception covers calls **queued but never started**:
after a non-allow card answer agy may cancel other calls in that prompt. For a
previously unseen id in that prompt, a first `tool_call` already `failed` with neither output
nor content is not evidence of a missed hook. This exception does **not** excuse a later
`completed` for the id. The tripwire cannot use ACP alone to account for unasked child calls;
the file checks and record-only hook matter independently of the wire.

## MCP and hosted tools

Pass servers in `mcpServers` on new/resume. **Stdio only**: the bridge skips HTTP/SSE with a
reason. Session servers can start during `session/new`; a missing executable need not fail that
request, so a successful handshake does not prove every tool is available. Names arrive as
`mcp_<server>_<tool>`; punctuation in server names can collapse to `_`, and case is retained.

Since 1.5.26, agy defaults to lazy `call_mcp_tool` discovery for client servers. On both new
and resume the runner sends `_meta.antigravity.eagerMcpServers` with the names of the passed
servers, including the hosted shim. The gate and hosted grants expect direct tool names.
This retains the previous prompt budget cost for large catalogs. Seeing `tools/list` alone
does not prove that the model received the schemas.

- Earlier pins persisted passed descriptors in plaintext in the conversation database. The
  1.5.26 release reports stripping client environment variables, HTTP headers and tokens from
  saved sessions and forks, and renaming conflicting client servers. ClaudeUI checks
  the raw catalog, without variable expansion. It skips servers with environment variables
  except plugin entries containing only ClaudeUI-injected project/plugin paths at their exact
  injected values. Commands and arguments must be literal. Credential-looking arguments skip
  the server; **do not rely on the heuristic to protect secrets**: bare UUIDs and AWS key ids pass.
- Do not assume removing a server from the catalog revokes it in an old conversation. On earlier pins agy
  can relaunch the **stored** server at the first prompt. A failed re-passed server can fall back
  to the saved command. A cold load with no prompt did not launch the stored server.
- On earlier pins a global server could take precedence over a passed one with the same spelling. The gate must
  resolve exactly one known origin (passed, global or stored); a stored/global or ambiguous
  name is not proof that a ClaudeUI allow applies. The host retains names for this purpose, not
  the passed command's secrets.
- ClaudeUI supplies its own `claudeui` server via a **per-session stdio shim** backed by the
  host. The interactive profile includes diagrams, mockups, media, session tools and dispatch.
  Each handler requires a **one-shot grant** for a live root ACP call of the same id, name and
  arguments hash. A human grant is recorded before the ACP allow is sent. A child, stale or
  already consumed grant cannot authorize a hosted action.
- Shim readiness is **bearer-only**: a bearer holder can evict the live shim (availability),
  but readiness or possession of the bearer alone is not a grant. The gate checks
  Claude-spelled hosted restrictions, including parameter-specific denies and asks.

## Usage

Meter each **prompt answer** that carries `usage`: input, output, cache read/write and thought
tokens. Thought is already included in output. A displaced prompt can carry usage even though
the UI turn continues. No `usage` means unknown, not zero; `usage_update` feeds the context
meter only. There is no engine-reported dollar price, and no child token breakdown.

ClaudeUI stores the interactive conversation's cumulative counters in its **own**
`agy_conversation_meta` (schema v44): replay has no per-turn receipts. A reopen restores the
observed totals, not inferred spend for children or turns made outside ClaudeUI. The Usage hub
heads the native account **Google (Antigravity)** even when the selected model is a Claude model.

**Quota.** ACP reports no quota. An authenticated `agy usage --json` on 1.6.1 macOS arm64
returned `status: SUCCESS` and two `command.data.groups[]` entries. Each had a 5-hour and
a weekly bucket with `id`, `window` and `remaining_fraction`. Two buckets omitted `reset_time`;
like the epoch sentinel observed on 1.5.25, that maps to a null reset, not a missing window.
The production parser accepted all four. This command takes no `--gemini-dir`; a private
macOS `HOME` requested sign-in.
`src/core/antigravity/agy-quota.ts` reads it for the usage popup and the dashboard as
windows `5h:<scope>` / `7d:<scope>`, cached, single-flighted and at most once a minute. They are not
recorded as window samples: ledger spend cannot be split by model group, and the native key is the same
on every machine.

## Cross-engine dispatch

**As source.** The interactive profile exposes `dispatch_agent`. It always dispatches in the
background, even for a foreground request: agy ends an MCP call after **three minutes** and
progress notifications do not extend the deadline. The eventual result comes back through the
inbox, not on that long-lived call. A session allow for dispatch still applies in auto mode.

`AntigravitySession.deliverNonUser` submits wrapped agent text, holds it across backpressure,
and presents an accepted delivery as a **note**, not as something the user typed. From delivery
until the next genuine user prompt the gate does not treat the delivered text as consent: in
auto it uses Ask semantics, without a judge, and consults the actual agy mode to decide whether
a card can be raised. A user prompt typed **during** a delivered turn waits until that turn ends
(owner, 2026-12-05); its acceptance cannot relax the gate for the delivered turn.

**As target.** `src/core/services/dispatch-antigravity-targets.ts` starts an agy process with its
own `--gemini-dir` under `~/.claude/ui/dispatch/antigravity/<ref>`. This is the X-Agent's data
folder, **not** its workspace. The runner installs the gate there, records the agy conversation
id in the target ledger before prompting, and checks every call including child calls.

- The parent contributes deny and ask rules, not allows. No judge and no native auto: parent
  auto/full runs as `default`; plan stays plan. Target asks are forwarded to the parent with
  allow-once or deny and no durable grant. Display ids distinguish different targets' `call_1`.
- The hosted target profile is restricted to `hand_back` and, when enabled, `session_message`.
  The root's verified hosted hand-back needs no human card; messaging still checks deny and ask rules.
  Interrupting on the hand-back tool's terminal frame normally retains the prompt's usage. If
  agy reports none, a cost-capped run warns that it could not count the turn.
- Continuing the X-Agent reuses the live runner or resumes the ledger's **same conversation**
  in its original folder, after confirming the previous process exited. A missing/unsafe
  folder or mismatched id is not silently replaced. Releasing an idle runner keeps the folder.
- End for good: remove the target folder only after confirmed process exit, never by following
  a linked directory. A boot sweep handles rowless folders over an hour old. Two residuals:
  late-exit cleanup can be lost if the app quits first, and a folder kept because another live
  instance owns the row needs manual removal.

## Sign-in

agy keeps its own sign-in; ClaudeUI never reads it. The account probe uses `session/list`: a
successful answer, even an empty list, differs from `-32000` (authentication required). agy has
no `auth/status`. Advertising terminal auth adds a `terminal-login` method with `--login`.

Settings › Subscriptions starts **agy's own `agy acp --login` in the background**, not a model
session or a ClaudeUI provider login. It prints a Google link and waits on stdin; no TTY needed.
ClaudeUI offers only an HTTPS link on `accounts.google.com`. It relays the user's pasted code
once to that flow's stdin and closes the pipe, without logging or storing the code. Success
is exit 0 followed by a fresh state check, not a success string scraped from stdout.
See [the sign-in security model](../architecture/security.md) for flow ids and remote parity.

## Behaviour to allow for on this pin

- Since 1.5.30 upstream reports that ACP respects saved `settings.json` permissions
  (previously ignored). Keep the hook for ClaudeUI's rules and honor stricter native
  outcomes. Making every tool strict would also defeat native auto.
- agy's auto mode can re-run a command with `BypassSandbox` (#1964). Upstream also reports
  pre-check HTTP 429s can trigger repeated larger-model reviews and higher quota use (#1886).
  ACP does not provide review verdicts or review costs to the client.
- ACP has no atomic steer-only-if-still-busy operation. A non-wake delivery or target steer
  written **just as agy finishes** can start another turn before the old answer reaches the host.
- On macOS a deliberately detached background job already reparented outside agy's process tree
  can survive a safety trip. Killing the tree is not a sandbox or a guarantee of rollback.
- The live runner can drop the first `usage_update` or `available_commands_update` in the same
  stdout read as the `session/new` answer: it hasn't bound the new id yet. Later updates restore
  these views; this is independent of the prompt-answer usage receipt.

## Integration suite and bump gate

`AGY_INTEGRATION_TESTS=1 bun run test:integration src/integration/antigravity` runs the real,
**paid**, opt-in suite. Point `CLAUDEUI_ANTIGRAVITY_CLI` at the binary to test (default:
`~/.local/bin/agy`). Each ACP process uses an isolated `--gemini-dir`; agy itself gets the real
HOME for its existing sign-in. The delete CLI gets a private HOME. Never probe the real
`~/.gemini` or sign in/out as part of a test. Request `gemini-4-hydrogen` at `low` effort.
**A run that only skipped has not passed.**

| Spec in `src/integration/antigravity/`   | Contract exercised                                                                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agy-account-models.integration.test.ts` | `list` sign-in probe, live model/level catalog and agreement with an auxiliary recheck.                                                                            |
| `agy-gate.integration.test.ts`           | Mode-specific deny/ask/allow, child cards, plan artifacts, hook-file failure, tree kill and ACP tool coverage.                                                     |
| `agy-history.integration.test.ts`        | List a live conversation under its cwd, replay its words, distinguish a missing conversation.                                                                      |
| `agy-delete.integration.test.ts`         | Delete root and child conversations, clean their brains without touching link targets.                                                                             |
| `agy-mcp.integration.test.ts`            | Skip env-bearing servers, apply rules, defer an ambiguous name to agy's own MCP ask (rejecting it runs no server call), handle queued cancellations.               |
| `agy-hosted.integration.test.ts`         | One-shot render grant, refusal after withdrawal, rejected child MCP card reaching the parent.                                                                      |
| `agy-subagents.integration.test.ts`      | Link a successful root invoke to its child and complete the task on the child's idle `Stop`.                                                                       |
| `agy-usage.integration.test.ts`          | Attribute the native account and restore totals in a fresh session without another prompt.                                                                         |
| `agy-dispatch.integration.test.ts`       | Real target approval, metered hand-back, continuation and folder cleanup; real source with a fake target tests background dispatch, session grant and result note. |

On a new release, follow the [Antigravity bump checklist](../../.claude/skills/bump-harness/references/antigravity.md)
for Terms review, the delete and steering re-probes, installation, paid suite and real-app drive.
