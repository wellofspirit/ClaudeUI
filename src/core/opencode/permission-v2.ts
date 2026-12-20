/**
 * ClaudeUI's permission model compiled for opencode 2.x (ADR-097 §3, amending
 * ADR-022 and ADR-085 for the 2.x engine). Pure: no I/O, no logger.
 *
 * ## 2.x facts this module is built on (`vendor/opencode-src` @ v2.2.5; 2.0.26 differs in `external_directory`, below)
 *
 * - A rule is `{action, resource, effect}`. A call is checked against
 *   `agent.permissions ++ session.permissions` (`core/src/permission.ts`
 *   `configured`), LAST MATCH WINS (`evaluate`, `Wildcard.match` on both
 *   fields), no match = `ask`. Every resource of the call is evaluated: any
 *   `deny` → `BlockedError` (model sees `permission.rejected` "Permission
 *   denied: <action>", no rule dump), any `ask` → `permission.asked`.
 * - The deny check runs over the configured rules ONLY. After it, the
 *   project's SAVED allows (`/api/permission/saved`, the "always" table in the
 *   shared DB) are appended — so a saved allow outranks any session `ask`, but
 *   never a `deny`. Since 2.4.3 they are the `fallback` layer of `PermissionPolicy`
 *   (`permission/policy.ts`): they settle an `ask` and never override a `deny` or an
 *   `allow` of the configured rules.
 * - `PATCH /api/session/:id {permissions}` REPLACES the session's rules (1.x
 *   appended). A child session (the `subagent` tool) is created with the
 *   PARENT's whole session ruleset (`session.ts` create: `permissions ??
 *   parent.permissions`), a snapshot; the child's own agent rules come first.
 * - Tool visibility (`tool.ts` `PermissionPolicy.isActionDenied`, 2.4.3): over the flat
 *   agent-then-session rules matching the tool's permission id, start from `{ask}`; a
 *   universal-resource rule (`*`, `**`, `* *`) resets the reachable effects to its own,
 *   any other rule adds its effect. The tool is hidden iff what is left is exactly
 *   `{deny}` — a narrow deny after a `*` deny keeps it hidden, a narrow allow or ask
 *   keeps it offered ({@link v2ToolHidden}; 2.2.x hid it only when the LAST matching
 *   rule was a `*` deny). `edit`/`write`/`patch` share the id `edit`. Code Mode's
 *   `execute` is hidden the same way.
 * - Since 2.2.0 (`tool.ts` `snapshot`) hiding `execute` does NOT hide the Code
 *   Mode tools: they are offered as DIRECT tools instead, and most of them
 *   carry no permission check at all — {@link DIRECT_TOOL_DENY_RULES}. The ones
 *   that do check ask `edit` (`opencode_worktree_remove`), the MCP resource
 *   actions (`opencode_list_mcp_resources`, `opencode_read_mcp_resource`) or,
 *   since 2.2.6, `external_directory` (`opencode_session_move`, for a
 *   destination outside the project: `tool/plugin/opencode.ts`). ClaudeUI still
 *   denies the whole `opencode_session_*` family.
 * - `experimental_image_generate` (`tool/plugin/image-generate.ts`, on by
 *   default since 2.2.2) is a direct tool that asks `experimental_image_generate`
 *   with the `provider/model` it will bill: a paid model call, gated like
 *   `webfetch`.
 *
 * ## Decisions (ADR-097 §3 "As built (S6)")
 *
 * - The session ruleset only TIGHTENS: no `{*: allow}` baseline (every agent
 *   starts from one natively). Mode gates are catch-all `ask`s, the user's
 *   compiled rules follow, then plan-mode enforcement, the Code Mode deny and
 *   the dispatch ask. Without a session-level catch-all allow, a subagent's own
 *   narrowing survives for every action the session does not name, and
 *   {@link childSessionRuleset} restores it for the ones it does.
 * - Narrow DENY rules stay server-side denies (1.x sent them as asks, because
 *   1.x's `DeniedError` dumped the ruleset into the model's context; 2.x does
 *   not, and only a deny is immune to the shared saved-allow table).
 * - Whole-category denies go LAST, so the tool is hidden (Claude Code removes a
 *   wholly denied tool from the model's list too) — {@link wireOrder}.
 * - `execute` (Code Mode) is wholly denied in every mode. (This note used to say
 *   its runtime carries an ungated `fetch`; since at least 2.2.6 that `fetch`,
 *   `core/src/codemode/fetch.ts`, asserts the `webfetch` rules, so the deny's
 *   rationale is due a review — backlog #269. The deny stands.) Its tools do not go away with it
 *   (2.2.0): they become direct tools, so every family ClaudeUI does not want
 *   the model to reach is wholly denied too ({@link DIRECT_TOOL_DENY_RULES}).
 * - `experimental_image_generate` is gated as `webfetch` is (ask in default,
 *   acceptEdits and auto; denied in plan mode): it is a paid model call, and
 *   the model may start it without the user asking for an image.
 * - `external_directory` is ClaudeUI's own ask in EVERY mode ({@link
 *   externalDirectoryGates}). Up to 2.0.24 every agent carried `{*: ask}` plus
 *   allows for opencode's own directories; 2.0.25 removed both and made
 *   `explore` allow everything (#53585, `36a38058fb`). The session rules follow
 *   the agent's, so the ask outranks even `explore`'s allow; the own-dir allows
 *   (`own-dirs.ts`) and the user's `additionalDirectories` allows come
 *   after it and win.
 * - Plan mode wholly denies `edit` (hidden; plan mode wins, ADR-085 ruling 7,
 *   immune to saved allows) and denies the `general` subagent; shell stays an
 *   `ask` the host judges per command (`host-precheck.ts`).
 */
import type { ClaudePermissions } from '../../shared/types'
import { HOSTED_TOOL_NAMES, hostedToolName } from '../../shared/hosted-tools'
import {
  CLAUDE_MEDIA_MCP_SERVER,
  MEDIA_TOOL_NAMES,
  type MediaKind
} from '../../shared/media-generation'
import { agentControlEditPatterns } from '../automode/agent-control-paths'
import { broadBashGlobs } from './broad-bash-globs'
import type { AgentPermissionOverlay } from './opencode-server-config'
import { absoluteSpecifier, pathResources } from './permission-paths'
import {
  opencodeMcpKey,
  parseClaudeRule,
  parseMcpRuleTool,
  sanitizeMcpName,
  translateSpecifierPatterns,
  type OpencodePermissionRule
} from './permission-compiler'
import {
  CLAUDE_TOOL_TO_V2_ACTION,
  isV2BuiltinAction,
  mcpSkillResource,
  V2_PATH_ACTIONS,
  type V2Action
} from './permission-keys'
import type { Permission_Effect, Permission_Rule } from './protocol-v2/openapi'
import { wildcardMatch } from './wildcard'

export type V2Rule = Permission_Rule
export type V2Effect = Permission_Effect

const rule = (action: string, effect: V2Effect, resource = '*'): V2Rule => ({
  action,
  resource,
  effect
})

// ── Claude rules → 2.x rules ─────────────────────────────────────────────────

/** Compile options. */
export interface CompileV2Options {
  /**
   * The live MCP server set (bridged Claude servers, `claudeui`, `GET /api/mcp`
   * names). A server-level ALLOW rule needs its server here; a server-level
   * DENY/ASK covers the configured name of every live server whose id the rule
   * names too. `mcp__*` restrictions expand to these servers plus `claudeui`.
   */
  mcpServers?: readonly string[]
  /** Home directory for `~/` path specifiers (default `os.homedir()`). */
  home?: string
  /**
   * The session directory. 2.x asks with a path RELATIVE to it for a file
   * inside it or inside its git worktree (`core/src/file-access.ts` `resolve`),
   * so path rules compile relative forms too (`permission-paths.ts`).
   */
  cwd?: string
  /** The session's git worktree root, when known (a settings-relative `/x` root). */
  worktree?: string
  /** The platform `//c/x` path rules are read for (default `process.platform`). */
  platform?: NodeJS.Platform
}

const slash = (value: string): string => value.replaceAll('\\', '/')

/**
 * One parsed Claude specifier → the resources it covers for `action`
 * (see `permission-keys.ts` for how each action spells its resource).
 */
function specifierResources(
  action: V2Action,
  specifier: string | undefined,
  effect: V2Effect,
  opts: CompileV2Options
): string[] {
  if (!specifier) return ['*']
  // Deny/ask path rules cover every spelling 2.x may ask with; allows stay precise.
  if (V2_PATH_ACTIONS.has(action)) return pathResources(specifier, opts, effect !== 'allow')
  // shell `cmd:*` → `cmd*`; webfetch `domain:` → URL forms; websearch legacy.
  return translateSpecifierPatterns(action, specifier)
}

/**
 * MCP asserts only `*` (tool/mcp.ts). Bind a restriction to the identifiable
 * tool even if its argument scope is malformed, never grant on a partial parse.
 */
function compileMcpRule(
  parsed: { tool: string; specifier?: string },
  effect: V2Effect,
  opts: CompileV2Options,
  push: (r: V2Rule) => void
): void {
  // parseClaudeRule leaves an unterminated specifier in the tool name.
  const name = parsed.tool.split('(', 1)[0].trim()
  const mcp = parseMcpRuleTool(name)
  if (!mcp) return
  const { server, tool } = mcp
  const live = opts.mcpServers ?? []
  if (effect === 'allow') {
    if (parsed.specifier || name !== parsed.tool || name.endsWith('__')) return
    if (/[*?]/.test(server) || (tool && /[*?]/.test(tool))) return
  }

  // Claude's dedicated servers share one opencode namespace. Translate only
  // restrictions, except for the existing whole-tool media grants. A real
  // MCP server with the same name must still receive the restriction too.
  if (effect !== 'allow' || server === CLAUDE_MEDIA_MCP_SERVER) {
    const aliases = HOSTED_TOOL_NAMES.filter(
      (bare) => (!tool || tool === bare) && hostedToolName(`mcp__${server}__${bare}`, 'mcp')
    )
    for (const bare of aliases) push(rule(opencodeMcpKey(CLAUDEUI_MCP_SERVER, bare), effect))
    if (server === CLAUDE_MEDIA_MCP_SERVER && effect === 'allow') return
  }

  // A server may join after discovery, or /api/mcp may fail. MCP always
  // asserts the single-character resource "*": `?` matches it without
  // denying ordinary external_directory paths or media model references.
  // Keep the namespace rules too: a narrow deny stops a call but does not
  // hide the tool. No wildcard grants reach this point.
  if (server === '*') push(rule(tool ? `*_${sanitizeMcpName(tool)}` : '*_*', effect, '?'))
  const servers = server === '*' ? new Set([CLAUDEUI_MCP_SERVER, ...live]) : [server]
  for (const raw of servers) {
    const action = opencodeMcpKey(raw, tool)
    if (effect === 'allow') {
      // A server grant needs a live server. Neither server nor tool grants may
      // alias a built-in (e.g. mcp__external__directory).
      if (!tool && !live.includes(raw)) return
      if (isV2BuiltinAction((key) => wildcardMatch(key, action, 'win32'))) return
    }
    push(rule(action, effect))
  }
  if (tool || effect === 'allow') return

  // Resource tools ask with the raw server name or `<server>:<uri>` and
  // MCP skills with the versioned id. `*` works directly in these resources.
  // Claude may spell a configured `my.docs` as `mcp__my_docs`.
  const names = new Set([server])
  const wanted = sanitizeMcpName(server)
  for (const raw of live) if (sanitizeMcpName(raw) === wanted) names.add(raw)
  for (const raw of names) {
    push(rule('opencode_list_mcp_resources', effect, raw))
    push(rule('opencode_read_mcp_resource', effect, `${raw}:*`))
    push(rule('skill', effect, mcpSkillResource(raw)))
  }
}

function compileTierV2(rules: readonly string[], effect: V2Effect, opts: CompileV2Options) {
  const out: V2Rule[] = []
  const push = (r: V2Rule) => {
    if (!out.some((o) => o.action === r.action && o.resource === r.resource)) out.push(r)
  }
  for (const raw of rules) {
    const parsed = parseClaudeRule(raw)
    if (!parsed) continue
    if (parsed.tool.startsWith('mcp__')) {
      compileMcpRule(parsed, effect, opts, push)
      continue
    }
    // Own keys only: a rule for `constructor` or `toString` must not compile to an inherited value.
    const action = Object.hasOwn(CLAUDE_TOOL_TO_V2_ACTION, parsed.tool)
      ? CLAUDE_TOOL_TO_V2_ACTION[parsed.tool]
      : undefined
    if (!action) continue // unmappable or a dead 1.x key — skip, never guess
    const resources = specifierResources(action, parsed.specifier, effect, opts)
    // ADR-085 §3: a shell deny/ask also covers reordered forms of its command.
    if (action === 'shell' && effect !== 'allow' && parsed.specifier) {
      for (const glob of broadBashGlobs(parsed.specifier)) {
        if (!resources.includes(glob)) resources.push(glob)
      }
    }
    for (const resource of resources) push(rule(action, effect, resource))
  }
  return out
}

/**
 * The user's Claude rules (all scopes merged) → 2.x rules, allow → ask → deny
 * so a call several tiers match resolves deny > ask > allow under
 * last-match-wins (Claude's precedence, ADR-022). `additionalDirectories`
 * become `external_directory` allows (`<dir>/*`, the resource 2.x asks with).
 */
export function compileClaudeRulesV2(
  perms: ClaudePermissions,
  opts: CompileV2Options = {}
): V2Rule[] {
  const out = [
    ...compileTierV2(perms.allow ?? [], 'allow', opts),
    ...compileTierV2(perms.ask ?? [], 'ask', opts),
    ...compileTierV2(perms.deny ?? [], 'deny', opts)
  ]
  for (const dir of perms.additionalDirectories ?? []) {
    if (!dir) continue
    const abs = absoluteSpecifier(dir, opts.home, opts.platform) ?? slash(dir)
    out.push(rule('external_directory', 'allow', `${abs.replace(/\/+$/, '')}/*`))
  }
  return out
}

/**
 * Auto mode (ADR-085 §4, cli.js parity): every ALLOW rule the user wrote is
 * left out of the server ruleset, so the calls it would answer still ask and
 * reach the host (the allow-rule skip, then the judge). Asks and denies only
 * tighten. The `external_directory` allows stay: they are compiled from
 * `additionalDirectories` — the user's configured workspace, not a per-call
 * allow (no Claude tool or MCP rule compiles to that action).
 */
export function withoutAllowRulesV2(rules: readonly V2Rule[]): V2Rule[] {
  return rules.filter((r) => r.effect !== 'allow' || r.action === 'external_directory')
}

/**
 * Plan mode (ADR-085 ruling 7): no `edit`, `shell` or `subagent` allow reaches
 * the server — appended after the plan gates they would turn its asks back
 * into allows. The user's shell allows are applied host-side for plan-safe
 * commands only (`host-precheck.ts` `allow-rule`).
 */
export function withoutMutatingAllowRulesV2(rules: readonly V2Rule[]): V2Rule[] {
  return rules.filter(
    (r) =>
      !(
        r.effect === 'allow' &&
        (r.action === 'edit' || r.action === 'shell' || r.action === 'subagent')
      )
  )
}

// ── Mode rulesets ────────────────────────────────────────────────────────────

/**
 * ClaudeUI's own hosted MCP server name on opencode (`opencode-hosted-tools.ts`,
 * `OpencodeServerManager.ts` — its tools are `claudeui_<tool>`).
 */
export const CLAUDEUI_MCP_SERVER = 'claudeui'

/**
 * The hosted cross-engine dispatch tool asks in every mode, after the user's
 * rules, so no blanket user rule can allow it silently (ADR-033 M2).
 */
export const DISPATCH_ASK_RULE: V2Rule = rule('claudeui_dispatch_agent', 'ask')

/** The hosted media tool's action on this engine: `claudeui_generate_image` / `claudeui_generate_video`. */
export const mediaAction = (bareTool: string): string => `${CLAUDEUI_MCP_SERVER}_${bareTool}`

/**
 * The hosted media tools (`generate_image` / `generate_video`, media generation) ask like any
 * tool that bills a model call. In every mode but auto's classifier they are mode gates, BEFORE the
 * user's rules, so a user's allow (`mcp__claude-ui-media__generate_image`, honoured on every
 * engine) answers it. Auto mode's gates re-state them AFTER its `claudeui_*` allow
 * ({@link autoModeGates}), so the judge (or the user's allow rule host-side) decides.
 */
export const MEDIA_ASK_RULES: readonly V2Rule[] = Object.values(MEDIA_TOOL_NAMES).map((name) =>
  rule(mediaAction(name), 'ask')
)

/**
 * Every hosted session tool asks in every mode (session tools, slice 2), so opencode
 * hands each call to ClaudeUI's `sessionToolsGate` (`OpencodeSession.routeSessionToolAsk`):
 * the scope and mode-parity decisions live there, and a mode that approves everything
 * (auto allows `claudeui_*`) must not skip them. After the user's rules, like the
 * dispatch ask.
 */
export const SESSION_TOOLS_ASK_RULE: V2Rule = rule(`${CLAUDEUI_MCP_SERVER}_session_*`, 'ask')

/** The session tools are hidden from a subagent child and a dispatch target: the root agent only. */
export const SESSION_TOOLS_DENY_RULE: V2Rule = rule(`${CLAUDEUI_MCP_SERVER}_session_*`, 'deny')

/**
 * The two hosted worktree tools (`claudeui_enter_worktree` / `claudeui_exit_worktree`, worktree
 * parity D7/D8). They move the session itself, so they are for a chat's root agent only.
 *
 * No allow rule: like Claude's `EnterWorktree(name)` they run without an ask in default and
 * acceptEdits. No mode gate asks for an MCP tool (the agent's own `{*: allow}` baseline leaves
 * it unasked, like `create_mockup`), and auto's `claudeui_*` allow covers them. A user deny or
 * ask written for either tool therefore wins on its own.
 */
export const ENTER_WORKTREE_ACTION = `${CLAUDEUI_MCP_SERVER}_enter_worktree`
export const EXIT_WORKTREE_ACTION = `${CLAUDEUI_MCP_SERVER}_exit_worktree`
/**
 * Hidden (whole-category deny) from plan mode, a subagent child and a dispatch target: plan mode
 * must not change where the session works, and the others are not the chat's root agent.
 */
export const WORKTREE_TOOLS_DENY_RULES: readonly V2Rule[] = [
  rule(ENTER_WORKTREE_ACTION, 'deny'),
  rule(EXIT_WORKTREE_ACTION, 'deny')
]

/**
 * `hand_back` (ADR-105 §3) lives on the shared hosted server, so every session of the server is
 * offered it. Only a dispatch target is meant to have it: an interactive session and its
 * subagents get this whole-category deny (hidden from the model), a target's ruleset gets
 * {@link HAND_BACK_ALLOW_RULE} instead, in every mode (auto's classifier and the asking modes
 * must never put the report behind an approval).
 */
export const HAND_BACK_DENY_RULE: V2Rule = rule(`${CLAUDEUI_MCP_SERVER}_hand_back`, 'deny')
export const HAND_BACK_ALLOW_RULE: V2Rule = rule(`${CLAUDEUI_MCP_SERVER}_hand_back`, 'allow')

/**
 * Auto mode's catch-all for MCP tools. 2.x names an MCP tool's action
 * `<server>_<tool>` (`tool/mcp.ts` `name`), so every MCP action contains `_` —
 * whichever server, whenever it connected. The direct built-ins that contain
 * `_` are `external_directory` (re-stated by {@link autoModeGates}), ClaudeUI's
 * own `claudeui_*` tools (re-allowed), the `opencode_*` direct tools and (2.4.0+)
 * `automation_*`, `machine_*`, `request_secret`, `generate_image`, `generate_video`: the first four
 * {@link DIRECT_TOOL_DENY_RULES} denies after this catch-all (wholly, so they are hidden);
 * the media tools keep the catch-all's ask.
 */
export const AUTO_MCP_CATCH_ALL: V2Rule = rule('*_*', 'ask')

/** Code Mode: hidden in every mode (its runtime has an ungated `fetch`). */
export const EXECUTE_DENY_RULE: V2Rule = rule('execute', 'deny')

/**
 * The tools that become DIRECT when `execute` is hidden (2.2.0+, `core/src/tool.ts`
 * `snapshot`: "Without Code Mode its tools would be unreachable, so expose them as
 * direct tools instead"). Most run with NO permission check of their own
 * (`tool/plugin/opencode.ts` at v2.2.6: `session_rename`, `worktree_create`,
 * `worktree_list`, `models`; `session_move` asks `external_directory` for a
 * destination outside the project only), so only a deny can stop them: in
 * every mode the model must not rename or move the session, create or remove
 * worktrees, publish artifacts or set up automations (future turns, children,
 * model-less Code Mode runs) behind the user's back.
 *
 * Hidden, not merely refused: `resource:"*"` last makes `whollyDisabled` drop them
 * from the tool list ({@link wireOrder}). `opencode_worktree_remove` is the exception:
 * its permission id is `edit` (`tool/plugin/opencode.ts` `permission: "edit"`), so this
 * deny never matches it and the edit gates would have to deny every edit to hide it;
 * ClaudeUI's own plugin refuses the call instead, in every mode
 * (`resources/opencode/claudeui-xeng/index.js` §6). `opencode_models`,
 * `opencode_list_mcp_resources` and `opencode_read_mcp_resource` stay available: they
 * read, and a model that cannot look up a model id guesses one — a server-level user
 * deny/ask still covers that server's resources ({@link compileClaudeRulesV2}). The
 * artifact and automation families only exist when the user turns those features on.
 *
 * Automations: 2.3.2 renamed the experimental schedules (`opencode_schedule_*`, flag
 * `schedules`) to automations (`tool/plugin/automation.ts`: `opencode_automation_create`,
 * `_list`, `_pause`, `_resume`, `_delete`), turned on by `experimental.automations`, the
 * old `experimental.schedules` (an alias, `schema/src/config/flag.ts` `aliases`) or
 * `all_flags`. An automation prompts this or another session of the project or a new
 * child, or runs a Code Mode action without a model, on a timer or an MCP event, so the
 * model must not create one behind the user's back. The schedule rule stays for a server
 * older than 2.3.2. 2.4.0 moved them to the top-level ids `automation_{create,list,pause,
 * resume,delete}` (`tool/plugin/automation.ts`), ON by default (config `automations`),
 * and added `opencode_list_mcp_events` (replacing `opencode_watch_mcp_event`) and the flagged
 * `machine_list`: denied by exact id, the old `opencode_automation_*` glob stays for an older
 * server.
 *
 * Console watches (`plugin/provider/opencode-watches.ts`, namespace `console_watch`:
 * `console_watch_watch`, `_unwatch`, `_watches`, `_events`; `experimental.console_watches` or `all_flags`
 * plus an OpenCode Console connection) ask no permission and wake the session on Slack,
 * GitHub or MCP events with nothing from the user: denied for the same reason.
 */
export const DIRECT_TOOL_DENY_RULES: readonly V2Rule[] = [
  // Includes 2.6.5's cross-session create and prompt (tool/plugin/cross-session.ts).
  rule('opencode_session_*', 'deny'),
  // A decision-model call, background cancellation (full_codemode), and a secret
  // request (env_secrets). None can rely on a permission prompt of its own.
  rule('classify', 'deny'),
  rule('cancel', 'deny'),
  // 2.6.5: wait can consume background reports instead of delivering them to the inbox.
  rule('wait', 'deny'),
  rule('request_secret', 'deny'),
  rule('opencode_worktree_*', 'deny'),
  rule('opencode_artifact_*', 'deny'),
  rule('opencode_automation_*', 'deny'),
  rule('opencode_schedule_*', 'deny'),
  // 2.4.0 moved the automation tools out of the `opencode` namespace, and they are on by
  // default. EXACT ids, never `automation_*` / `machine_*`: an MCP tool is `<server>_<tool>`,
  // so a glob would hide every tool of a user MCP server named `automation` or `machine`.
  rule('automation_create', 'deny'),
  rule('automation_update', 'deny'),
  rule('automation_list', 'deny'),
  rule('automation_pause', 'deny'),
  rule('automation_resume', 'deny'),
  rule('automation_delete', 'deny'),
  // Its only use is an automation's MCP-event trigger (always registered, asks its own action).
  rule('opencode_list_mcp_events', 'deny'),
  // The experimental machines tools (flag `machines`, off in releases; 2.4.3 `tool/plugin/
  // machine.ts`, `cd.ts`). EXACT ids again (a user MCP server may be named `machine`).
  // `machine_list` lists the computers the server can work on. `machine_copy` / `machine_move`
  // copy or move a file between two machines (move removes the source). `machine_forward`
  // maps a loopback port on one machine to another. `machine_unforward` ends a forward and has
  // NO permission check. `cd` changes the session's working directory, i.e. the directory
  // ClaudeUI's path rules resolve against (it can leave the project, or reach a paired
  // machine's or sandbox's), and its id has no `_`, so auto mode's `*_*` ask misses it.
  rule('machine_list', 'deny'),
  rule('machine_copy', 'deny'),
  rule('machine_move', 'deny'),
  rule('machine_forward', 'deny'),
  rule('machine_unforward', 'deny'),
  rule('cd', 'deny'),
  rule('console_watch_*', 'deny')
]

/**
 * What a throwaway session (side question, agent generation) runs with:
 * every tool hidden, so the model answers from text alone.
 */
export const THROWAWAY_RULESET: readonly V2Rule[] = [rule('*', 'deny')]

/**
 * The mode's gates, sent BEFORE the user's rules (so a user rule outranks
 * them). Asks only (plus the own-directory allows under the `external_directory`
 * ask, below): the agent's own `{*: allow}` is the baseline.
 *
 * - EVERY mode: `external_directory` asks, opencode's own directories allowed
 *   ({@link externalDirectoryGates}).
 * - default (also `ask`, `bypassPermissions` — ClaudeUI has no bypass for
 *   opencode — and auto with the classifier off): shell, edit, webfetch and
 *   `experimental_image_generate` ask.
 * - acceptEdits / autoEdit: shell, webfetch and `experimental_image_generate`
 *   ask; edits ask only on the agent-control paths (ADR-084 §3).
 * - auto (classifier on): acceptEdits, except EVERY edit asks (the host's
 *   agent-control gate clears ordinary ones) and EVERY MCP tool asks — a
 *   catch-all on the MCP action shape, so a server unknown when the rules were
 *   sent (late connect, the user's own config) is judged too
 *   ({@link autoModeGates}).
 * - plan: shell, webfetch and `experimental_image_generate` ask; edits, the
 *   `general` subagent and image generation are enforced AFTER the user rules
 *   ({@link planEnforcement}).
 */
export function modeGates(
  mode: string,
  opts: { autoMode?: boolean; externalDirAllows?: readonly V2Rule[] } = {}
): V2Rule[] {
  // `experimental_image_generate` bills a model call and can run without the user asking
  // for an image (it starts a background job), so it follows `webfetch` in every mode,
  // bypass included: opencode offers it by default (2.2.2+) and asks only this action.
  const shellWeb = [
    rule('shell', 'ask'),
    rule('webfetch', 'ask'),
    rule('experimental_image_generate', 'ask'),
    rule('generate_image', 'ask'),
    rule('generate_video', 'ask'),
    ...MEDIA_ASK_RULES
  ]
  // 2.5.1 dropped the agent baseline. MCP skills ask with both id and id@sha256:digest
  // (skill.ts, Skill.approval). Restore the digest ask before user overrides; judged
  // auto already asks for every skill, including unversioned local ones.
  const common = [
    rule('skill', 'ask', '*@sha256:*'),
    ...externalDirectoryGates(opts.externalDirAllows)
  ]
  switch (mode) {
    case 'plan':
      return [...shellWeb, ...common]
    case 'acceptEdits':
    case 'autoEdit':
      return [
        ...shellWeb,
        ...agentControlEditPatterns().map((p) => rule('edit', 'ask', p)),
        ...common
      ]
    case 'auto':
    case 'full':
      if (opts.autoMode) return autoModeGates(opts.externalDirAllows ?? [])
      return [
        rule('shell', 'ask'),
        rule('edit', 'ask'),
        rule('webfetch', 'ask'),
        rule('experimental_image_generate', 'ask'),
        rule('generate_image', 'ask'),
        rule('generate_video', 'ask'),
        ...MEDIA_ASK_RULES,
        ...common
      ]
    default:
      return [
        rule('shell', 'ask'),
        rule('edit', 'ask'),
        rule('webfetch', 'ask'),
        rule('experimental_image_generate', 'ask'),
        rule('generate_image', 'ask'),
        rule('generate_video', 'ask'),
        ...MEDIA_ASK_RULES,
        ...common
      ]
  }
}

/**
 * The `external_directory` ask every mode carries, then the allows for
 * opencode's own directories (`own-dirs.ts` `opencodeOwnDirAllows`) so
 * they stay silent. Placed in the mode gates — BEFORE the user's rules — so the
 * `additionalDirectories` allows compiled from them still win, and AFTER the
 * agent's own rules, so the ask outranks `explore`'s `{external_directory,*,allow}`
 * (2.0.25+) for it and for its subagent children. Only allows for the action
 * are taken from `ownDirAllows`.
 */
export function externalDirectoryGates(ownDirAllows: readonly V2Rule[] = []): V2Rule[] {
  return [
    rule('external_directory', 'ask'),
    ...ownDirAllows.filter((r) => r.action === 'external_directory' && r.effect === 'allow')
  ]
}

/**
 * Auto mode (classifier on): shell, webfetch, `experimental_image_generate`,
 * websearch, skill, every edit and every subagent spawn ask; every MCP tool asks
 * ({@link AUTO_MCP_CATCH_ALL}) except ClaudeUI's hosted `claudeui_*` tools (the
 * dispatch tool keeps its own ask, appended later). The catch-all also covers
 * `external_directory`; it is re-stated as the ordinary ask with opencode's own
 * directories allowed after it ({@link externalDirectoryGates}).
 *
 * `subagent` / `websearch` / unversioned `skill` have no gate in the other modes (opencode's
 * own baseline allows them): in auto mode Claude Code's classifier reads them
 * too, and a spawn's prompt is a delegation payload (policy rule 7). A `deny`
 * the user or plan mode adds later still wins — it is checked first and sits
 * after these in the ruleset.
 */
export function autoModeGates(externalDirAllows: readonly V2Rule[] = []): V2Rule[] {
  return [
    rule('shell', 'ask'),
    rule('webfetch', 'ask'),
    rule('experimental_image_generate', 'ask'),
    rule('generate_image', 'ask'),
    rule('generate_video', 'ask'),
    rule('websearch', 'ask'),
    rule('skill', 'ask'),
    rule('subagent', 'ask'),
    rule('edit', 'ask'),
    AUTO_MCP_CATCH_ALL,
    rule(`${CLAUDEUI_MCP_SERVER}_*`, 'allow'),
    ...MEDIA_ASK_RULES,
    ...externalDirectoryGates(externalDirAllows)
  ]
}

/**
 * Plan mode's server-side refusals, AFTER the user's rules so none of them
 * re-opens what plan mode closes: every edit (wholly denied → edit/write/patch
 * hidden), image generation (wholly denied → the paid tool is hidden, not
 * merely asked), the mutating `general` subagent and the worktree tools (plan mode does not
 * move the session). Robust against a stale host and against the shared saved-allow table,
 * which an `ask` is not.
 */
export function planEnforcement(): V2Rule[] {
  return [
    rule('subagent', 'deny', 'general'),
    rule('edit', 'deny'),
    rule('experimental_image_generate', 'deny'),
    rule('generate_image', 'deny'),
    rule('generate_video', 'deny'),
    ...WORKTREE_TOOLS_DENY_RULES
  ]
}

/**
 * The order 2.x sees: every WHOLE-CATEGORY deny (`resource:"*"`) moves to the
 * end, keeping its order among the others; everything else stays in place.
 * Last for its action, the deny is what `whollyDisabled` reads, so the tool is
 * hidden. Moving a deny-everything rule later only tightens: whatever it
 * passes could only have narrowed it to an ask or an allow for some resource.
 * Narrow denies stay where they are (and stay denies — see the module doc).
 */
export function wireOrder(rules: readonly V2Rule[]): V2Rule[] {
  const kept: V2Rule[] = []
  const whole: V2Rule[] = []
  for (const r of rules) (r.effect === 'deny' && r.resource === '*' ? whole : kept).push(r)
  return [...kept, ...whole]
}

/** What {@link buildSessionRuleset} needs. */
export interface SessionRulesetInput {
  /** The Claude-style permission mode (`default`, `acceptEdits`, `plan`, `auto`, …). */
  mode: string
  /** True when auto mode's classifier judges (`auto`/`full` with autoMode enabled). */
  autoMode: boolean
  /** The user's merged Claude permissions (user + project + local scopes). */
  permissions: ClaudePermissions
  /** The live MCP server set (bridged + `claudeui` + `GET /api/mcp`). */
  mcpServers: readonly string[]
  /** The session directory (path rules also compile relative to it). */
  cwd?: string
  /** The session's git worktree root, when known (settings-relative `/x` rules). */
  worktree?: string
  /** The allows for opencode's own directories (`own-dirs.ts` `resolveOpencodeOwnDirAllows`), every mode. */
  externalDirAllows?: readonly V2Rule[]
  /** Home for `~/` specifiers (tests). */
  home?: string
  /** The platform path rules are read for (tests; default `process.platform`). */
  platform?: NodeJS.Platform
  /**
   * The ruleset is a dispatch target's (the dispatcher adds the `hand_back` allow after it):
   * leave out the deny every other session gets. Default false.
   */
  handBackTarget?: boolean
  /**
   * Which of ClaudeUI's own media tools are offered to this session (the engine toggle on and a
   * usable model for that kind). Default: none, so a ruleset built without it hides ours and leaves
   * opencode's own tools as they are. See {@link mediaToolRules}.
   */
  media?: Partial<Record<MediaKind, boolean>>
  /**
   * The transition ruleset of a worktree move (D5): the user's deny/ask rules compiled for the
   * NEW base (`compileClaudeRulesV2(…, { cwd: newLocation, … })`, no allows). Merged into the
   * user's own rules ({@link withTransition}), so the trailing asks and whole-category denies stay last.
   */
  transitionRules?: readonly V2Rule[]
}

/**
 * The user's rules with a worktree move's transition rules (the user's deny/ask rules compiled for
 * the NEW base) merged in. Order: the user's non-denies, the transition asks, the user's denies,
 * the transition denies. A deny must outrank every ask (last match wins), so a broad new-base ask
 * cannot override a narrow old-base deny. Without transition rules `effective` is returned as is.
 */
function withTransition(effective: V2Rule[], transition: readonly V2Rule[] = []): V2Rule[] {
  if (transition.length === 0) return effective
  return [
    ...effective.filter((r) => r.effect !== 'deny'),
    ...transition.filter((r) => r.effect === 'ask'),
    ...effective.filter((r) => r.effect === 'deny'),
    ...transition.filter((r) => r.effect === 'deny')
  ]
}

/**
 * The whole-category denies of the media tools (hidden from the model, {@link wireOrder}):
 * ClaudeUI's own `claudeui_generate_X` when it is off or unusable for that kind, and in plan mode
 * whatever the user allowed; opencode's own `generate_X` only while ours is offered for that kind
 * (otherwise their asks from the mode gates stand).
 */
export function mediaToolRules(
  mode: string,
  media: Partial<Record<MediaKind, boolean>> = {}
): V2Rule[] {
  const out: V2Rule[] = []
  for (const kind of ['image', 'video'] as const) {
    const name = MEDIA_TOOL_NAMES[kind]
    const offered = media[kind] === true
    if (mode === 'plan' || !offered) out.push(rule(mediaAction(name), 'deny'))
    if (offered) out.push(rule(name, 'deny'))
  }
  return out
}

/** The compiled session ruleset and what the host keeps beside it. */
export interface SessionRuleset {
  /** Send as `permissions` on `POST /api/session` / `PATCH /api/session/:id`. */
  rules: V2Rule[]
  /**
   * The user's compiled rules, ALL tiers (allows included even when the mode
   * withholds them from `rules`): the host pre-check's provenance set (G9,
   * rung 1b deny) — `host-precheck.ts`.
   */
  userRules: V2Rule[]
  /** The primary agent the mode runs (`plan` in plan mode, else the default). */
  agent: 'plan' | undefined
}

/**
 * The ruleset a ClaudeUI opencode session runs with (and every subagent child
 * inherits): mode gates → the user's rules (auto: without allows; plan:
 * without edit/shell/subagent allows) → plan enforcement → the Code Mode deny
 * and {@link DIRECT_TOOL_DENY_RULES} → dispatch ask → session tools ask, in
 * {@link wireOrder}. Deterministic (equal input, equal output), so a caller can
 * skip an unchanged PATCH.
 */
export function buildSessionRuleset(input: SessionRulesetInput): SessionRuleset {
  const autoMode = input.autoMode && (input.mode === 'auto' || input.mode === 'full')
  const userRules = compileClaudeRulesV2(input.permissions, {
    mcpServers: input.mcpServers,
    cwd: input.cwd,
    worktree: input.worktree,
    home: input.home,
    platform: input.platform
  })
  const effective = autoMode
    ? withoutAllowRulesV2(userRules)
    : input.mode === 'plan'
      ? withoutMutatingAllowRulesV2(userRules)
      : userRules
  // ORDER IS LOAD-BEARING (last match wins on the wire): auto mode's gates carry
  // `claudeui_*` allow ({@link autoModeGates}), and the two asks below are what outrank it.
  // `SESSION_TOOLS_ASK_RULE` must stay the last non-deny rule: anything appended after it
  // that could match `claudeui_session_*` would silently un-gate the family in auto mode
  // (permission-v2.test pins this for every mode).
  const rules = wireOrder([
    ...modeGates(input.mode, { autoMode, externalDirAllows: input.externalDirAllows }),
    ...withTransition(effective, input.transitionRules),
    ...(input.mode === 'plan' ? planEnforcement() : []),
    ...mediaToolRules(input.mode, input.media),
    EXECUTE_DENY_RULE,
    ...DIRECT_TOOL_DENY_RULES,
    DISPATCH_ASK_RULE,
    SESSION_TOOLS_ASK_RULE,
    ...(input.handBackTarget ? [] : [HAND_BACK_DENY_RULE])
  ])
  return { rules, userRules, agent: input.mode === 'plan' ? 'plan' : undefined }
}

/**
 * The config-level overlay (`agents.<name>.permissions`, the S2 seam
 * `OpencodeServerManager.setAgentPermissionProvider`). Mode-less by nature
 * (one server serves every mode), so it carries only what holds for an agent
 * in every session that runs it: the `plan` agent never offers the mutating
 * `general` subagent. The `subagent` tool lists the subagents the PRIMARY
 * agent's own rules do not deny (`tool/plugin/subagent.ts` context hook —
 * agent rules, not session rules), so this keeps `general` out of plan mode's
 * list; the session's {@link planEnforcement} denies the call regardless.
 * Built-in agents only: an overlay entry for a name opencode does not define
 * would create a phantom agent.
 */
export function agentPermissionOverlay(): AgentPermissionOverlay {
  return { plan: [rule('subagent', 'deny', 'general')] }
}

/**
 * 2.x rules in the shape the host pre-check reads (`host-precheck.ts`
 * `HostPrecheckContext.userRules`). The matching is the same
 * glob logic on either shape, and a 2.x `permission.asked` carries the 2.x
 * action as the approval's tool name, so the ladder runs unchanged on 2.x
 * rules through this view.
 */
export function asHostPrecheckRules(rules: readonly V2Rule[]): OpencodePermissionRule[] {
  return rules.map((r) => ({ permission: r.action, pattern: r.resource, action: r.effect }))
}
