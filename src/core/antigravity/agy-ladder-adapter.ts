/**
 * Antigravity's (`agy`) tool calls on ClaudeUI's rule ladder (ADR-126). One agy call becomes zero
 * or more pi-shaped ladder calls, run through `decideWithSource` unchanged ("translate, don't
 * parametrize": pi, opencode and the dispatcher keep identical behaviour), plus the verdicts of
 * agy's own pre-rung. The gate (`agy-gate-verdict.ts`) folds them most-severe-wins.
 *
 * The adapter may add asks, never remove a rule check:
 *
 *  - every file argument is checked (`Path`, `TargetFile`, `DirectoryPath`, …; a write tool's as a
 *    write), and a file tool must carry its field as an absolute, already-normalised path: what
 *    the ladder places is then byte for byte what agy opens. Anything else (missing, not a string,
 *    relative, `~`, `cns://`, `a/../b`) is a human-only ask, and the ladder still sees the raw
 *    spelling so a deny rule on its resolution holds;
 *  - `run_command` always runs the Bash rule tiers on `CommandLine`; a `Cwd` outside the workspace
 *    raises the floor to ask in the non-auto modes (in auto, agy's monitors judge it, ADR-125);
 *  - MCP rules are translated to agy's spelling (`mcp_<server>_<tool>`, `.` and space become `_`)
 *    for the deny and ask tiers, where over-matching is safe; an allow rule applies only when the
 *    name resolves to exactly one known server;
 *  - `WebFetch(domain:)` and `WebSearch` rules are matched over agy's web tools here (the ladder has
 *    no web kind);
 *  - unmapped names reach the ladder as `agy:<name>` (unknown kind: asked), never raw: agy's
 *    `send_message` and `generate_image` share names with ClaudeUI's own hosted tools.
 *
 * agy's pre-rung: the gate's own files are refused in every mode, `<gemini-dir>/**` is a human-only
 * ask (it holds agy's settings, hooks and sign-in), and the session's artifact folder
 * (`<gemini-dir>/antigravity-cli/brain/<conversation>/`, where plan mode writes its plan) is
 * readable and writable in every mode, plan included: a scope allowance placed after the deny-rule,
 * symbolic-link and ask-rule rungs and before the plan rung, `.system_generated/` excluded.
 *
 * Never imports `src/shared/antigravity-tool-kinds.ts`: that table is for rendering, and a display
 * change must never move a permission.
 */
import path from 'node:path'
import { homedir } from 'node:os'
import { hostedToolName } from '../../shared/hosted-tools'
import { isSessionToolName, type SessionToolName } from '../../shared/session-tools-description'
import { AGY_HOSTED_SERVER, AGY_HOSTED_TOOL_NAMES, agyHostedBareName } from './agy-hosted-names'
import type { AgyKnownServer } from './agy-mcp-config'
import { parseClaudeRule, parseMcpRuleTool } from '../opencode/permission-compiler'
import { mcpInputMatches } from '../permissions/mcp-input'
import {
  decideWithSource,
  sessionToolUserRule,
  type MergedClaudeRules,
  type PermissionDecisionSource,
  type PermissionEngineContext,
  type PermissionVerdict
} from '../pi/permission-engine'
import {
  buildPiPathScope,
  hostPathFs,
  pathFacts,
  piResolvePath,
  suspiciousWindowsPath,
  type PathScopeFs,
  type PiPathFacts,
  type PiPathScope
} from '../pi/pi-path-scope'

// ---------------------------------------------------------------------------
// Context and results
// ---------------------------------------------------------------------------

/** What the gate knows about the session a call belongs to. */
export interface AgyGateContext {
  /** ClaudeUI's permission mode for the session: `default`, `acceptEdits`, `plan` or `auto`. */
  mode: string
  /** agy's own auto mode is active (`session/set_mode auto` taken). Only then is `auto` agy's to judge. */
  agyAuto: boolean
  /**
   * agy's own session mode as it reports it (`default`, `accept-edits`, `plan`, `auto`): which
   * tools honour `force_ask` depends on it (H4). Absent: the smallest row.
   */
  agyMode?: string | null
  cwd: string
  rules: MergedClaudeRules
  /** "Allow for this session" keys, pi's (`piSessionAllowKey` of the call's ladder mapping). */
  sessionAllows: ReadonlySet<string>
  /** agy's data folder (`--gemini-dir`, default `~/.gemini`): as spelled, and its real path taken once at session start. */
  geminiDir: { spelled: string; canonical: string }
  /** The session's agy conversation (the ACP session id): every call's `rootConversationId`. */
  rootConversationId: string
  mcpServers: readonly AgyKnownServer[]
  /** A watched global config cannot be read. No MCP identity or allow is trustworthy. */
  mcpGlobalsUnknown?: boolean
  nonUserInput?: boolean
  hostedReady?: boolean
  target?: { handBack: boolean; canMessage: boolean }
  sessionToolsGate?: (
    name: SessionToolName,
    args: Record<string, unknown>
  ) => { behavior: 'allow' | 'ask' } | { behavior: 'deny'; message: string }
  /** The gate's own files and folders (the global and workspace `hooks.json`, the hook script's folder). */
  gateFiles: readonly string[]
  /**
   * The conversations the gate has seen under this root (the root and each child that made a
   * call): `send_message` takes the spawn rung only towards one of them (round 3).
   */
  knownConversations?: ReadonlySet<string>
  /** Path semantics; default the host's. */
  platform?: NodeJS.Platform
  /** realpath for plan mode's read-only oracle; default the host's. */
  realpath?: (absPath: string) => string | undefined | null
  /** The filesystem the path facts read; default the host's. */
  fs?: PathScopeFs
  homeDir?: string
}

/** One agy tool call, as the hook payload (or an ACP permission request) names it. */
export interface AgyToolCall {
  name: string
  args: Record<string, unknown>
  /** The conversation that makes the call: a subagent's own id for a child's call. */
  conversationId: string
  rootConversationId: string
  /** The hook payload's `artifactDirectoryPath`; absent on an ACP permission request. */
  artifactDirectoryPath?: unknown
}

/** Where a verdict came from: a ladder rung, or agy's pre-rung. */
export type AgyVerdictSource =
  | PermissionDecisionSource
  /** The gate could not read the call (or it is another conversation's). */
  | 'agy-payload'
  /** A tool whose work can outlive the session's gate (`schedule`, `run_workflow`). */
  | 'agy-unprobed'
  | 'agy-gate-file'
  | 'agy-gemini-dir'
  /** An argument the adapter cannot place exactly (a file path, a URL, a command, a server). */
  | 'agy-exact-field'
  /** `run_command` with a `Cwd` outside the workspace (non-auto modes). */
  | 'agy-cwd'
  | 'agy-artifact'
  /** agy's bookkeeping tools: no effect outside agy. */
  | 'agy-inert'
  /** A tool that is itself a question to the user: agy runs it as it would without the hook. */
  | 'agy-defer'
  /** PiSession's spawn rung: launching or messaging an agent needs no card in a non-auto mode. */
  | 'agy-spawn'
  /** `send_message` to a conversation outside this session's tree (refused in every mode). */
  | 'agy-recipient'
  | 'agy-hosted-profile'
  | 'agy-session-tool'
  | 'target-hand-back'
  | 'target-message'

export interface AgyVerdict {
  decision: 'allow' | 'ask' | 'deny'
  source: AgyVerdictSource
  /** The user rule that matched, for a rule-sourced verdict. */
  rule?: string
  /** The model-facing deny text, or the card line of a human-only ask. */
  message?: string
  /** An ask a person answers in auto mode too (an ask rule, a containment or sensitivity ask). */
  humanOnly?: boolean
  /** Answer `allow` (agy decides) rather than `auto_approve` in the non-auto modes. */
  defer?: boolean
  /** Only a vetted MCP rung may bypass agy's native MCP prompt in judged auto. */
  approveInAuto?: boolean
  /** The ladder call this verdict answers, and the ladder's own verdict. */
  call?: AgyLadderCall
  ladder?: PermissionVerdict
}

/** A pi-shaped call as the ladder sees it. */
export interface AgyLadderCall {
  tool: string
  input: Record<string, unknown>
}

/** The path facts one check was decided on, for the re-check at a card's answer (R15). */
export interface AgyFactsCheck {
  tool: string
  input: Record<string, unknown>
  facts: PiPathFacts
}

export interface AgyEvaluation {
  /** agy's auto mode judges what the rules leave open. */
  auto: boolean
  /** Assigned only after checking origin, readiness, profile and root. */
  hostedBare?: string
  /** The ladder mode the call was decided under. */
  mode: 'default' | 'acceptEdits' | 'plan' | 'auto'
  verdicts: AgyVerdict[]
  /** The ladder calls made, in order: the first is the tool's own mapping (the card's). */
  calls: AgyLadderCall[]
  facts: AgyFactsCheck[]
  scope: PiPathScope
}

// ---------------------------------------------------------------------------
// The tool table (agy 1.5.22: ACP names, the headless tool list, the probes)
// ---------------------------------------------------------------------------

type PiPathTool = 'read' | 'write' | 'edit' | 'ls' | 'find' | 'grep'

/** agy's file tools: the pi tool each becomes, and the argument(s) that name its file. */
const PATH_TOOLS: Readonly<Record<string, { pi: PiPathTool; fields: readonly string[] }>> = {
  read_file: { pi: 'read', fields: ['Path'] },
  view_file: { pi: 'read', fields: ['AbsolutePath', 'Path'] },
  write_file: { pi: 'write', fields: ['Path'] },
  write_to_file: { pi: 'write', fields: ['TargetFile', 'Path'] },
  edit_file: { pi: 'edit', fields: ['Path'] },
  replace_file_content: { pi: 'edit', fields: ['TargetFile', 'Path'] },
  multi_replace_file_content: { pi: 'edit', fields: ['TargetFile', 'Path'] },
  sed_file: { pi: 'edit', fields: ['TargetFile', 'Path'] },
  notebook_edit: { pi: 'edit', fields: ['NotebookPath', 'TargetFile', 'Path'] },
  list_dir: { pi: 'ls', fields: ['DirectoryPath'] },
  find_by_name: { pi: 'find', fields: ['SearchDirectory'] },
  grep_search: { pi: 'grep', fields: ['SearchPath'] }
}

/** Every argument name agy (or a tool of its) uses for a file it reads: checked on any built-in call. */
const READ_PATH_KEYS: Readonly<Record<string, PiPathTool>> = {
  Path: 'read',
  AbsolutePath: 'read',
  NotebookPath: 'read',
  FilePath: 'read',
  file_path: 'read',
  path: 'read',
  DirectoryPath: 'ls',
  SearchDirectory: 'find',
  SearchPath: 'grep'
}
/** Argument names for a file a tool writes (on a write tool, every path argument is a write). */
const WRITE_PATH_KEYS: readonly string[] = [
  'TargetFile',
  'target_file',
  'File',
  'output_path',
  'OutputPath',
  'ScriptPath',
  'script_path'
]
/** Lists of paths (agy's search tools take `paths`). */
const PATH_LIST_KEYS: readonly string[] = ['paths']

/** agy's bookkeeping: no effect outside agy, nothing a rule names. */
const INERT_TOOLS: ReadonlySet<string> = new Set([
  'update_steps',
  'ask_question',
  'finish',
  'wait',
  'wait_5_seconds',
  'command_status',
  'list_permissions',
  'list_plugin_accounts'
])

/** Tools that are themselves a question to the user: never `auto_approve`d (it is not a grant). */
const DEFER_TOOLS: ReadonlySet<string> = new Set(['ask_permission', 'ask_custom_permission'])

/**
 * Tools whose work can run later, or in agents of its own, outside what the gate has seen: refused
 * until probed. `swarm` (declared over ACP, not in the headless list) launches a multi-agent swarm
 * whose members may work in their own workspace or branch.
 */
const UNPROBED_TOOLS: ReadonlySet<string> = new Set([
  'schedule',
  'run_workflow',
  'run_workflow_agents',
  'swarm'
])

/** Web tools that fetch or open a URL: the only ones a `WebFetch` allow rule may cover. */
const WEB_FETCH_TOOLS: ReadonlySet<string> = new Set(['read_url_content', 'open_browser_url'])
const WEB_TOOLS: ReadonlySet<string> = new Set([
  ...WEB_FETCH_TOOLS,
  'search_web',
  'browser_subagent',
  'capture_browser_console_logs',
  'capture_browser_screenshot',
  'click_browser_pixel',
  'execute_browser_javascript',
  'list_browser_pages',
  'read_browser_page'
])
const URL_KEYS: readonly string[] = ['Url', 'url', 'URL']
const URL_LIST_KEYS: readonly string[] = ['urls', 'Urls']

/** Names agy offers that the adapter maps to `agy:<name>` on purpose (the unknown kind). */
const UNKNOWN_KIND_TOOLS: ReadonlySet<string> = new Set([
  'define_subagent',
  'manage_subagents',
  'manage_swarm',
  'manage_inbox',
  'delete_knowledge',
  'generate_image',
  'search_marketplace',
  'notebook_execution',
  'skill_search'
])

/**
 * H4, agy 1.5.25 (captures 208–213): root and child edits now raise a card even in auto and
 * accept-edits. In default a child edit raises a request natively too: honouring the hook there
 * is inferred. Child edits and MCP in plan remain unprobed, so refuse those asks.
 */
const ROOT_FORCE_ASK: ReadonlySet<string> = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'run_command'
])
const CHILD_FORCE_ASK: ReadonlySet<string> = new Set(['run_command', 'read_file'])

const MCP_PREFIX = 'mcp_'

function isWebTool(name: string): boolean {
  return WEB_TOOLS.has(name) || name.startsWith('browser_')
}

/** Does the adapter have a row for `name`? (S12: agy's headless tool list must be a subset.) */
export function isKnownAgyTool(name: string): boolean {
  return (
    Object.hasOwn(PATH_TOOLS, name) ||
    INERT_TOOLS.has(name) ||
    DEFER_TOOLS.has(name) ||
    UNPROBED_TOOLS.has(name) ||
    UNKNOWN_KIND_TOOLS.has(name) ||
    isWebTool(name) ||
    name.startsWith(MCP_PREFIX) ||
    [
      'run_command',
      'send_command_input',
      'manage_task',
      'invoke_subagent',
      'send_message',
      'call_mcp_tool',
      'read_resource',
      'list_resources'
    ].includes(name)
  )
}

/** The smaller row (plan or unknown) honours fewer child asks during a mode switch. */
export function agyAskRank(mode: string | null | undefined): number {
  return mode === 'default' || mode === 'auto' || mode === 'accept-edits' ? 1 : 0
}

/**
 * Does agy, in its session mode `agyMode`, honour `force_ask` on this tool (probed, H4)? A child's
 * call is `conversationId !== rootConversationId`. A mode the table does not know gets plan's row.
 */
export function agyForceAskHonoured(
  name: string,
  child: boolean,
  agyMode: string | null | undefined
): boolean {
  if (child && agyAskRank(agyMode) === 0) return CHILD_FORCE_ASK.has(name)
  return ROOT_FORCE_ASK.has(name) || name.startsWith(MCP_PREFIX)
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function flavorOf(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

/** Is `target` `root` or under it (platform-flavoured, as the containment rung compares)? */
function inside(target: string, root: string, platform: NodeJS.Platform): boolean {
  const flavor = flavorOf(platform)
  const rel = flavor.relative(root, target)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${flavor.sep}`) && !flavor.isAbsolute(rel)
}

/**
 * {@link inside}, case-folded on darwin (its volumes are case-insensitive by default: a missing
 * `.AGENTS/HOOKS.JSON` would land on `.agents/hooks.json`; win32's `relative` already folds). For
 * the deny and ask rungs only: folding widens a match, never an allowance.
 */
function insideFolded(target: string, root: string, platform: NodeJS.Platform): boolean {
  return platform === 'darwin'
    ? inside(target.toLowerCase(), root.toLowerCase(), platform)
    : inside(target, root, platform)
}

/**
 * The exact spelling of `raw`, or undefined when its ladder placement may not be what agy opens:
 * absolute and in the form pi's resolution leaves unchanged (no `.`/`..`/`//`, no unicode space pi
 * would fold). On win32 that is a drive-letter path that is none of the forms that can name another
 * object than they show (UNC, `\\?\`, a trailing dot or space, an alternate stream, a DOS device
 * name). A `/` there is a separator to Win32 and to agy alike, so the test runs on the backslash
 * spelling, which is returned: `D:/a/b` is `D:\a\b`, while `D:/a//b` or `D:/a/../b` stays inexact.
 */
function exactPath(
  raw: string,
  cwd: string,
  platform: NodeJS.Platform,
  home: string
): string | undefined {
  const win = platform === 'win32'
  const p = win ? raw.replaceAll('/', '\\') : raw
  if (win ? !/^[A-Za-z]:\\/.test(p) || suspiciousWindowsPath(p) : !p.startsWith('/')) {
    return undefined
  }
  const rootLength = win ? path.win32.parse(p).root.length : 1
  const spelled = p.length > rootLength ? p.replace(win ? /\\+$/ : /\/+$/, '') : p
  try {
    return piResolvePath(p, cwd, platform, home) === spelled ? p : undefined
  } catch {
    return undefined
  }
}

/** `p` as spelled and as its real path (the deepest existing ancestor's, with the missing tail). */
function realVariants(p: string, fs: PathScopeFs, platform: NodeJS.Platform): string[] {
  const flavor = flavorOf(platform)
  const tail: string[] = []
  let current = p
  for (;;) {
    try {
      const real = flavor.join(fs.realpath(current), ...tail)
      return real === p ? [p] : [p, real]
    } catch {
      const parent = flavor.dirname(current)
      if (parent === current) return [p]
      tail.unshift(flavor.basename(current))
      current = parent
    }
  }
}

/** agy's MCP name sanitizer as probed: `.` and space become `_`, `-` is kept. */
function agyMcpSpelling(name: string): string {
  return name.replace(/[. ]/g, '_')
}
/** The same, for the rule side (deny/ask may over-match): every character agy might not keep becomes `_`. */
function broadMcpSpelling(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_')
}
/** A server name whose agy spelling is known (only probed characters). */
const KNOWN_MCP_SPELLING = /^[A-Za-z0-9_. -]+$/

/**
 * The user's MCP rule in `rules` that names this agy MCP tool, matched from the rule side: the
 * rule's server and tool spelled as agy spells them. For the deny and ask tiers only: a server
 * rule `mcp__a` also matches server `a_b`'s tools (over-matching costs a prompt or a refusal).
 */
function agyMcpRuleHit(
  agyName: string,
  hostedBare: string | null,
  input: Record<string, unknown>,
  tier: 'deny' | 'ask',
  rules: readonly string[]
): string | undefined {
  return rules.find((rule) => {
    const parsed = parseClaudeRule(rule)
    if (!parsed) return false
    // An unterminated specifier is left in the name by parseClaudeRule. As in the shared
    // ladder, keep the restriction on the identifiable tool even when no scope can be read.
    const ruleTool = parsed.tool.split('(', 1)[0].trim()
    const bare = ruleTool.endsWith('__*') ? ruleTool.slice(0, -3) : ruleTool
    // `mcp__*`: the ladder reads it as every MCP tool (its `mcp` prefixes each `mcp__` name).
    if (bare === 'mcp' || ruleTool === hostedBare)
      return mcpInputMatches(parsed.specifier, input, tier)
    const name = parseMcpRuleTool(bare)
    if (!name) return false
    const { server, tool } = name
    const prefix = `${MCP_PREFIX}${broadMcpSpelling(server)}_`
    const direct =
      tool === undefined
        ? agyName.startsWith(prefix)
        : agyName === prefix + tool || agyName === prefix + broadMcpSpelling(tool)
    // Hosted calls can also be restricted by their Claude server/tool spelling, including
    // session tools which take their own policy path instead of the shared ladder.
    const hosted =
      hostedBare !== null &&
      hostedToolName(`mcp__${server}__${tool ?? hostedBare}`, 'mcp') === hostedBare
    return (direct || hosted) && mcpInputMatches(parsed.specifier, input, tier)
  })
}

/**
 * The known server and tool behind an agy MCP name, or undefined when it is not certain: exactly
 * one known server's `mcp_<agy spelling>_` must prefix the name (`a` and `a_b` both prefix
 * `mcp_a_b_x`: refused; `claude-ui` does not prefix `mcp_claude-ui-collab_…`), and that server's
 * spelling must be known. Only a resolved name takes the user's MCP allow rules. A server agy runs
 * that ClaudeUI does not know can still shadow a known one (accepted, round 3).
 */
export function resolveAgyMcpName(
  agyName: string,
  servers: readonly AgyKnownServer[]
): { server: string; tool: string; origin: AgyKnownServer['origin'] } | undefined {
  // Stored names are historical: re-passing the exact same name supersedes its history, not a
  // differently spelled alias or a live agy global (globals take precedence over passed servers).
  const candidates = servers.filter(
    (s) => s.name && agyName.startsWith(`${MCP_PREFIX}${broadMcpSpelling(s.name)}_`)
  )
  const current = new Set(
    candidates.filter((s) => s.origin === 'hosted' || s.origin === 'claudeui').map((s) => s.name)
  )
  const unique = new Map(
    candidates
      .filter((s) => s.origin !== 'stored' || !current.has(s.name))
      .map((s) => [`${s.origin}:${s.name}`, s])
  )
  if (unique.size !== 1) return undefined
  const [candidate] = unique.values()
  if (candidate.origin === 'stored' || !KNOWN_MCP_SPELLING.test(candidate.name)) return undefined
  const server = candidate.name
  const tool = agyName.slice(`${MCP_PREFIX}${agyMcpSpelling(server)}_`.length)
  // The ladder's canonical separator is `__`. Do not synthesize a key which an allow for
  // a different server/tool could prefix (server `a_` or `a__b`, tool `_b`).
  if (
    server.endsWith('_') ||
    server.includes('__') ||
    tool === '' ||
    tool.startsWith('_') ||
    tool.includes('__')
  )
    return undefined
  return { server, tool, origin: candidate.origin }
}

/** The hostname of an http(s) URL (`''` for `about:blank`), or undefined when it is neither. */
function urlHost(url: string): string | undefined {
  if (url === 'about:blank') return ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return undefined
  }
}

/** A `domain:` specifier's hostname, normalised as a URL's is (punycode, case). */
function ruleDomain(domain: string): string {
  const d = domain.trim().toLowerCase().replace(/\.$/, '')
  try {
    return new URL(`http://${d}`).hostname
  } catch {
    return d
  }
}

function domainMatches(host: string, domain: string): boolean {
  const d = ruleDomain(domain)
  return d !== '' && host !== '' && (host === d || host.endsWith(`.${d}`))
}

function namesBareTool(rule: string, bare: string): boolean {
  const parsed = parseClaudeRule(rule)
  return parsed?.tool === bare && parsed.specifier === undefined
}

function exactField(message: string): AgyVerdict {
  return { decision: 'ask', source: 'agy-exact-field', humanOnly: true, message }
}

/** The ladder mode a ClaudeUI mode runs under on agy; anything unknown is `default` (never an allow-everything base). */
export function agyGateMode(ctx: Pick<AgyGateContext, 'mode' | 'agyAuto' | 'nonUserInput'>): {
  auto: boolean
  mode: AgyEvaluation['mode']
} {
  if ((ctx.mode === 'auto' || ctx.mode === 'full') && ctx.agyAuto)
    return ctx.nonUserInput ? { auto: false, mode: 'default' } : { auto: true, mode: 'auto' }
  if (ctx.mode === 'acceptEdits' || ctx.mode === 'plan') return { auto: false, mode: ctx.mode }
  return { auto: false, mode: 'default' }
}

/** The path scope the gate places files in: the session's cwd and additional directories. */
export function agyPathScope(ctx: AgyGateContext): PiPathScope {
  return buildPiPathScope({
    cwd: ctx.cwd,
    rules: ctx.rules,
    platform: ctx.platform ?? process.platform,
    homeDir: ctx.homeDir ?? homedir(),
    ...(ctx.fs ? { fs: ctx.fs } : {})
  })
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/**
 * Every verdict one agy call gets: its ladder calls and agy's pre-rung, unfolded. The caller folds
 * them (most severe wins) and maps the result to a hook decision per mode.
 */
export function evaluateAgyCall(call: AgyToolCall, ctx: AgyGateContext): AgyEvaluation {
  return new Evaluator(call, ctx).run()
}

class Evaluator {
  private readonly platform: NodeJS.Platform
  private readonly home: string
  private readonly fs: PathScopeFs
  private readonly scope: PiPathScope
  private readonly auto: boolean
  private readonly mode: AgyEvaluation['mode']
  private readonly ladderCtx: PermissionEngineContext
  private readonly verdicts: AgyVerdict[] = []
  private readonly calls: AgyLadderCall[] = []
  private readonly facts: AgyFactsCheck[] = []
  private hostedBare?: string
  private readonly artifactRoots: string[]
  private readonly geminiRoots: string[]
  private readonly gateRoots: string[]

  constructor(
    private readonly call: AgyToolCall,
    private readonly ctx: AgyGateContext
  ) {
    this.platform = ctx.platform ?? process.platform
    this.home = ctx.homeDir ?? homedir()
    this.fs = ctx.fs ?? hostPathFs
    this.scope = agyPathScope(ctx)
    const { auto, mode } = agyGateMode(ctx)
    this.auto = auto
    this.mode = mode
    this.ladderCtx = {
      mode,
      // Auto: the judged row (acceptEdits base, allow tier stripped). Its verdicts are read by
      // source only: a rule or a human-only ask is ClaudeUI's, everything else agy's monitors'.
      ...(auto ? { judge: true } : {}),
      rules: ctx.rules,
      sessionAllows: ctx.sessionAllows,
      sessionAllowsByPath: true,
      scope: this.scope,
      cwd: ctx.cwd,
      platform: this.platform,
      ...(ctx.realpath ? { realpath: ctx.realpath } : {}),
      // agy runs run_command in PowerShell on Windows, which pi's bash plan-safe list does not
      // understand (`echo (rm x)`, a bare CR, `ls \\host\share`): plan mode asks the read-only checker alone.
      ...(this.platform === 'win32' ? { planBashList: false as const } : {})
    }
    const flavor = flavorOf(this.platform)
    const absolute = (p: string): boolean => typeof p === 'string' && flavor.isAbsolute(p)
    const gemini = [ctx.geminiDir.spelled, ctx.geminiDir.canonical].filter(absolute)
    this.geminiRoots = [...new Set(gemini.map((g) => flavor.resolve(g)))]
    this.artifactRoots = this.findArtifactRoots()
    this.gateRoots = [
      ...new Set(
        ctx.gateFiles
          .filter(absolute)
          .flatMap((g) => realVariants(flavor.resolve(g), this.fs, this.platform))
      )
    ]
  }

  run(): AgyEvaluation {
    this.dispatch()
    return {
      auto: this.auto,
      ...(this.hostedBare ? { hostedBare: this.hostedBare } : {}),
      mode: this.mode,
      verdicts: this.verdicts,
      calls: this.calls,
      facts: this.facts,
      scope: this.scope
    }
  }

  // -- the table ------------------------------------------------------------

  private dispatch(): void {
    const { name, args } = this.call
    if (UNPROBED_TOOLS.has(name)) {
      this.verdicts.push({
        decision: 'deny',
        source: 'agy-unprobed',
        message: `${name} is refused in ClaudeUI's Antigravity sessions: the work it starts can run later, outside ClaudeUI's permission checks.`
      })
      return
    }
    if (name.startsWith(MCP_PREFIX)) {
      // An MCP tool's arguments are its server's contract, not agy's: no file-argument scan.
      this.mcpTool(name)
      return
    }
    const consumed = new Set<string>()
    const pathTool = Object.hasOwn(PATH_TOOLS, name) ? PATH_TOOLS[name] : undefined
    if (pathTool) {
      const present = pathTool.fields.filter((f) => args[f] !== undefined)
      if (present.length === 0) {
        this.path(pathTool.pi, undefined, pathTool.fields[0])
      }
      for (const field of present) {
        this.path(pathTool.pi, args[field], field)
        consumed.add(field)
      }
    } else if (INERT_TOOLS.has(name)) {
      this.verdicts.push({ decision: 'allow', source: 'agy-inert' })
    } else if (DEFER_TOOLS.has(name)) {
      this.verdicts.push({ decision: 'allow', source: 'agy-defer', defer: true })
    } else if (name === 'run_command') {
      this.runCommand()
      consumed.add('Cwd')
    } else if (name === 'send_command_input') {
      this.commandInput()
    } else if (name === 'manage_task') {
      this.manageTask()
    } else if (name === 'invoke_subagent') {
      this.invokeSubagent()
    } else if (name === 'send_message') {
      // agy delivers a message to any conversation it holds, another session's included
      // (capture 93): only the root or a conversation the gate has seen under it may be messaged,
      // in every mode. Inside the tree a message is delegation: PiSession's spawn rung (ADR-089 Q6).
      const to = args.Recipient
      const inTree =
        typeof to === 'string' &&
        (to === this.call.rootConversationId || this.ctx.knownConversations?.has(to) === true)
      if (inTree) {
        this.verdicts.push(this.ladder(`agy:${name}`, args, { spawn: true }))
      } else {
        this.verdicts.push({
          decision: 'deny',
          source: 'agy-recipient',
          message: `Antigravity sessions in ClaudeUI can only message conversations in this session; ${typeof to === 'string' && to !== '' ? `"${to}" is not one of them` : 'this message names no recipient'}.`
        })
      }
    } else if (name === 'call_mcp_tool' || name === 'read_resource' || name === 'list_resources') {
      this.mcpByServer()
    } else if (isWebTool(name)) {
      this.webTool()
      for (const key of [...URL_KEYS, ...URL_LIST_KEYS]) consumed.add(key)
    } else {
      this.verdicts.push(this.ladder(`agy:${name}`, args))
    }
    this.scanPathArguments(pathTool, consumed)
  }

  /** Every other file argument the call carries (S4): a write tool's are writes. */
  private scanPathArguments(
    pathTool: { pi: PiPathTool } | undefined,
    consumed: ReadonlySet<string>
  ): void {
    const { args } = this.call
    const writeTool = pathTool?.pi === 'write' || pathTool?.pi === 'edit'
    for (const [key, value] of Object.entries(args)) {
      if (consumed.has(key) || value === undefined) continue
      if (PATH_LIST_KEYS.includes(key)) {
        const list = Array.isArray(value) ? value : [value]
        if (list.length === 0) this.path('grep', undefined, key)
        for (const item of list) this.path(writeTool ? pathTool.pi : 'grep', item, key)
        continue
      }
      const kind: PiPathTool | undefined = WRITE_PATH_KEYS.includes(key)
        ? 'write'
        : Object.hasOwn(READ_PATH_KEYS, key)
          ? READ_PATH_KEYS[key]
          : undefined
      if (kind === undefined) continue
      this.path(writeTool ? pathTool.pi : kind, value, key)
    }
  }

  // -- the ladder -----------------------------------------------------------

  /** One pi-shaped call through the unchanged ladder. */
  private ladder(
    tool: string,
    input: Record<string, unknown>,
    opts: { spawn?: boolean; cwd?: string; passedMcp?: boolean; hosted?: boolean } = {}
  ): AgyVerdict {
    const call = { tool, input }
    this.calls.push(call)
    let context = this.ladderCtx
    if (opts.hosted) {
      // pi registers bare tools, but its rule vocabulary has no bare dispatch_agent rule. Translate
      // this tool's exact allow into its MCP spelling; keep the call bare for kind and session keys.
      // As in Claude Code, server-wide and all-MCP allows include dispatch_agent.
      const canonical = `mcp__${AGY_HOSTED_SERVER}__${tool}`
      context = {
        ...context,
        rules: {
          ...context.rules,
          allow: context.rules.allow.map((r) => (namesBareTool(r, tool) ? canonical : r))
        },
        mcpRuleKey: (r) =>
          r === canonical || r === `mcp__${AGY_HOSTED_SERVER}` || r === 'mcp' ? tool : r
      }
    }
    if (opts.cwd) context = { ...context, cwd: opts.cwd }
    let ladder = decideWithSource(tool, input, context)
    let approveInAuto = false
    if (this.auto && opts.passedMcp && ladder.decision !== 'deny' && ladder.source !== 'ask-rule') {
      const consent = decideWithSource(tool, input, { ...context, judge: false })
      if (
        consent.decision === 'allow' &&
        (consent.source === 'allow-rule' ||
          consent.source === 'session-allow' ||
          consent.source === 'hosted-auto-allow')
      ) {
        ladder = consent
        approveInAuto = true
      }
    }
    // PiSession's spawn rung (ADR-089 Q1): no card for launching or messaging an agent in a
    // non-auto mode (plan included: every action the agent takes is gated by this same live
    // mode), unless the user's Agent/Task rule says otherwise.
    if (opts.spawn && !this.auto && ladder.source !== 'deny-rule' && ladder.source !== 'ask-rule') {
      return { decision: 'allow', source: 'agy-spawn', call, ladder }
    }
    // An agent-control edit says so: a refusal must not read as "every write is refused".
    const message =
      ladder.message ??
      (ladder.decision === 'ask' && ladder.pathSensitive === true && typeof input.path === 'string'
        ? `${input.path} is an agent-control path (it steers agents, git or the editor), so ClaudeUI asks a person before it is changed.`
        : undefined)
    return {
      decision: ladder.decision,
      source: ladder.source,
      ...(approveInAuto ? { approveInAuto: true } : {}),
      ...(ladder.rule === undefined ? {} : { rule: ladder.rule }),
      ...(message === undefined ? {} : { message }),
      ...(ladder.source === 'ask-rule' ||
      ladder.source === 'path-scope' ||
      ladder.pathSensitive === true
        ? { humanOnly: true }
        : {}),
      call,
      ladder
    }
  }

  // -- files ----------------------------------------------------------------

  /**
   * One file argument: the ladder on the raw spelling (so a deny rule on what it resolves to
   * holds), then agy's pre-rung on where it lands. Only an exact spelling can take the artifact
   * folder's allowance; anything else is asked about.
   */
  private path(tool: PiPathTool, raw: unknown, key: string): void {
    const { name } = this.call
    if (typeof raw !== 'string' || raw === '') {
      // First, so the card says what is missing; bare rules and the mode base still answer (a
      // search defaults to the cwd: the floor asks).
      this.verdicts.push(
        exactField(`${name} carries no usable ${key}, so ClaudeUI cannot tell what it touches.`)
      )
      this.verdicts.push(this.ladder(tool, {}))
      return
    }
    const input = { path: raw }
    const facts = pathFacts(tool, input, this.scope)
    const exact = exactPath(raw, this.ctx.cwd, this.platform, this.home) !== undefined
    if (facts) this.facts.push({ tool, input, facts })
    const spellings = facts
      ? [facts.execPath, ...(facts.landing === undefined ? [] : [facts.landing])]
      : []
    const allowance = exact && facts !== undefined && this.inArtifactFolder(facts)
    if (allowance) {
      this.verdicts.push(this.artifactVerdict(tool, input))
    } else {
      this.verdicts.push(this.ladder(tool, input))
    }
    if (spellings.some((s) => this.gateRoots.some((r) => insideFolded(s, r, this.platform)))) {
      this.verdicts.push({
        decision: 'deny',
        source: 'agy-gate-file',
        message: `${raw} is part of ClaudeUI's permission gate for Antigravity and cannot be used from a session.`
      })
    } else if (
      !allowance &&
      spellings.some((s) => this.geminiRoots.some((r) => insideFolded(s, r, this.platform)))
    ) {
      this.verdicts.push({
        decision: 'ask',
        source: 'agy-gemini-dir',
        humanOnly: true,
        message: `${raw} is in Antigravity's own folder (${this.ctx.geminiDir.spelled}), which holds its settings, hooks and sign-in, so it needs your approval.`
      })
    }
    if (!exact) {
      this.verdicts.push(
        exactField(
          `${raw} is not an absolute, normalised path, so ClaudeUI cannot be sure where it lands; it needs your approval.`
        )
      )
    }
  }

  /** `brain/<this call's conversation>/` under the gemini dir, as spelled and canonical. */
  private findArtifactRoots(): string[] {
    const id = this.call.conversationId
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) return []
    const flavor = flavorOf(this.platform)
    const roots = this.geminiRoots.map((g) => flavor.join(g, 'antigravity-cli', 'brain', id))
    const reported = this.call.artifactDirectoryPath
    if (reported !== undefined) {
      // The hook reports the folder; it must be the one the host computes, or nothing is allowed.
      if (typeof reported !== 'string' || !flavor.isAbsolute(reported)) return []
      const normal = flavor.resolve(reported)
      if (!roots.includes(normal)) return []
    }
    return roots
  }

  /**
   * Every spelling (the path and its real landing) inside the artifact folder and outside its
   * `.system_generated/` (agy's own logs and transcript), the leaf no link, and no agent-control
   * name (as the scratchpad: sensitive names inside it are not waved through).
   */
  private inArtifactFolder(facts: PiPathFacts): boolean {
    if (this.artifactRoots.length === 0) return false
    if (facts.state === 'unresolved' || facts.landing === undefined) return false
    if (facts.write && (facts.sensitive || facts.leafIsSymlink)) return false
    const flavor = flavorOf(this.platform)
    return [facts.execPath, facts.landing].every((spelling) =>
      this.artifactRoots.some((root) => {
        if (!inside(spelling, root, this.platform)) return false
        const first = flavor.relative(root, spelling).split(flavor.sep)[0] ?? ''
        // Case-folded: a case-insensitive volume opens `.SYSTEM_GENERATED` as the same folder.
        return first.toLowerCase() !== '.system_generated'
      })
    )
  }

  /**
   * The artifact folder's verdict: the deny rules, the symbolic-link and read-block fences and the
   * ask rules still answer (the ladder in `default` with no allow tier, no session allows); past
   * them the call is allowed in every mode, ahead of the plan rung.
   */
  private artifactVerdict(tool: PiPathTool, input: Record<string, unknown>): AgyVerdict {
    const call = { tool, input }
    this.calls.push(call)
    const { judge: _judge, ...rest } = this.ladderCtx
    const ladder = decideWithSource(tool, input, {
      ...rest,
      mode: 'default',
      rules: { ...this.ctx.rules, allow: [] },
      sessionAllows: new Set()
    })
    if (
      ladder.source === 'deny-rule' ||
      ladder.source === 'ask-rule' ||
      ladder.source === 'path-scope'
    ) {
      return {
        decision: ladder.decision,
        source: ladder.source,
        ...(ladder.rule === undefined ? {} : { rule: ladder.rule }),
        ...(ladder.message === undefined ? {} : { message: ladder.message }),
        ...(ladder.decision === 'ask' ? { humanOnly: true } : {}),
        call,
        ladder
      }
    }
    return { decision: 'allow', source: 'agy-artifact', call }
  }

  // -- commands -------------------------------------------------------------

  /** The Bash tiers on `CommandLine`, always; a `Cwd` outside the workspace asks (non-auto modes). */
  private runCommand(): void {
    const { args } = this.call
    const command = args.CommandLine
    const cwdArg = args.Cwd
    let ladderCwd: string | undefined
    let cwdFloor: AgyVerdict | undefined
    if (cwdArg !== undefined) {
      const spelled =
        typeof cwdArg === 'string'
          ? exactPath(cwdArg, this.ctx.cwd, this.platform, this.home)
          : undefined
      const facts = spelled ? pathFacts('ls', { path: spelled }, this.scope) : undefined
      if (spelled && facts) this.facts.push({ tool: 'ls', input: { path: spelled }, facts })
      if (spelled && facts?.inScope && facts.state !== 'unresolved') {
        // The plan-mode read-only oracle reads paths relative to where the command runs.
        ladderCwd = spelled
      } else if (!this.auto) {
        cwdFloor = {
          decision: 'ask',
          source: 'agy-cwd',
          message: `The command runs in ${typeof cwdArg === 'string' ? cwdArg : 'a directory ClaudeUI cannot read'}, outside the workspace.`
        }
      }
    }
    this.verdicts.push(
      this.ladder(
        'bash',
        { command: typeof command === 'string' ? command : '' },
        {
          ...(ladderCwd ? { cwd: ladderCwd } : {})
        }
      )
    )
    if (typeof command !== 'string') {
      this.verdicts.push(exactField('run_command carries no CommandLine to check.'))
    }
    if (cwdFloor) this.verdicts.push(cwdFloor)
  }

  /** Input sent to a running command is a command too: the Bash tiers, and the tool itself is unknown. */
  private commandInput(): void {
    const { name, args } = this.call
    const text = args.Input
    this.verdicts.push(this.ladder('bash', { command: typeof text === 'string' ? text : '' }))
    this.verdicts.push(this.ladder(`agy:${name}`, args))
    if (typeof text !== 'string') {
      this.verdicts.push(exactField(`${name} carries no Input text to check.`))
    }
  }

  /** `manage_task`: listing, status and stopping change nothing; `send_input` is command input. */
  private manageTask(): void {
    const action = this.call.args.Action
    if (action === 'list' || action === 'status' || action === 'kill') {
      this.verdicts.push({ decision: 'allow', source: 'agy-inert' })
    } else if (action === 'send_input') {
      this.commandInput()
    } else {
      this.verdicts.push(this.ladder(`agy:${this.call.name}`, this.call.args))
    }
  }

  /** `invoke_subagent` is the ladder's `agent` (`Agent(TypeName)` rules) with the spawn rung. */
  private invokeSubagent(): void {
    const { args } = this.call
    const entries: unknown[] = Array.isArray(args.Subagents) ? args.Subagents : [args]
    if (entries.length === 0) {
      this.verdicts.push(this.ladder('agent', {}, { spawn: true }))
      this.verdicts.push(exactField('invoke_subagent names no subagent.'))
    }
    for (const entry of entries) {
      const type = isRecord(entry) ? entry.TypeName : undefined
      if (typeof type === 'string' && type.trim() !== '') {
        this.verdicts.push(this.ladder('agent', { subagent_type: type }, { spawn: true }))
      } else {
        this.verdicts.push(this.ladder('agent', {}, { spawn: true }))
        this.verdicts.push(exactField('invoke_subagent names no subagent type to check.'))
      }
    }
  }

  // -- MCP ------------------------------------------------------------------

  /** `mcp_<server>_<tool>`: deny/ask rules from the rule side; the resolved name for everything else. */
  private mcpTool(agyName: string): void {
    const resolved = this.ctx.mcpGlobalsUnknown
      ? undefined
      : resolveAgyMcpName(agyName, this.ctx.mcpServers)
    if (
      resolved?.origin === 'hosted' &&
      resolved.server === AGY_HOSTED_SERVER &&
      this.ctx.hostedReady
    ) {
      const target = this.ctx.target
      const bare = agyHostedBareName(agyName)
      const profile = target ? AGY_HOSTED_TOOL_NAMES.target : AGY_HOSTED_TOOL_NAMES.session
      if (
        !bare ||
        !profile.includes(bare) ||
        this.call.conversationId !== this.call.rootConversationId ||
        (target &&
          ((bare === 'hand_back' && !target.handBack) ||
            (bare === 'session_message' && !target.canMessage)))
      ) {
        this.verdicts.push({
          decision: 'deny',
          source: 'agy-hosted-profile',
          message: `${agyName} is not offered here.`
        })
        return
      }
      this.hostedBare = bare
      if (target && bare === 'hand_back') {
        this.verdicts.push({ decision: 'allow', source: 'target-hand-back', approveInAuto: true })
        return
      }
      const restriction = this.mcpRuleTiers(agyName, this.call.args)
      if (restriction === 'deny') return
      if (target && bare === 'session_message') {
        if (!restriction)
          this.verdicts.push({ decision: 'allow', source: 'target-message', approveInAuto: true })
        return
      }
      if (isSessionToolName(bare)) {
        const gate = this.ctx.sessionToolsGate?.(bare, this.call.args) ?? {
          behavior: 'deny',
          message: 'Session tool policy is unavailable.'
        }
        // A user allow rule (Claude's spelling) replaces the gate's ask: the verdicts fold
        // most-severe-wins, so it cannot sit beside it. The gate's deny and any ask rule
        // (pushed above) still outrank it.
        const userAllow =
          gate.behavior === 'ask' && !restriction
            ? sessionToolUserRule(bare, this.call.args, this.ctx.rules, this.ctx.cwd)
            : undefined
        this.verdicts.push(
          userAllow?.tier === 'allow'
            ? { decision: 'allow', source: 'allow-rule', rule: userAllow.rule, approveInAuto: true }
            : {
                decision: gate.behavior,
                source: 'agy-session-tool',
                ...(gate.behavior === 'deny' ? { message: gate.message } : {}),
                humanOnly: gate.behavior === 'ask',
                approveInAuto: gate.behavior === 'allow'
              }
        )
      } else
        this.verdicts.push(this.ladder(bare, this.call.args, { hosted: true, passedMcp: true }))
      return
    }
    this.mcpRuleTiers(agyName, this.call.args)
    this.verdicts.push(
      resolved && resolved.origin !== 'hosted'
        ? this.ladder(`mcp__${resolved.server}__${resolved.tool}`, this.call.args, {
            passedMcp: resolved.origin === 'claudeui'
          })
        : this.ladder(`agy:${agyName}`, this.call.args)
    )
  }

  /** `call_mcp_tool`, `read_resource`, `list_resources`: the MCP rules by the server they name. */
  private mcpByServer(): void {
    const { name, args } = this.call
    const server = args.ServerName
    const tool = name === 'call_mcp_tool' ? args.ToolName : name
    const usable = (s: unknown): s is string =>
      typeof s === 'string' && s !== '' && !s.includes('__')
    if (!usable(server) || !usable(tool)) {
      this.verdicts.push(this.ladder(`agy:${name}`, args))
      this.verdicts.push(
        exactField(`${name} does not name its MCP server and tool, so ClaudeUI cannot check them.`)
      )
      return
    }
    // Only Arguments reaches the MCP tool. Never use fields on the envelope to disprove a
    // restriction when Arguments is absent or malformed.
    const input = name === 'call_mcp_tool' && isRecord(args.Arguments) ? args.Arguments : {}
    if (this.ctx.mcpGlobalsUnknown) {
      this.verdicts.push(this.ladder(`agy:${name}`, args))
    } else if (name === 'call_mcp_tool') {
      // A call through the generic tool: the user's rules for that server and tool, exactly.
      this.verdicts.push(this.ladder(`mcp__${server}__${tool}`, input))
    } else {
      // Reading a server's resources changes nothing: only a deny or ask rule on the server stops it.
      this.verdicts.push({ decision: 'allow', source: 'agy-inert' })
    }
    this.mcpRuleTiers(`${MCP_PREFIX}${broadMcpSpelling(server)}_${broadMcpSpelling(tool)}`, input)
  }

  private mcpRuleTiers(
    agyName: string,
    input: Record<string, unknown>
  ): 'deny' | 'ask' | undefined {
    // Ambiguity or unreadable config must not weaken restrictions. Never use this inferred
    // spelling for an allow, a session key or a hosted record.
    const bare = agyHostedBareName(agyName)
    const deny = agyMcpRuleHit(agyName, bare, input, 'deny', this.ctx.rules.deny)
    if (deny !== undefined) {
      this.verdicts.push({ decision: 'deny', source: 'deny-rule', rule: deny })
      return 'deny'
    }
    const ask = agyMcpRuleHit(agyName, bare, input, 'ask', this.ctx.rules.ask)
    if (ask !== undefined) {
      this.verdicts.push({ decision: 'ask', source: 'ask-rule', rule: ask, humanOnly: true })
      return 'ask'
    }
    if (this.ctx.mcpGlobalsUnknown)
      this.verdicts.push(
        exactField(
          "Antigravity's global MCP config cannot be read, so ClaudeUI cannot verify this server."
        )
      )
    return undefined
  }

  // -- the web --------------------------------------------------------------

  /**
   * `WebFetch(domain:)` / `WebSearch` rules over agy's web tools, in the ladder's tier order (deny,
   * ask, allow); past them the ladder's base for the unknown kind. A bare `WebFetch` deny or ask
   * holds for every web tool; a domain rule for a call that names a URL on it (navigation: a click
   * on a page names none). An allow rule covers only a fetch or an open, and only when every URL
   * it names is covered.
   */
  private webTool(): void {
    const { name, args } = this.call
    const urls: string[] = []
    let unreadable: string | undefined
    for (const key of URL_KEYS) {
      const value = args[key]
      if (value === undefined) continue
      if (typeof value === 'string') urls.push(value)
      else unreadable = `${name} carries a ${key} ClaudeUI cannot read.`
    }
    for (const key of URL_LIST_KEYS) {
      const value = args[key]
      if (value === undefined) continue
      const list = Array.isArray(value) ? value : [value]
      for (const item of list) {
        if (typeof item === 'string') urls.push(item)
        else unreadable = `${name} carries a ${key} entry ClaudeUI cannot read.`
      }
    }
    if (WEB_FETCH_TOOLS.has(name) && urls.length === 0) {
      unreadable = `${name} carries no URL, so ClaudeUI cannot check it.`
    }
    const hosts = urls.map(urlHost)
    const bad = urls.find((_, i) => hosts[i] === undefined)
    if (bad !== undefined) {
      unreadable = `${bad} is not an http(s) address, so ClaudeUI cannot check it; it needs your approval.`
    }
    const placed = hosts.filter((h): h is string => h !== undefined)
    const search = name === 'search_web'

    const hit = (rules: readonly string[], tier: 'deny' | 'ask' | 'allow'): string | undefined =>
      rules.find((rule) => {
        const parsed = parseClaudeRule(rule)
        if (!parsed) return false
        if (search) {
          // A search's query names no host: any WebSearch deny/ask holds; only a bare allow covers.
          return parsed.tool === 'WebSearch' && (tier !== 'allow' || parsed.specifier === undefined)
        }
        if (parsed.tool !== 'WebFetch') return false
        if (tier === 'allow') {
          if (!WEB_FETCH_TOOLS.has(name) || urls.length === 0 || bad !== undefined) return false
          if (parsed.specifier === undefined) return true
          const domain = /^domain:(.+)$/.exec(parsed.specifier)
          return domain !== null && placed.every((h) => domainMatches(h, domain[1]))
        }
        if (parsed.specifier === undefined) return true
        const domain = /^domain:(.+)$/.exec(parsed.specifier)
        return domain !== null && placed.some((h) => domainMatches(h, domain[1]))
      })

    const deny = hit(this.ctx.rules.deny, 'deny')
    const ask = deny === undefined ? hit(this.ctx.rules.ask, 'ask') : undefined
    // Auto mode strips the allow tier as the ladder does (agy's monitors decide what rules leave open).
    const allow =
      deny === undefined && ask === undefined && !this.auto
        ? hit(this.ctx.rules.allow, 'allow')
        : undefined
    const base = this.ladder(`agy:${name}`, args)
    if (deny !== undefined) {
      this.verdicts.push({ decision: 'deny', source: 'deny-rule', rule: deny, call: base.call })
    } else if (ask !== undefined) {
      this.verdicts.push({
        decision: 'ask',
        source: 'ask-rule',
        rule: ask,
        humanOnly: true,
        call: base.call
      })
    } else if (allow !== undefined) {
      this.verdicts.push({ decision: 'allow', source: 'allow-rule', rule: allow, call: base.call })
    } else {
      this.verdicts.push(base)
    }
    if (unreadable !== undefined) this.verdicts.push(exactField(unreadable))
  }
}
