# 16. `/goal`

cli.js 2.1.330 (`vendor/claude-cli/cli.js`). `/goal <condition>` keeps the session working until an independent judge says the condition holds. ClaudeUI spawns stream-json without `-p`, and the command runs in that mode. ClaudeUI's derivation is `src/core/services/claude-goal.ts` (ADR-123); the engine-neutral state is `src/shared/goal.ts`.

## 16.1 What reaches stdout

- **The command's reply** is an assistant frame, `{type:"assistant", message:{content:[{type:"text", text}]}, local_command_source:"<local-command-stdout>…", local_command_run:{command, args}}` (the twin built near line 17565; the schema field is documented near line 2163). `command` is `"goal"` (no slash, as `command.run` carries it); ClaudeUI accepts `"/goal"` too. `text` is `Goal set: X` (followed by the model turn and one `result`), `Goal cleared: X` or `No goal set` (`/goal clear`, bare `/goal` with nothing set), `Goal active: …` / `Goal paused: …` (bare `/goal` status), or `Goal condition is limited to 4000 characters (got N)` (command handler near line 45070). The clear and error forms are followed by a `result` carrying an extra `local_command` field.
- **Each not-met verdict** is a synthetic user frame, `{type:"user", message:{role:"user", content:[{type:"text", text:"Stop hook feedback:\n[<condition>]: <reason>"}]}, parent_tool_use_id:null, isSynthetic:true}` (near line 35588). On stdout the content is one text block (captured live, 2.1.330); the transcript stores the same text as a string on an `isMeta` user row. A met verdict sends no frame. Between checks stdout also carries `system/post_turn_summary`; `stop_hook_summary` exists only in the transcript. The loop continues inside the same turn; one `result` ends it.
- **Pause and retry notices** are `system/informational` (§4.27): `Goal paused · …`, `Goal paused after 3 automatic retries …`, `Goal still active · retrying in N min`, `Goal cleared after an unrecoverable error` (near line 23505). The stop-hook cap (8 consecutive blocks, `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`; near line 12294) emits `A hook blocked the turn from ending N consecutive times…` and the goal then pauses. ClaudeUI leaves the cap alone.
- `goal_status` attachments and `active_goal` never reach stdout.

## 16.2 What reaches the transcript

cli.js appends `{type:"attachment", timestamp, attachment:{type:"goal_status", met, failed?, sentinel?, condition, reason?, iterations?, durationMs?, tokens?}}` to the session JSONL (near lines 35604-35813):

| Row                          | Meaning                                                          |
| ---------------------------- | ---------------------------------------------------------------- |
| `sentinel: true, met: false` | goal set                                                         |
| `sentinel: true, met: true`  | goal cleared                                                     |
| `met: true` (no sentinel)    | achieved; carries `iterations`, `durationMs`, `tokens`, `reason` |
| `failed: true`               | judged impossible                                                |

## 16.3 How ClaudeUI derives the state

Live: `Goal set:` starts it, `Goal cleared:` / `No goal set` end it, each `Stop hook feedback:` frame while active adds a check and the reason, a `Goal paused` informational pauses it, a user send while paused re-activates it. At each `result` with a live goal the last `goal_status` row of the transcript tail is read (retrying briefly, the row can trail the `result`) and decides met / failed / cleared. A resumed session starts from the last `goal_status` row. The transcript is located as for every other transcript read (`transcriptPathFor`).
