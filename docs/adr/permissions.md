# Permissions: modes, rule ladders and path containment

Governs: `src/core/permissions/`, `src/core/pi/permission-engine.ts`, `src/core/pi/pi-path-scope.ts`, `src/core/pi/pi-scratchpad.ts`, `src/core/pi/PiSession.ts`, `src/core/opencode/permission-v2.ts`, `src/core/opencode/permission-compiler.ts`, `src/core/opencode/host-precheck.ts`, `src/core/opencode/session-allows.ts`, `src/core/opencode/broad-bash-globs.ts`, `src/core/opencode/subagent-permissions.ts`, `src/core/automode/allow-rule-skip.ts`, `src/core/automode/allow-rule-gate.ts`, `src/core/automode/agent-control-paths.ts`, `src/core/services/claude-settings.ts`, `src/core/services/dispatch-pi-targets.ts`, `src/core/services/dispatch-opencode-targets.ts`, `src/core/services/dispatch-claude-targets.ts`, `src/core/services/cross-engine-dispatcher.ts`, `src/core/services/dispatch-target-rules.ts`, `src/core/pi/allow-rule-action.ts`, `src/core/opencode/allow-rule-action.ts`, `src/shared/permission-modes.ts`

What a session may do without asking, on every engine: the four autonomy modes and the default a new session
starts in, how the user's Claude permission rules (`allow`/`ask`/`deny`, `additionalDirectories`) are shared and
compiled per engine, the deny/ask-always ladder with plan mode on top, the auto-mode allow-rule judge skip, and pi's
path containment, scratchpad and judge-off behaviour. The judge itself (stages, read-only bypass ADR-084, judge-block
holds ADR-091, policy ADR-083) is `auto-mode-judge.md`. Claude's own auto-mode verdict on the wire (ADR-076) is
`claude-engine.md`. The opencode 2.x wire shape of the rulesets (`{action, resource, effect}`, child rulesets, the
`claudeui-xeng` tighten-only hook, ADR-097 §3) and opencode subagents (ADR-111) are `opencode.md`. pi subagents
(ADR-089) are `pi.md`. Dispatch-target autonomy (ADR-088) and a target's workdir scope (ADR-108) are `dispatch.md`.

## Auto mode is the default autonomy, set by ClaudeUI (ADR-050)

Four neutral autonomy modes (`plan | ask | autoEdit | full`) map to Claude permission-mode strings
(`plan | default | acceptEdits | auto`) in `src/shared/permission-modes.ts` (`AUTONOMY_TO_PERMISSION`,
`PERMISSION_TO_AUTONOMY`); that file is the single source for both directions. `full` is labelled "Auto mode
(default)", never "Full auto": it is classifier-gated, not approve-everything. The `bypassPermissions` mode has no
session-level equivalent in ClaudeUI.

1. **`settings.defaultAutonomyMode`** is a ClaudeUI-owned, engine-neutral setting defaulting to `full`
   (`DEFAULT_AUTONOMY_MODE`): the mode new sessions start in on Claude, opencode and pi. The Settings picker reads
   and writes it and never touches `~/.claude/settings.json`, so ClaudeUI and the bare `claude` CLI may disagree
   about the startup mode on purpose. ClaudeUI passes `--permission-mode` explicitly on every Claude spawn, so
   cli.js's own default never applies.
2. **Claude's `permissions.defaultMode` seeds it exactly once.** Absence of the setting's key (not a falsy value)
   marks a pre-upgrade profile; the seed is persisted at once so a later edit of Claude's file never re-seeds over a
   deliberate pick (`session-store.ts`). A profile that pinned `defaultMode` keeps it (a pinned `default` keeps manual
   approvals and must opt into auto in Settings, deliberately); a `defaultMode` with no ClaudeUI equivalent
   (`bypassPermissions`, `dontAsk`) seeds the default instead, which only ever de-escalates.
3. **Auto is gated at session creation, not at spawn** (`bootstrapPermissionMode`): for a Claude session `auto`
   degrades to `default` when `autoModeAvailableForEngine()` says it may not be in auto: the account cannot do it
   (the model fetch says no model supports it) or Claude settings carry `disableAutoMode: "disable"`. Both gates are
   Claude's. The opt-out is Claude Code's own setting and binds Claude sessions only (2026-11-12, ratifying the scope
   the code had): opencode and pi implement auto themselves and are not governed by Claude's settings file, so they
   start in auto and are offered Auto with the flag set. The gate applies to every path that starts a Claude run
   (new, reopened, forked, cleared, an engine switch before the first prompt), to the mode picker (2026-11-12:
   Shift+Tab and the mobile sheet no longer offer Auto to a Claude session with the flag set; before, cli.js refused
   the pick with a warning) and to a Claude session the session tools start, a stored proposal included. The
   post-spawn rejection fallback stays as the backstop.
4. **`disableAutoMode`** is read from user-scope Claude settings both nested under `permissions` and at the top
   level (cli.js honours both) and normalised into one field; `saveClaudePermissions` round-trips the on-disk nested
   value so a permission edit never drops an admin-authored flag. The Claude page of Settings turns it on and off
   (2026-11-12; ADR-009: `saveClaudeDisableAutoMode` edits Claude's file in place, and the new value reaches every
   client at once as `config:claude-auto-mode-changed`). A running session keeps the mode it has: ClaudeUI changes
   none, and cli.js re-reads its rules on a settings change but not the mode, so the flag binds a Claude session
   from its next run while new runs and the picker follow it at once. A full managed/enterprise policy read is not
   done. The flag reaches remote clients as `autoModeDisabledBySettings` (they cannot read the file).
5. **All three engines default to auto, judge cost included.** The cost is accepted because the judge fails closed:
   no judge, an unavailable judge or an unparseable verdict all degrade to asking the human, never to approval, and
   read-only calls skip the judge. The block caps (3 consecutive, 20 total, plus a same-category cap) are in
   `automode/denial-tracker.ts` (see `auto-mode-judge.md`).

## One set of user rules, a mode-to-ruleset mapping per engine (ADR-022)

The user's configured Claude permissions (`ClaudePermissions`: `allow`/`ask`/`deny` `Tool(specifier)` strings plus
`additionalDirectories`, merged from the user, project and local scopes, edited in the existing permissions dialog) are
the one rule source for every engine; there is no second store. Claude consumes them natively; pi evaluates them in
`permission-engine.ts`; opencode gets them compiled (`permission-compiler.ts` parses `Tool(specifier)`,
`permission-v2.ts` composes the session ruleset). A deny rule is never something an autonomy mode may bypass
(pinned by `permissions/__tests__/permission-conformance.test.ts`).

opencode has no mode enum: autonomy is (agent, session ruleset), last match wins, so a user rule placed after the
mode's gates outranks them. Today's mapping (`modeGates` in `permission-v2.ts`; the 2.x shape is ADR-097 §3):

- The session ruleset only **tightens**; there is no `{*: allow}` baseline (each agent starts from its own), so a
  subagent's own narrowing survives. Order: mode gates, then the user's rules (compiled allow, then ask, then deny, so
  deny > ask > allow as in Claude), then plan enforcement, hidden-tool denies, the dispatch and session-tool asks.
- `default` (also `ask`, `bypassPermissions`, and `auto` with the judge off): shell, edit, webfetch (and
  `experimental_image_generate`, `generate_image`, `generate_video`) ask; reads and the `task`/`subagent` tool stay unasked, so no subagent-spawn prompt.
  MCP tools also run unasked outside auto unless a user rule says otherwise (the agent's own baseline leaves them
  unasked; ADR-085 §3 kept that), whereas pi's default base asks for MCP: a decided difference, not a parity bug.
- `acceptEdits`/`autoEdit`: shell and webfetch ask; edits ask only for agent-control paths (ADR-084 §3).
- `auto` with the judge on: every edit, shell, webfetch, websearch, skill, subagent spawn and every MCP tool asks, so
  every call reaches the host; ClaudeUI clears ordinary edits host-side (agent-control gate) and the judge reads the rest.
  ClaudeUI's own `claudeui_*` hosted tools stay allowed (dispatch and session tools keep their own asks).
- `plan`: shell/webfetch ask; edits, image generation and the `general` subagent are denied server-side after the
  user's rules (`planEnforcement`), robust against saved allows; read-only subagents such as `explore` still work. The session runs opencode's own
  `plan` primary agent (`buildSessionRuleset` returns `agent: 'plan'`); opencode's plan-file edit allow-list
  (`.opencode/plans/*.md`) is deliberately not reproduced, so the plan agent cannot write a plan file.
- `external_directory` asks in every mode, opencode's own directories allowed first; the user's
  `additionalDirectories` become `external_directory` allows after it.
- The renderer's `TaskCard` shows a pending approval for a task call (Allow/Deny), so an ask on `task` can never
  hang silently.

"Always allow" write-back: a ticked Claude-format suggestion on an opencode approval persists the rule through
`saveClaudePermissions` (shared store, visible in the permissions UI, reapplied at the next spawn) and answers the live
ask `once`; ClaudeUI never replies `always` (ADR-085 §3).

## Deny and ask rules hold in every mode on every engine; plan mode wins; narrow allow rules skip the judge (ADR-085)

A user's deny/ask rule means the same on claude, opencode and pi, in every mode, for the session's own calls, for
subagents and for dispatch targets, matched by effect (reordered, wrapped, chained, quoted) rather than by text.
Binding rulings:

1. Auto mode: allow rules skip the judge with Claude Code parity (strip only cli.js's classifier-bypassing shapes)
   plus the safety checks of §4.
2. Whole-tool and server MCP allows can skip the judge. Parameter-scoped allows never grant.
3. **Deny and ask rules are always respected, in every mode.** Deny refuses; ask goes to the human, never the judge.
4. opencode subagents follow the PARENT session's rules and mode for every gated tool.
5. Non-auto allow behaviour is otherwise unchanged, except pi's allow tier is operator-aware like the others.
6. Plan mode wins (ruling 7 below, §3b).
7. In plan mode, edits/writes and non-read-only commands are refused regardless of allow rules, ask rules and session
   allows (opencode and pi); allow rules still apply to read-only tools.

### §1 One robust deny/ask matcher

`src/core/permissions/shell-rules.ts` (pure, never throws). `denyAskHit(command, {deny, ask})` over-approximates: a false
hit costs one prompt or one clear refusal, a miss lets a command the user said "never" run. A command it cannot
analyse is an ask.

- **Rules.** `Bash(spec)`: `x:*`, trailing ` *`, `*` are prefix; else exact (treated as prefix for deny/ask). Program
  = basename, lower-cased, `.exe` stripped; a word with `*`/`?` is a shell glob whose `*` does not cross `/`.
- **Segments.** A permissive quote-aware tokenizer run twice, bash quoting and PowerShell quoting, a hit in either
  counts. Boundaries: unquoted `&& || ; | &`, CR/LF, `( ) { }`, `<<<`; every `$( )`, backtick, `<( )`, `>( )`,
  `@( )` body is its own segment; heredocs are data unless their command runs them.
- **Program positions.** Token 0 of a segment; after shell keywords and wrappers (`sudo doas xargs env nohup time
nice command builtin exec timeout stdbuf busybox`, their flags and `K=V`, PowerShell `&`); path-qualified and
  quoted spellings; anywhere in the tail of `ssh host`, `docker exec c`, `chroot dir`. Deliberately NOT any position of
  a plain segment: `echo rm -rf`, `git rm -rf dir` and `ls -la rm` do not hit `Bash(rm -rf:*)`.
- **Quoted-content rescan.** Every quoted token is re-split and scanned with the program allowed at any position
  (`sh -c "…"`, `pwsh -Command`, `cmd /c`, decoded `-EncodedCommand`, a script spawning `["git","push","--force"]`),
  minus the data operands of data programs (`echo`, `printf`); depth-capped. A commit message quoting a denied command
  is therefore refused (the model rephrases).
- **Words.** Every rule word matches some later token in any order with any gap (`git -C . push`); `--long` and
  `--long=…`; abbreviations; short clusters as letter sets (`-rf` = `-fr` = `-r -f`); the last word of a prefix rule
  is a prefix only when it begins with `-` (`docker run:*` does not hit `docker build -t runtime`); a small
  program-scoped synonym table (`git push --force` = `-f` = `+refspec` = `--force-with-lease`; `git branch -D`;
  `rm -r`/`-R`/`--recursive`; `rm` and `Remove-Item` and their aliases). Union with the plain text match.
- **Cost.** Linear per rule word, bounded depth and token budget; past 64 KB the command is scanned flat (still
  over-approximate, never skipped). Synchronous on the main process.
- **Allow coverage** (`allowCovers`) under-approximates, in two strengths. **Lenient** (the non-auto allow tier)
  requires every segment of both readings and every substitution body to be covered, allows redirections and data
  heredocs, and lets a rule whose text is the whole command cover it as written. **Strict** (the auto-mode skip, §4)
  uses ADR-084's two-dialect lexer and refuses redirections, newlines, `$` and every construct the dialects split
  differently. Both are word-boundary prefix or exact, case-sensitive, un-normalised (`Bash(git:*)` does not cover
  `git-lfs`; `Bash(bun run test:*)` does not cover `bun run test:unit`).
- **Predicates for §4:** `isClassifierBypassingRule` (cli.js parity over the Bash and PowerShell launcher lists, with
  the wildcard test for rules that leave the program open (2.1.330);
  `Agent`/`Task`/`Monitor`/`AppifactRepl`), `isCarvedOut` (same program and one rule's positional words are a prefix of
  the other's, both directions: `git:*` contains `git push --force`), `canLaunchOtherPrograms`,
  `isLauncherShapedSegment` (a segment that runs code its own words do not show: `npx`, `bunx`, `bun x|run|-e`,
  `node -e`, `python -c`, shells with `-c`/`-Command`/`-EncodedCommand`/`/c`, `eval`, `exec`, `env`, `xargs`, `sudo`,
  `ssh`, `docker exec|run`, `git -c`, `find -exec`, `sed … e`, `awk system(`, the PowerShell launchers).

### §2 Host-side enforcement on every path a call reaches the host

Order for a shell call: §1 deny refuses with `Denied by your permission rule <rule>` (a `permission_denial` block on the
card, `source: 'rule'`); §1 ask goes to the human, never the judge; then the engine's own path.

- **pi** (`permission-engine.ts` `decideWithSource`; the dispatcher's pi targets share it): the rungs in order are deny,
  then the containment fences (ADR-110), plan (§3b), ask, hosted auto-allow, human-only path asks, session allow, the
  sensitive-edit ask, allow, and last the mode base. The Bash allow tier is lenient per-segment coverage (every `$(`, backtick, `<(`, `>(` body too).
  `mcp__server__*` is server-level (cli.js). A deny/ask hit on a Bash command with an unanalysable shape asks.
- **MCP input rules** (2026-12-20, Claude Code 2.1.353). With a whole-tool allow, `mcp__server__tool(text:red)`
  and `mcp__server__tool(text:r*)` still deny or ask for matching inputs. A scoped allow alone did not grant.
  The host ladders use `src/core/permissions/mcp-input.ts` after matching the name: split on the first colon,
  compare an own top-level string field against the entire case-sensitive pattern (`*` spans any text), and
  never normalize paths. Only a known mismatch lifts the restriction. An unavailable input, missing or non-string
  field, or unsupported specifier restricts the whole tool. Bare rules and `(*)` remain whole-tool rules.
  On pi, Claude-spelled restrictions also bind hosted tools before automatic approval. A session tool's policy
  can still refuse an ask. Hosted execution grants bind the id, tool and exact JSON arguments, including a
  dispatch target's `session_message`; `hand_back` remains the run's report (ADR-105 §3).
- **opencode** (`host-precheck.ts` `hostPrecheck`, walked by `OpencodeSession.routePermissionAsk` for own and
  child asks before the auto/human split): §1 deny, then the user's compiled deny by glob (rung 1b), then the plan
  refusal (§3b), then §1 ask and the user's ask rules by glob (the union is deliberate), then the host session-allow
  set, then (plan only) a user allow covering a plan-read-only command, then continue (judge in auto, else the card).
  Scopes are read fresh per ask, so a settings edit binds the next ask. An internal failure answers ask, never allow.
- ADR-084's read-only checker re-checks Bash deny/ask rules through §1, so the bypass and the ladders cannot disagree.
- **Dispatch targets:** every target gets the user's deny/ask rules (ADR-108 for the union of the dispatcher's and the
  target's directories) and the allow rules of its own trusted project (`targetAllowRules`; `dispatch.md`, "A target
  follows the user's allow rules"); pi and opencode apply them in their ladders, and a judged target skips the judge
  for a narrow allow as a session does (§4). Claude targets get `settings.permissions.{deny, ask, allow}` (cli.js
  honours deny/ask even under `bypassPermissions`), with settings-relative path rules anchored to `//<root>/…`, plus
  §1 in `awaitClaudeTargetApproval` for every call cli.js still asks about (an allowed Bash call no longer reaches it,
  as in a session). Target CHILD sessions are registered so their asks are forwarded and never park.

### §3 Engine-side first lines: an engine-side allow never beats a deny/ask

- **opencode broad globs** (`broad-bash-globs.ts`): every Bash deny/ask compiles to its verbatim pattern plus
  over-approximating globs (program anchored at a token start, the rule's words in order with `*` gaps, cluster
  permutations, token-anchored synonyms; capped), in every mode and after the allows, so a broader user allow
  (`Bash(git:*)`) or a session approval cannot outrank a narrower deny/ask. Glob-word rules keep their verbatim form;
  host §1 covers other word orders for anything that asks.
- **Session approvals** (`session-allows.ts`): ClaudeUI never replies `always`, because the server's saved-allow table
  is shared across chats, subagents and dispatch targets of a project and outranks asks. A per-`OpencodeSession` allow
  set keyed by the ask's own `always` patterns (the arity prefix plus ` *` for shell) is consulted AFTER §1 deny/ask
  and replies `once`; after an addition the chat's pending asks it now covers are answered. Dispatch-target opencode
  replies `once` too. There is no cross-chat allow.
- **opencode MCP rules** compile to opencode permission keys through opencode's own sanitiser, never string surgery
  (`mcp__s__t` is `sanitize(s)_sanitize(t)`, `mcp__s`/`mcp__s__*` is `sanitize(s)_*`); a server-level ALLOW needs a
  server in the live set (bridged Claude servers, `claudeui`, `GET /api/mcp`) and is never emitted when it would match
  a built-in action; a server-level deny/ask also covers that server's MCP-resource actions. Auto mode asks for every
  MCP tool. A compiled MCP deny hides the tool from the model.
- **opencode subagents (ruling 4):** the child runs under the parent's whole ruleset, so a child ask is answered by the
  parent's current rules (allow, refuse with the rule, or the card/judge, which is told the call came from subagent
  `<type>`); `subagent-permissions.ts` restores the child agent's own wholly-denied actions (details in ADR-097 §3).
- **Plan mode on opencode:** no `edit`/`shell`/`subagent` allow reaches the server (`withoutMutatingAllowRulesV2`),
  so those asks always reach the host.
- **Plan wording:** opencode has no `exit_plan` tool, so its plan refusal reads "Plan mode is read-only — present the
  plan and ask the user to leave plan mode to proceed"; pi keeps `exit_plan`.
- Rejected: replying `always` to keep opencode's native memory (cross-chat leak, outranks deny/ask).

### §3b Plan mode wins (ruling 7)

In plan mode edits/writes and non-read-only commands are refused regardless of allow rules, ask rules and session
allows, on opencode and pi; allow rules still apply to read-only tools; a user deny stays first (more specific reason).
One oracle for every engine, `isPlanReadOnlyCommand` = the UNION of pi's plan-safe list and ADR-084's read-only checker
(so PowerShell readers work on Windows); the checker's scope is cwd + additionalDirectories + the user's deny rules
only. The plan-safe list refuses what its chain split does not know: a lone `&` (a background job), a bare CR and
`( ) { }`, on top of backticks, `$(`, `<(` and newlines. `agy` on Windows runs `run_command` in PowerShell, which the
bash list does not understand (`echo (rm x)`, `ls & rm x` on pwsh 7, a bare CR, `ls \\host\share`): there the oracle is
the read-only checker alone (`planBashList: false`, set by the agy adapter on win32). On opencode a non-plan-safe command is refused even with no allow rule, and a plan-safe command a user allow
covers is answered `once` host-side. On pi the plan rung sits right after the deny rung. The opencode refusal carries
`source: 'mode'` and `TaskCard` renders it.

### §4 Auto mode: narrow allow rules skip the judge

Changed 2026-12-29: explicit grants for a named launcher trust the code it runs. For example, `Bash(uv:*)`
authorizes arbitrary Python via `uv run`. The matcher checks visible programs, not effects computed inside an interpreter.

`allow-rule-gate.ts` runs `allow-rule-skip.ts` after ADR-084 and before resolving the judge. Auto engine rulesets
strip allows except `external_directory`; the judge sees the rules (ADR-083 §3).

- **Usable rule.** Shell grants and additional directories come from user settings or a trusted workspace.
  `Bash` requires a literal program in an exact or word-prefix rule; other tools use `isClassifierBypassingRule`.
  `autoMode.classifyAllShell: true` disables shell grants. Dispatch tools never qualify. `isCarvedOut` excludes
  overlapping Bash grants (`git:*` beside a `git push --force` deny). Inspectable launchers can still qualify
  after checking the command and visible runner operands against deny/ask.
- **Coverage (strict).** Every segment under both readings of ADR-084's lexer must be covered by a usable rule, and
  the command must not hit §1. On Windows, opencode PowerShell literal single-quoted here-string stdin
  to `uv run … python [-B] -` requires the sole engine resource to equal the strict receiver, with no
  prelude or additional command. Deny/ask checks cover the original and receiver. Other lexer refusals see the judge.
  Changed 2026-12-30: a granted `uv run` may have one literal Python bytecode, UTF-8 or unbuffered flag set to
  `1`, or a numeric `Select-Object -First/-Last/-Skip` filter with read-only bypass enabled. Check exact engine
  resources; a filter without assignment also requires confirmation of the default PowerShell configuration.
- **Safety checks** (beyond cli.js):
  - a **launcher-shaped segment** can match the named program itself (`Bash(bun:*)` over `bun x foo`).
    Ambiguous wrappers, git code options, executing `find`/`sed`/`awk` and unanalysable runner tails
    retain the stricter naming check. Visible nested programs still undergo the checks below;
  - **write targets** of `rm rmdir Remove-Item` (and aliases), `mv cp touch mkdir tee` (and PowerShell forms),
    `find … -delete`, `sed -i` must pass ADR-084's path rules at every program position: inside cwd +
    additionalDirectories, no secret-shaped component (`rm -rf .git`, `touch .env`), no agent-control target
    (`agent-control-paths.ts`), the user's `Read` deny rules, realpath. Globs are allowed as operands but a glob with a
    literal part may not match a secret-shaped name; deleting a scope root or everything in one (`rm -rf .`, `rm -rf *`,
    `find . -delete`, a `mv` whose source is a root or `*`) goes to the judge; `find -delete` name filters may not be
    secret-shaped, agent-control or glob-only;
  - a **destructive git subcommand** is covered only when the rule NAMES it (`reset --hard`, `clean -f`, `checkout`
    with pathspecs/`--`/`-f`/`-B`, `restore`, `switch -f`, `branch -D|-M|-C`, `stash drop|clear`, `push` with force,
    `--delete`, `--mirror`, `--prune`, `+refspec`, `:refspec`, `rebase`, `filter-branch`, `update-ref -d`, `reflog
expire|delete`, `gc --prune`, `worktree remove -f`, `tag -d`, `remote remove`, `submodule deinit`), found past git's
    global options at every program position; `Bash(git:*)` never names one. Non-destructive forms stay covered;
  - the user's **`Read(...)` deny rules** bind the path arguments of readers (`cat head tail less more type
Get-Content gc grep rg Select-String sls`). Readers get no other scope check: an allow rule is explicit consent to
    read outside the workspace (cli.js parity).
- **Non-shell.** `WebFetch` (bare or `domain:d` by hostname or subdomain), bare `WebSearch`, `Skill`/`Skill(name)`, and
  MCP rules at tool and server level. On opencode the ask's key is translated back through the known server set: exactly
  ONE known server's `sanitize(s)_` may prefix the key, else the server is unknown and it goes to the judge. File
  tools are unchanged (an agent-control edit always sees the gate/judge); `edit`, `task`, `doom_loop`, `read` and
  `external_directory` asks never take this path. A task child's ask takes it with the parent's rules.
- **On allow:** the card and info log name the rule. No usage row or `recordAllow()` (denial caps persist).
  The synchronous decision cannot outlive a mode switch.

Consequences. Over-refusal is the price in the named shapes: a commit message quoting a denied command, `echo … | (ls);
sh`, any pipe out of a data program into a compound, a command over 64 KB. Plan mode refuses more than the allow rules
alone would (non-plan-safe commands show no card). Every opencode ask costs three synchronous settings reads.

### §5 Residuals (decided, not worth code)

A reader reporting one of these as a bug is reporting a recorded limit.

- **Matcher misses:** text that becomes a command only at run time (`while read l; do $l; done`, `base64 -d | sh`,
  `rg --pre`, `$CMD`, shell/git aliases, scripts written earlier); cmd.exe `^` escapes and `.cmd` shims; past the length cap
  the flat scan does not decode `$'…'` or `--%`; script runners by cli.js parity (`make`, `npm test`, `bun file.ts`,
  `bash x.sh`, `tar --to-command`, `rsync -e`, `tmux`, `go run`) are not launcher-shaped.
- **Accepted over-refusals (pinned by tests):** a pipe out of a data program; a data write to a script/rc/hook/`.git/`/
  agent-control path; a pipe into a compound; a leading assignment (`FOO=1 git status`) is never strictly covered;
  `Bash(npx -y x:*)` is a launcher shape; a wrapper flag that may take a value makes both following words candidates;
  a glob over-refusal (`rm *.md`); a Windows absolute path with backslashes never skips; a reader with a glob operand
  goes to the judge whenever any `Read` deny rule exists (`cat *`); an `mv` destination flag spelled outside `-t`,
  `--target-directory` or `-Destination` is read as a source (the stricter reading); a pi `bash` call whose input carries
  a `workdir` or `cwd` never skips the judge.
- **Broad allows skip the judge by cli.js parity:** `Bash(curl:*)`, `Bash(gh:*)`, `Bash(git:*)` when no git deny/ask
  exists; explicit launcher grants trust their code; readers under an allow are not scope-checked (only `Read` denies
  bind); `Bash(bun test:*)`-style script runners skip for the code those files hold; a subdirectory delete is not
  inspected for contents; git shapes outside the destructive table (aliases, `stash pop`, `commit --amend`, `merge`).
  The strict lexer unquotes, so `"git" status` is covered by `Bash(git:*)` (a deliberate deviation from cli.js's text
  prefix: the same program runs). A glob-only component is assumed not to match dotfiles (bash semantics) even under PowerShell.
- **opencode:** `webfetch`/`websearch`/MCP allow rules still beat the plan base (only `edit`/`shell`/`subagent`
  allows are withheld); a server-level MCP deny/ask over-matches built-ins when a server is named `external`, `doom`,
  `plan`, `workflow` or `apply`; a session allow on `edit *`/`webfetch *` is whole-category for that chat unless a user
  ask rule matches; a child ask card does not say it came from a subagent; opencode's own `plan_exit` question does not
  change ClaudeUI's mode (the wording tells the model to ask the user).
- **Plan-mode oracle:** commands neither pi's list nor the checker knows stay refused with no card (`cd src && ls`,
  `sed -n`, `bun run test`); the user's `Read` deny rules are not applied to plan-mode bash readers; the plan-safe
  list is quote-blind on chain operators (over-denies `grep "a && b"`) and bash-dialect only.
- **Claude dispatch targets under auto (`bypassPermissions`):** deny/ask are cli.js's own text-prefix matcher only.
- `PowerShell(...)` rules are cli.js's separate tool and are ignored here.

## Antigravity's approvals: ClaudeUI's rule ladder through a PreToolUse hook, with ACP permission requests as the cards (ADR-126)

ClaudeUI enforces the user's rules for an `agy` session itself, through a pre-tool hook, and leaves everything the
rules do not decide to `agy`: its own ask behaviour in the non-auto modes, its own auto mode in `full` (ADR-125).

- **Why not `agy`'s rule files.** Since 1.5.30 upstream reports that ACP honors saved permissions.
  The hook still enforces ClaudeUI's own rules, and a stricter native outcome stands.
  Historically, over ACP, `agy` 1.5.22 enforced no allow, ask or deny rule from any of its stores
  (CLI `settings.json`, the shared `config.json`, project config; upstream issues #1785, #1781, #1966), and
  `agy acp` takes no `--settings` (#1929). Headless `agy -p` honours the same rules, so this is an ACP gap, not the
  grammar. **Why not `toolPermission: strict`.** It makes every call ask, which also overrides the harness's auto
  mode that ADR-125 keeps.
- **The hook.** A PreToolUse hook sees every tool call in every mode: workspace reads `agy` never asks about, MCP
  calls, and each subagent's calls (with the child's conversation id and the root's). ClaudeUI writes one entry into
  the user's own global `~/.gemini/config/hooks.json` (a supported customization, ADR-124). The entry carries no
  ClaudeUI path: it executes the hook named by an environment variable ClaudeUI sets on each `agy acp` it spawns, and
  without that variable it answers `allow`, so the user's own `agy` runs behave as if no hook existed. The hook asks
  the owning session over loopback, with a per-session token (pi's bridge pattern), and prints the session's verdict.
  The decision entry has a versioned key (`claudeui-v<N>`) and switch variable. ClaudeUI leaves other builds' keys
  alone, sets only its own switch and unsets inherited switches at spawn. Exactly one entry asks the session's gate;
  two requests for a hosted call would trip it as a duplicate. ClaudeUI never removes the entry
  (owner, 2026-12-04): it is inert outside ClaudeUI, and a removal would not hold, since the next listing writes it
  again. The Settings page names the file and says the entry is inert.
- **When the entry is written.** Before the first `agy` process ClaudeUI starts, including the background processes
  that list and reopen conversations for the sidebar (owner, 2026-12-03: the sidebar lists `agy` conversations from
  the start). Those run behind a deny-all gate. So any user with `agy` installed gets the inert entry when ClaudeUI
  first lists their conversations.
- **The verdict per mode.** Auto (`full`, `agy`'s `auto`): a deny rule answers `deny` with the rule as the reason;
  an ask rule or a human-only containment ask answers `force_ask`; anything else answers `allow` and `agy`'s auto
  mode decides (an allow rule too: skipping `agy`'s monitors would need ADR-085's strict coverage checks). The other
  modes run the ladder's verdict: `allow` as `auto_approve`, `ask` as `force_ask`, `deny` as `deny` with its reason.
  `ask` and `plan` run `agy`'s `default` and `plan` modes. `autoEdit` also runs `agy`'s `default` mode, and the gate
  supplies the accept-edits verdicts. This mapping stays unchanged even though its original reason (ignored edit
  asks in `accept-edits`) no longer applies on 1.5.25. Plan mode wins
  (ADR-085), and its refusals tell the model the user leaves plan mode from the picker. The gate decides by the
  stricter of the mode the user chose and the mode the picker shows, never by one `agy` reports, so the picker never
  claims more than the gate enforces; auto semantics need both the user's `full` and `agy` reporting `auto`. While a
  mode switch is in flight, the ask allowlist reads whichever of the old and new `agy` modes honours fewer asks. The
  reason reaches the model verbatim.
- **Cards.** Every `session/request_permission` becomes a ClaudeUI approval card under ADR-038. The card re-runs the
  ladder on the request for its reason, suggestions and session-allow key, and the call's path facts are taken again
  when it is answered; a change refuses the call. A request for a call the gate never saw is refused and trips the
  session. `agy` offers only allow-once and deny; "allow for this session" and "always allow" are ClaudeUI's
  (session allows kept on the session object, the shared rule store).
- **Fail closed (updated 2026-12-05 for 1.5.25).** `agy` now runs the call on hook errors; an empty answer still
  defers, and `{}` denied without a reason until 1.5.30, when it became a deferral. ClaudeUI's POSIX wrapper (agy runs it with `sh -c`; Windows below) instead drains stdin and exits zero with an
  explicit decision. The script writes one serialized decision and a completion marker separated by a raw newline (impossible
  inside serialized JSON). The wrapper strips the marker; incomplete, missing or unknown answers become an explicit
  denial. The script answers within 15 s of its process start under normal scheduling, well before the entry's 60 s timeout.
- **A runtime tripwire.** `agy` re-reads `hooks.json` on every call and runs no hook at all when the file does not
  load, and one malformed but valid-JSON entry anywhere in it (a `timeout` written `30.0`, a `type` other than
  `command`, an event given as an object) is enough. So the file is checked against `agy`'s hook schema, not merely
  parsed, before each spawn, before each prompt and on every change (a folder watch plus a stat poll, so a linked
  file is covered). The gate records each call it decides; a tool call `agy` reports over ACP that the gate never
  saw, a call it answered `force_ask` that runs without asking, or one it answered `deny` that completes, trips the
  session. A trip kills `agy`'s process group and every descendant (on Linux also every process in its session),
  withdraws the cards, and leaves the session unsafe until it is reopened. A `failed` call during the user's stop
  is excused, as is `agy`'s plain-string `tool call denied by pre-tool hook:` from an earlier hook on an explicitly allowlisted built-in. Unknown tools and MCP servers do not get that exception:
  their text cannot prove a call did not run. Even a genuine hook-unavailable denial on an unseen MCP call trips. Hook execution and JSON errors no longer stop calls.
- **Several hooks.** `agy` merges every PreToolUse answer most-severe-first (deny, then `force_ask`, then
  `auto_approve`, then `allow`), so another hook (the user's, a plugin's, or a repository's `.agents/hooks.json`)
  can tighten ClaudeUI's verdict but never loosen it.
- **Tools `agy` can ask about.** Root `read_file`, `write_file`, `edit_file`, `run_command` and MCP calls can raise a
  card in every mode. A child can ask for the same tools in `default`, `accept-edits` and `auto`; in `plan` or an
  unknown mode only its reads and commands can ask. In `default`, a child edit raises a request natively too, so
  honouring the hook there is inferred; `auto_approve` suppresses that native ask. A subagent can edit with approval
  in asking modes; in `full`, an ask rule on edits or an agent-control edit raises a card instead of a refusal.
  Every ask outside this table (including web and browser tools) is refused with its reason. Live sessions and
  dispatch targets refuse an unreadable or below-floor `initialize.agentInfo.version` before opening a conversation;
  deny-all auxiliary reads are not subject to that runtime check.
- **Refused outright.** `schedule`, `run_workflow`, `run_workflow_agents` and `swarm`, whose work can run later or
  elsewhere, outside the gate; and `send_message` to a conversation outside the session's tree (`agy` does not
  confine recipients). The tree is the root plus the children `agy` has reported over ACP.
- **`agy`'s own folder.** `<gemini-dir>/**` is a human-only ask (it holds `agy`'s settings, hooks, sign-in and other
  conversations), and the gate's own files (the global hooks file, the hook script folder, the workspace
  `.agents/hooks.json`) are refused in every mode, reads included.
- **The session's own artifact folder** (`agy`'s `brain/<conversation>/`, where plan mode writes its plan) is
  writable in every mode, plan mode included, as a Claude session's plan file is: only the calling conversation's
  own folder, checked host-side against the folder `agy` reports, with every spelling of the path landing inside it.
  `.system_generated/` and agent-control names are excluded, and deny rules, ask rules and the symbolic-link fence
  still apply.
- **The adapter only adds asks.** Mapping `agy`'s tools onto the ladder never removes a rule check: an unknown tool
  or an argument it cannot read is asked about, a shell command is always checked against the Bash rules.
- **Hook runtime.** The desktop runs the hook with Electron as Node (`ELECTRON_RUN_AS_NODE` set on the hook's own
  exec only); the headless server needs a Node 22.19 or later (its own binary under Node, else one on `PATH`), or
  the session does not start. The Windows entry is in the subsection below.
- **Accepted residuals.** If `agy` kills the wrapper at 60 s or cannot spawn it (for example, the process limit is
  exhausted, which an agent can provoke), the call can run. A root call unseen by the gate trips, subject to the
  other-hook-denial and user-stop exceptions above. A tool the gate denied that runs and then reports `failed`
  (for example an MCP error or a failed edit) does not trip; a command that ran reports `completed` even on nonzero
  exit and does trip. A child's ignored `force_ask` can trip through its post-tool record after execution; an unseen
  or deny-decided child call that runs without asking stays invisible. The file watch detects a broken `hooks.json`
  mid-turn; the per-prompt check catches it before the next prompt. In `default`, top-level workspace `.env`,
  `.git/…` and `.vscode/…` reads can raise a native card even after `auto_approve`: an extra card, not a bypass. The gate's
  token is in the agent's environment, so a forged request can plant a record for a future call id. `agy`'s auto
  mode can rerun a command outside its sandbox (upstream #1964). On macOS, a background job a command deliberately
  detached and its shell re-parented to `launchd` survives a trip, because macOS exposes no session id to find it by. A server removed in ClaudeUI comes back when an
  older `agy` conversation resumes (`agy`'s behaviour; masking it fails), and a re-passed server whose command fails
  falls back to the command `agy` stored. The hosted-tool shim's readiness proves only that a token holder
  initialised, and a token holder can evict the live shim (availability only). A delivery or a target steer written
  as `agy` finishes can wake it. Claude-spelled deny rules for ClaudeUI's own tools are not honoured (shared with pi).
  A target folder whose removal waited on a late process exit stays if the app quits first, and one kept because
  another ClaudeUI instance owns the row stays until removed by hand. A hand-back interrupt that lands while the
  model streams would drop that turn's usage (a capped run says so); observed, it lands at the post-tool boundary
  and the usage survives.

- **MCP servers ClaudeUI passes to `agy`** (S8). Stdio only; http and sse servers are skipped with a reason.
  `agy` stores every passed server (command, arguments, environment) in plaintext in its conversation database and
  restarts it on resume, so a server with any environment variable is skipped (owner, 2026-12-04), decided on the
  raw catalog entry before any `${VAR}` expansion. The one exemption is a plugin server whose only environment keys
  are the three paths ClaudeUI injects (`CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`) with exactly
  the injected values (owner). Arguments that look like credentials skip the server; the check is a heuristic, and
  bare UUIDs and AWS key ids pass.
- **Known MCP servers.** The gate resolves an `mcp_*` call to a server only when exactly one known server matches.
  Known servers are tagged by origin: passed by ClaudeUI, `agy`'s global config, or stored for that conversation. A
  stored or global name never resolves as ClaudeUI's. An unreadable or oversize global config refuses a session
  start and suspends MCP approvals in a running session; an empty one means no global servers.
- **Allow rules in auto.** A second evaluation with the judge off applies the user's allow rules, session allows and
  the hosted auto-allow only to MCP calls that resolve to a ClaudeUI-passed server and to ClaudeUI's own hosted tools
  (session tools ClaudeUI's policy allows included). It answers `auto_approve` there. Otherwise a deferral can
  result in native approval: from 1.6.0 consumer Auto may trust a non-destructive MCP read-only hint. That hint
  cannot override a ClaudeUI deny or ask, or substitute for a hosted grant. A session allow on `dispatch_agent`
  holds in auto (owner), and `Allow(mcp__*)` covers `dispatch_agent`, as in Claude Code.
- **A child's MCP call.** The gate relies on `force_ask` for a child's `mcp_*` in `agy`'s `default`, `accept-edits`
  and `auto` modes. A 1.6.1 plan-mode probe also raised a card, but did not distinguish a native ask from
  one forced by the hook. Keep refusing those asks in `plan`.
- **ClaudeUI's hosted tools in `agy`.** A per-session stdio MCP shim serves them over loopback. A call runs only with
  a one-shot grant the gate minted for a live root ACP call with the same id, name and arguments hash, approved
  before `agy` is answered; the shim's token alone runs nothing. `dispatch_agent` from `agy` always runs in the
  background (`agy` kills an MCP call after 3 minutes). The shim's folder is a protected gate file.
- **After a delivered message.** Until the user's next genuine prompt, the gate asks a person (no judge). A prompt the
  user types while the delivered turn runs waits until that turn ends, so the user's words never share a turn with
  the delivered text (owner, 2026-12-05).
- **The record-only hook.** A second, silent PostToolUse/Stop entry forwards only call identities and completion
  status; the tripwire uses it to catch a child's call that ran unasked.
- **A tripwire exception.** After a non-allow card answer, `agy` cancels the rest of that turn. A queued call it never
  started arrives as one bare `failed` frame with no output and is not a trip; a `completed` one always is.
- **`agy` as a dispatch target.** Each X-Agent runs its own `agy acp` with `--gemini-dir` set to a folder ClaudeUI
  owns, `~/.claude/ui/dispatch/antigravity/<ref>` (the config root is resolved once; everything beneath it must be a
  real directory), with the gate installed in that folder's hooks file. The gate decides every call with the target
  rules (the parent's deny and ask rules, no allows, no ClaudeUI judge); `auto` and `full` run `agy`'s own `auto` mode
  (whose command reversibility adjudicator explicitly ignores `USER_INPUT`, degrading cleanly to `default` when `agy`
  does not offer `auto`), with `DISPATCH_PROMPT_PREAMBLE` ahead of initial dispatch prompts and human-only path
  containment / sensitive-path `force_ask` still enforced in front; plan stays plan.
  Its asks become forwarded cards on the parent (allow once or deny). `hand_back` is answered `auto_approve` only for
  the root conversation's call to ClaudeUI's hosted server; `session_message` goes through deny and ask rules first. The
  folder is removed only when the X-Agent ends for good, after its process exit is confirmed; a boot sweep removes
  folders with no row that are over an hour old.

### Windows (agy 1.5.25, probed on x64)

- **How agy runs a hook.** As `cmd /s /c "<command>"`, without `/d`: a Command Processor `AutoRun` runs first and
  prints into the hook's stdout, and `/s` makes the command run exactly as written. The payload carries Windows
  paths. A decision printed by `echo` (CRLF-terminated) is honoured, a deny reason reaches the model verbatim, and a
  failing hook (exit 1, no stdout) fails open as on POSIX. A hook that never reads stdin works with a 24 KB payload,
  so the Windows entry has no drain (`more` is none: it pauses at 65,534 lines). `cmd /s /c` waits for a
  GUI-subsystem runtime, so Electron as Node behaves as `node.exe`. A second PreToolUse handler that errors does not
  defeat a deny.
- **The entries** (`AGY_HOOK_COMMAND_WIN32` in `agy-hook-source.ts`, `agyRecordEntry` in `agy-record-source.ts`) are
  chosen by platform; the POSIX entries are unchanged byte for byte, so their key versions stand. The decision
  entry is `(if defined <switch> (set "ELECTRON_RUN_AS_NODE=1" & set "NODE_OPTIONS=" & "%CLAUDEUI_AGY_NODE%" "%<switch>%"
|| echo <deny>) else (echo {"decision":"allow"})) & exit /b 0`. The switch-off branch runs only `cmd` built-ins,
  so no file in agy's working directory can be run there. `ELECTRON_RUN_AS_NODE` is set on the hook's own exec
  only. `|| echo <deny>` turns any nonzero exit of the runtime (a crash, a missing script or runtime, an unset
  variable) into the deny. `exit /b 0` ends every branch: a nonzero hook exit is a hook error and fails open. The
  deny's text holds none of `" ( ) & | < > ^ % !`, because it sits unquoted in a `cmd` block (a test asserts it).
  The script prints the bare JSON on win32 and writes it once before exiting 0: `cmd` cannot check a marker, and
  trailing text makes agy reject the answer and fail open. The record entry has the same shape, discards its
  output, and its timeout is 10 s (3 s on POSIX).
- **The `cmd.bat` hijack.** agy (Go) will not run a bare command that resolves to a file in its working directory,
  so a `cmd.bat` in the workspace made the hook fail to start, and the call ran. `NoDefaultCurrentDirectoryInExePath=1`
  in agy's environment makes `cmd` skip the working directory too, and the deny holds again. Every agy ClaudeUI
  spawns on win32 carries it (`agySpawnEnv`, `withoutAgyEnv` in `agy-data-dirs.ts`: sessions, the auxiliary
  reader, sign-in, `conversations clean`). Trade-off: a command agy runs through `cmd` no longer finds a program in
  the current folder without `.\`; agy's agent runs commands in PowerShell, which never did. On win32 the same two
  functions strip `ANTIGRAVITY_*` and the hook switch in any case (Windows environment names ignore it); POSIX matches
  the exact case.
- **The entry self-test** (`agy-entry-selftest.ts`, run by `AgyGate.start()` after the entry is written and before
  the gate reports ready, win32 only). It runs the entry as agy does: `%SystemRoot%\System32\cmd.exe` by absolute
  path, `/s /c` with verbatim arguments, the hook script's folder as cwd (never the workspace), empty stdin, agy's
  spawn environment without the gate address and token, 10 s per run with a tree kill (a timeout is reported as
  the runtime, or `cmd.exe` for the first run, not answering within 10 s). With the switch off the
  output must be exactly `{"decision":"allow"}`; with the switch on, the real script and runtime and no gate
  address, exactly the script's "payload is not JSON" deny; both exit 0. A mismatch refuses the session, naming
  what was seen and the likely causes (a Command Processor `AutoRun`, a blocked `cmd`, a runtime that does not run
  as Node). The switch-off run (`cmd` built-ins only) runs at every gate start, so an `AutoRun` added mid-run
  refuses the next session; only the switch-on pass is cached for the app run, per runtime, script and command.
- **Paths.** `exactPath` in `agy-ladder-adapter.ts` treats a drive-letter path as exact when its backslash
  spelling (`/` turned into `\`, which is what Win32 and agy do with it) is not `suspiciousWindowsPath` and is
  one pi's resolution leaves unchanged; `D:/a/b` is exact, `D:/a//b`, `D:/a/../b`, `//?/…`, `//server/…` and the
  Git Bash `/c/…` form are not and ask. Agents copy `/` spellings from their briefs, so asking about every one
  put a person in front of every file call. The plan-artifact allowance and a `Cwd` argument inside the workspace
  use that test, and a `Cwd` is placed by its backslash spelling. A slash spelling outside the workspace now gets
  the backslash spelling's answer: in auto that is agy's own monitors, not a card.
- **Cost.** The user's own `agy` runs ClaudeUI's entry on every tool call (its switch-off branch: built-ins only).
- **Residuals.** The script writes its answer and the process crashes before exit (two answers, invalid, fails
  open); a hang past agy's 60 s (the script's own deadline is 15 s); intermittent `AutoRun` output after the
  self-test passed. The tripwire is the backstop, and issue #313 tracks its gap: a `deny` record whose call ends
  `failed` without agy's `tool call denied by pre-tool hook:` text is not tripped.

Revisit when `agy` enforces its own rules over ACP: the hook may then shrink to what `agy` cannot express (path
containment, agent-control paths).

## pi paths are contained to the workspace, a switched-off judge asks like Ask, session allows never stand in for the judge (ADR-110)

pi has no sandbox and no permission system; ClaudeUI gates every pi tool call through the bridge extension's
`tool_call` hook and the shared ladder in `permission-engine.ts`. This section binds pi sessions, their host-run
subagents (the parent's workspace) and pi dispatch targets (the target's directory plus ADR-108's scope). Containment
applies only when the caller passes a scope (`ctx.scope`); `bypassPermissions` ignores it.

### Path containment (pi's path tools: read, edit, write, grep, find, ls) (ADR-110 §1)

The **workspace** is the session's directory and the user's `permissions.additionalDirectories` (resolved against the
directory of the settings listing them), plus two allowances that are not roots: the session **scratchpad** (read and
write) and the project's temp directory (read). The rest of the OS temp directory is outside (rejected as a root:
Accept Edits would overwrite other applications' and sessions' temp files unprompted).

**Placing a path.** The ladder resolves `path` exactly as pi will (unicode spaces, one leading `@`, Git Bash/MSYS/WSL
drive forms on Windows, `~`, `file://`, then `resolve(sessionCwd, p)`, never the host's drive), picks the same `read`
file-name fallback pi picks, then takes the real landing: the deepest existing ancestor's realpath plus the missing
tail. A landing that cannot be determined (permission denied, a link loop, a dangling link in the chain, more than 40
hops, an unreadable link) is **unresolved**.

**Network paths are never touched.** A network path (UNC, WebDAV, `file://host/…`, any `\\?\` or `\\.\` form, local
ones included, whose card says "a device or extended-length path") or a path reaching one through a link gets no
`exists`, `realpath` or `lstat` call (those would open an SMB/WebDAV connection and leak NTLM credentials to a host
the model named, before any decision). The gate walks local ancestors with `lstat`/`readlink` only and treats a link
whose target is a network path as unresolved. A network path listed as an additional directory is not probed. The POSIX
counterpart is the automount and kernel-redirect namespaces, classified from the spelling alone (first component of
the resolved path, case-insensitive, `.`/`..` folded, zero-width and bidi characters ignored): `/net/<host>/…` on every
POSIX platform and, on darwin, `/Network/…`, `/.vol`, `/.file`, `/.nofollow`, `/.resolve`. The link walk follows a link
the way the kernel does and never folds `..` by text (the target's raw text is judged first, its components spliced
in front of the parts still to walk, each new prefix checked again). On win32 the walk refuses what it cannot place:
NT object paths (`\Device\…`, `\GLOBAL??\…`, `\GLOBALROOT\…`) and drive-relative `D:foo` are unreadable, and so is a
relative link target containing `..` (a junction and a symlink read it differently; the over-ask is rare). A session
whose own directory sits under such a namespace asks on every call (no exemption; issue #163 tracks one).

Every spelling (the resolved path and its landing) must lie inside a root, compared lexically and by real path
(Windows case-insensitively, UNC never against a non-UNC root). `grep`, `find`, `ls` without `path` search the session
directory; their `glob`/`pattern` arguments are filters, not roots, so only `path` is gated.

**Decisions**, after deny rules (which match every spelling, landing included; ask rules too) and before everything else:

- A write or edit whose leaf is a symbolic link (or junction, or a dangling link) is **denied** in every mode with
  Claude Code's message ("Refusing to write …: it is a symbolic link. Write to the link's target path instead").
- With `permissions.blockReadsOutsideWorkingDirectories: true` (any settings scope), a read or search outside the
  workspace, or one that cannot be placed, is **denied** in every mode, nothing below lifting it; additional directories
  only project settings list do not count for it (Claude Code parity).
- After the ask tier, a **human-only** ask (never the judge, in every mode, no "always allow" suggestion): an
  unresolved path (every network path included) for read and write alike; a Windows DOS device component (`CON PRN AUX
NUL COM1-9 LPT1-9`, the superscript forms, `CONIN$`, `CONOUT$`, any extension, trailing colon or spaces, also through
  a link whose target text has one) placed from its spelling alone with no filesystem call (even though Windows 11 opens
  `aux.ts` as a file; asking is the safe side); for edits and writes only, a Windows path form that can name another
  object (trailing dot or space, `:` streams, `...` runs) and an edit whose landing a link carried outside the workspace.
  A read of those last forms takes the outside-read row below.
- Otherwise the mode base:

| mode                                          | read/search in | read/search out | edit/write in                    | edit/write out |
| --------------------------------------------- | -------------- | --------------- | -------------------------------- | -------------- |
| Ask (`default`); `auto`/`full` with judge off | allow          | ask             | ask                              | ask            |
| Accept Edits                                  | allow          | ask             | allow; agent-control path asks   | ask            |
| Plan                                          | allow          | ask             | deny                             | deny           |
| `auto`/`full` with the judge on               | allow          | **allow**       | allow; agent-control path: judge | judge          |

Reads outside the workspace are not judged in auto (Read/Grep/Glob are in Claude Code's classifier-safe set and a
judge call per read is too costly; rejected alternative: judge every outside read); `blockReadsOutsideWorkingDirectories`
is the control, and Claude Code's one-time "outside read" prompt is not reproduced. The scratchpad is writable in every
mode but plan; agent-control names inside it still ask (stricter than Claude Code).

**Pinning.** An allowed path-tool call is returned to pi with `path` replaced by the path that was checked, so a drift
between ClaudeUI's copy of pi's resolution and pi's own can only cost a prompt, never open another file. The ladder: the
absolute path when pi's own resolution returns it unchanged; else the cwd-relative spelling when it round-trips and does
not start with `..`; else the model's own spelling, only if pi resolves it to the checked path, it does not climb above
the cwd, is not drive-relative (`C:x`) and on Windows not rooted-driveless; else the call is **denied**, never ungated. A
call that waited on a human is placed again before it runs and is denied ("the path changed while awaiting approval") if
anything that decided the verdict changed (a missing leaf that appeared at the same landing is not a change).

**Boundary.** A permission gate, not a filesystem sandbox: a link swapped in between check and open, hard links to
outside files, mapped network drives (`net use`, `subst`) and exotic Windows junction/symlink combinations are outside
it. Shell commands are not contained (as in Claude Code): the judge in auto, the human otherwise. A caller that passes no scope gets no containment and matches the one spelling.

### Scratchpad (ADR-110 §2)

Each pi session gets `<realpath(tmpdir/claudeui-<uid>)>/<project-key>/<session-key>/scratchpad` (project key = directory
with non-alphanumerics replaced by `-`, capped with a hash; the session key is pi's own session id, stable across
resume). The base carries the uid on POSIX so a second local user is not locked out; on Windows it is `claudeui`. Every
level is created `0700` and checked to be a real directory (not a link or junction) owned by the current user on POSIX;
any failure leaves the session without a scratchpad rather than trust a preplanted path. On Windows the per-user `TEMP`
is assumed private (no owner check). The main agent, its subagents and pi dispatch targets are told the path through
`--append-system-prompt` and to use it instead of `/tmp`. It is deleted when the session (or the X-Agent) is deleted,
never before. A temp dir or home containing a unicode space pi folds makes the scratchpad unreachable by its absolute
spelling, so calls are judged as outside paths (an ask, never an allow: fails safe).

### A switched-off judge asks like Ask (ADR-110 §3)

The ladder takes the user's effective mode and whether a judge is on. `auto`/`full` with the judge on decide from the
Accept Edits base with allow rules stripped; with it off they decide from the `default` base with the user's full rule
set (their allow rules are how they stop being asked). opencode gates a judge-off auto like `default`. A pi dispatch
target keeps its target rules (deny/ask, and the allow rules of its own trusted project, `dispatch.md`) and, with the
judge off, asks like `default`, not allow-all (ADR-088).

### Session allows never stand in for the judge (ADR-110 §4)

Under a judged auto mode a session allow does not answer for sub-agent launches, messages, unclassified tools,
agent-control edits, or paths outside the workspace or unresolved. pi's session allows are scoped to one resolved path
for edit, write, read, grep, find and ls (`read:<path>`; a search without `path` is keyed by the working directory), so
one click on an outside file is not a standing allow for the disk. A human's click is still honoured outside the judge.

"Always allow" suggestions follow the verdict. A call that asked only because its target is outside the workspace
suggests path-scoped rules (`Read(//<dir>/**)`, `Edit(//<dir>/**)`; `//` marks an absolute path), never the bare tool
rule, and none where nothing is safe to scope (a filesystem root, a glob character). An in-workspace edit or write card
suggests `Edit(//<root>/**)` for the narrowest workspace root holding the landing, never bare `Edit`/`Write`; a bash
card keeps its prefix rule. **No suggestion at all** on an edit of an agent-control path, a human-only card, or a pi
path-tool card raised by a user ask rule (a Bash card raised by an ask rule still offers its prefix rule). Each of those is asked before the allow tier, so a saved allow could never silence it.

### The bridge refuses to start without credentials (ADR-110 §5)

The bridge extension throws before registering anything when its URL or token is missing; pi reports the failed load
and exits 1 and the session error quotes pi's credential-free diagnostic. (pi runs every tool ungated if no `tool_call`
handler exists, so an inert load must be impossible.)

### Rule kinds (ADR-110 §5a)

As in Claude Code, an `Edit(...)` rule governs every file change (pi's `edit` and `write`) and a `Read(...)` rule every
read of the file system (pi's `read` and the `path` of `grep`/`find`/`ls`), in every tier; `Write`, `Grep`, `Glob`, `LS`
keep their own tools. A rule on a directory also holds for a search rooted there. (opencode folds `Write` into `edit`
and keeps search tools apart from `read`.)

### `Agent`/`Task` rules (ADR-110 §6)

`Agent`, `Task`, `Agent(<type>)`, `Task(<type>)` match pi's `agent` tool only (not `dispatch_agent`, not
`send_message`); the specifier is a case-sensitive glob over `subagent_type` (default `general-purpose`). Deny and ask
both bypass the spawn shortcut, so an ask rule raises a card in every mode (in auto, the human, never the judge).

### Agent-control list = ours + Claude Code's (ADR-110 §7)

The shared list (`automode/agent-control-paths.ts`) includes Claude Code's sensitive directories (`.idea`, `.cargo`,
`.yarn`, `.mvn`, `.config/git`) and files (git config, shell rc and profile files, package-manager, runtime,
build-tool and hook-runner configs, wrapper properties, `pyrightconfig.json`); an entry may span components. The
predicate, opencode's edit patterns, the redirect scanner and the allow-rule glob guard read one table. opencode
Accept Edits asks for these names too.

**ADR-110 §7a. A sensitive edit asks before the allow tier (pi).** With a path scope, an edit or write whose agent-control match
holds on any spelling (the model's, the canonical one, the link landing), in every mode but plan and
`bypassPermissions`, asks after the session-allow rung and before the allow tier: the judge in a judged auto mode, the
person everywhere else, inside the workspace or out. So a user `Edit(.claude/**)` allow (or bare `Edit`) never writes
there unasked. Deny rules still deny. This mirrors Claude Code's write-permission order.

**ADR-110 §7b. Rules match where the call lands.** Deny and ask rules match EVERY spelling (canonical path, the model's, the
link landing): more asking is the safe side. An allow rule matches where the call really lands (the landing, else the
canonical path), never a link's spelling, which can be re-pointed: `Read(//repo/lnk/**)` does not allow a read through
`lnk`; `Read(//elsewhere/**)` does when `lnk` lands there. The landing also counts under the logical spelling of a scope
root reached through a link (cwd `/logical` to `/physical`), so a cwd-relative `Edit(src/**)` keeps working in a project
reached through a link (macOS `/tmp`, a symlinked `~/code`) without widening. The suggestion on an outside read names the
landing directory.

Consequences. In Ask, Accept Edits and Plan a pi read outside the workspace raises a card; in ClaudeUI's own git
worktrees `node_modules` and `vendor` are junctions into the main checkout, so reads there ask outside auto (Claude Code
behaves the same). Auto spends judge calls on edits outside the workspace and on the extended sensitive names, none on
outside reads. A pi launched without bridge credentials no longer runs (never a supported launch).

## Retired

- ADR-067 — Codex under ClaudeUI's shared permission model — removed with the Codex engine (2026-10-29); the shared ladder it extended is ADR-085 and ADR-110.
