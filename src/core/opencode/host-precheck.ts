import type { PendingApproval } from '../../shared/types'
import { sessionToolMcpFields } from '../../shared/session-tools-description'
import { isShellToolName } from '../automode/shell-lexical'
import { powershellLiteralReceiver } from '../automode/powershell-literal-stdin'
import { allowCovers, denyAskHit } from '../permissions/shell-rules'
import { isPlanReadOnlyCommand, type PlanReadOnlyScope } from '../pi/permission-engine'
import { opencodeMcpKey, type OpencodePermissionRule } from './permission-compiler'
import type { OpencodeSessionAllows } from './session-allows'
import { lastMatchingRule, matchesUserAskRule, userDenyRule } from './wildcard'

/**
 * ADR-085 S2 — what the host says about an opencode permission ask before
 * anyone else (judge or human) sees it. Owner ruling 3: the user's deny and
 * ask rules hold in every mode.
 *
 * Why it exists. opencode's server-side check is glob text over `patterns`
 * (one per shell statement), so a deny the glob misses — a reordered
 * `git push origin main --force`, a wrapped `sudo git push --force` — reached
 * the host as an ordinary ask and ran after a judge allow or a human click;
 * and the auto-mode G9 check was the same glob, so `docker --context x run
 * alpine` was not an ask hit either. The robust matcher
 * (`permissions/shell-rules.ts` `denyAskHit`) closes both, for own-session and
 * child (subagent) asks alike, and the host session-allow set is only
 * consulted after it.
 *
 * ADR-085 S3b (owner ruling 7, "plan mode wins") makes this the ONE ladder
 * `OpencodeSession.routePermissionAsk` walks, pi parity with
 * `decideWithSource` (`pi/permission-engine.ts`): plan mode's refusal of a
 * mutating ask is a rung of it, right after the user's deny rules, and the
 * user's Bash allow rules are applied here in plan mode (the session sends no
 * `edit`/`shell` allow to the server then — `permission-v2.ts`
 * `withoutMutatingAllowRulesV2`).
 *
 * ADR-085 S4 (owner ruling 4) — a subagent CHILD's ask needs no rung of its
 * own on opencode 2.x: the child runs under the parent's whole ruleset
 * (`subagent-permissions.ts` `childSessionRuleset`, ADR-097 §3), so the server
 * already answered it with the parent's rules and the ladder treats it like
 * an own-session ask.
 */
export type HostPrecheckVerdict =
  /** §1 deny hit, or a user deny rule by glob (rung 1b) → refuse with the rule. */
  | { kind: 'deny'; rule: string }
  /** Plan mode refuses a mutating ask (edit, subagent `general`, a shell command that is not plan-read-only) — ADR-085 ruling 7. */
  | { kind: 'plan-refuse' }
  /** Managed requirement, §1 ask hit or user ask glob → the human, never the judge. */
  | { kind: 'user-ask'; rule?: string }
  /** Covered by the host session-allow set → `once`. */
  | { kind: 'session-allow' }
  /** Plan mode only: a user allow rule covers a plan-read-only shell command (allows are not sent to the server in plan mode). */
  | { kind: 'allow-rule'; rule: string }
  /** Nothing host-side says anything → today's path (judge in auto mode, else the card). */
  | { kind: 'continue' }

export interface HostPrecheckContext {
  /** The session's permission mode (`'plan'` is the only value the ladder reads). */
  mode: string
  /** The user's merged Claude rules; `allow` is read only in plan mode. */
  rules: { deny: readonly string[]; ask: readonly string[]; allow?: readonly string[] }
  /** The compiled user-origin opencode rules (G9's provenance set, and rung 1b's denies — `userOriginRules()`). */
  userRules: readonly OpencodePermissionRule[]
  sessionAllows: OpencodeSessionAllows
  platform?: NodeJS.Platform
  /** The session cwd — enables plan mode's second read-only oracle (`isPlanReadOnlyCommand`); without it only pi's plan-safe list decides. */
  cwd?: string
  /** The user's additional directories (the second oracle's extra scope roots). */
  additionalDirectories?: readonly string[]
  /** realpath for the second oracle. Tests inject; default the host (`hostRealpath`). */
  realpath?: PlanReadOnlyScope['realpath']
  /** Told about an internal failure (the verdict is then `user-ask`), so the caller can log it at warn. */
  onError?: (err: unknown) => void
}

/**
 * The command a shell ask would run: the wire / tool-part `command` when there
 * is one, else the ask's `patterns` joined by newlines — each pattern is one
 * statement's source text (`tool/shell.ts` scan), so the join over-approximates
 * the command; it is used only when `metadata.command` is missing.
 */
function shellCommandText(approval: PendingApproval): string | undefined {
  const command = (approval.input as Record<string, unknown> | null | undefined)?.command
  if (typeof command === 'string' && command.length > 0) return command
  if (approval.patterns && approval.patterns.length > 0) return approval.patterns.join('\n')
  return undefined
}

/**
 * Plan mode's refusal (ADR-085 ruling 7), shared by the session's ladder and
 * the dispatcher's opencode targets (`cross-engine-dispatcher.ts`
 * `opencodeTargetRefusal`): is this ask one plan mode refuses? Three shapes —
 * any `edit` (opencode's one category for edit/write/apply_patch); a `subagent`
 * ask for the mutating `general` subagent (read-only ones like `explore` stay
 * allowed); a shell ask whose command `isPlanReadOnlyCommand` cannot vouch for,
 * or that carries no command text at all (nothing to vouch for → refuse, fail
 * toward deny). The read-only oracle is the one pi's plan mode uses (its
 * plan-safe list, or with a `scope` also ADR-084's read-only checker), so
 * every engine draws the plan line in the same place.
 *
 * The caller checks the mode; this answers for plan mode only. `command` is
 * the ask's command text (`metadata.command`, else its patterns joined), or
 * `undefined` when there is none. The checker reads the ask's own `input`
 * (including `workdir` or its `cwd` alias), even for the patterns fallback.
 */
export function planModeRefusesAsk(
  approval: { toolName: string; patterns?: readonly string[]; input?: unknown },
  command: string | undefined,
  scope?: PlanReadOnlyScope
): boolean {
  if (approval.toolName === 'edit') return true
  if (approval.toolName === 'subagent') return (approval.patterns ?? []).includes('general')
  if (!isShellToolName(approval.toolName)) return false
  if (command === undefined) return true
  const own = approval.input as Record<string, unknown> | null | undefined
  const { cwd, workdir = cwd, ...rest } = own ?? {}
  const input = { ...rest, command, workdir }
  // The lexical list cannot check a directory override against the roots.
  if (workdir !== undefined && !scope) return true
  return !isPlanReadOnlyCommand(
    { toolName: approval.toolName, input },
    workdir !== undefined && scope ? { ...scope, bashList: false } : scope
  )
}

/** The second read-only oracle's scope, when the context has a cwd (ADR-085 S3b). */
function planScope(ctx: HostPrecheckContext): PlanReadOnlyScope | undefined {
  if (!ctx.cwd) return undefined
  return {
    cwd: ctx.cwd,
    additionalDirectories: ctx.additionalDirectories ?? [],
    // The deny tier only — read-only-ness must not depend on ask/allow rules (`PlanReadOnlyScope`).
    rules: { deny: ctx.rules.deny },
    platform: ctx.platform,
    realpath: ctx.realpath
  }
}

/** A compiled rule as the refusal names it: `permission(pattern)`. */
function compiledRuleText(rule: OpencodePermissionRule): string {
  return `${rule.permission}(${rule.pattern})`
}

/**
 * Session tools and dispatch always ask on the wire. Check the user's rules alone,
 * under both the shared opencode server and Claude's dedicated server. MCP asserts
 * `*`, so even a parameter-scoped restriction is whole-tool here. A grant under
 * one spelling cannot cancel a restriction under the other (or skip the gate).
 */
export function hostedToolRestriction(
  action: string,
  userRules: readonly OpencodePermissionRule[],
  platform?: NodeJS.Platform
): OpencodePermissionRule | undefined {
  if (!action.startsWith('claudeui_')) return
  const alias =
    action === 'claudeui_dispatch_agent'
      ? { server: 'claude-ui-collab', tool: 'dispatch_agent' }
      : sessionToolMcpFields(action)
  if (!alias) return
  const native = lastMatchingRule(action, '*', userRules, platform)
  const claude = lastMatchingRule(
    opencodeMcpKey(alias.server, alias.tool),
    '*',
    userRules,
    platform
  )
  if (native?.action === 'deny') return native
  if (claude?.action === 'deny') return claude
  if (native?.action === 'ask') return native
  return claude?.action === 'ask' ? claude : undefined
}

/**
 * Decide one permission ask host-side, in order:
 *
 *  1. the robust §1 deny match (shell asks with a command) → `deny`;
 *  1b. a user deny rule by glob over the ask's patterns (`userDenyRule`, any
 *     category, own and child asks) → `deny`, named by its compiled
 *     `permission(pattern)`. 2.x gets the user's denies as denies (ADR-097
 *     §3), so this rung is the host's own check for any ask that still
 *     reaches it with a pattern a user deny covers;
 *  2. plan mode only: a mutating ask ({@link planModeRefusesAsk}) →
 *     `plan-refuse`, REGARDLESS of the user's ask rules, session allows and
 *     allow rules (ruling 7; pi's ladder has the same rung after its deny
 *     rung). The deny stays first: a user deny gives the more specific reason;
 *  3. the §1 ask hit, then the user's ask rules by glob (G9, any category —
 *     the union with §1 is deliberate) → `user-ask`;
 *  4. the session-allow set → `session-allow`;
 *  5. plan mode only: a shell command every segment of which a user `Bash`
 *     allow rule covers (`allowCovers` lenient, the non-auto allow tier) →
 *     `allow-rule`. Reached only by a plan-read-only command (rung 2 refused
 *     the rest). ONLY in plan mode: in every other mode the allow rules are
 *     server-side (default/acceptEdits — an allowed call never asks) or
 *     deliberately stripped so the judge sees the call (auto; S5 adds the
 *     auto-mode skip with its own predicate) — this rung must never fire
 *     under auto;
 *  6. else `continue`.
 *
 * Not for `AskUserQuestion` (the caller never passes questions). Never throws:
 * an internal failure answers `user-ask` — fail toward the human, never toward
 * `allow-rule` — and is handed to `ctx.onError` for the caller's warn line.
 */
export function hostPrecheck(
  approval: PendingApproval,
  ctx: HostPrecheckContext
): HostPrecheckVerdict {
  try {
    const command = isShellToolName(approval.toolName) ? shellCommandText(approval) : undefined
    // `UNANALYSABLE_COMMAND` comes back as an ask: the human decides.
    const original = command !== undefined ? denyAskHit(command, ctx.rules) : undefined
    // A literal stdin payload may hide the receiver from the two-dialect
    // matcher. Enforce its restrictions here, before grants or the judge.
    const receiver =
      command && ctx.platform === 'win32' && approval.patterns
        ? powershellLiteralReceiver(command, approval.patterns)
        : undefined
    const target = receiver ? denyAskHit(receiver, ctx.rules) : undefined
    const hit = target?.tier === 'deny' ? target : (original ?? target)
    if (hit?.tier === 'deny') return { kind: 'deny', rule: hit.rule }
    const hosted = hostedToolRestriction(approval.toolName, ctx.userRules, ctx.platform)
    const denyRule =
      hosted?.action === 'deny'
        ? hosted
        : userDenyRule(ctx.userRules, approval.toolName, approval.patterns, ctx.platform)
    if (denyRule) return { kind: 'deny', rule: compiledRuleText(denyRule) }
    const plan = ctx.mode === 'plan'
    if (plan && planModeRefusesAsk(approval, command, planScope(ctx))) {
      return { kind: 'plan-refuse' }
    }
    if (approval.required) return { kind: 'user-ask' }
    if (hit?.tier === 'ask') return { kind: 'user-ask', rule: hit.rule }
    if (
      hosted?.action === 'ask' ||
      matchesUserAskRule(ctx.userRules, approval.toolName, approval.patterns, ctx.platform)
    ) {
      return { kind: 'user-ask' }
    }
    // A plugin skill asks for [id, id@version] but only saves id@version.
    // Keep both for deny/ask matching; never replay a bare-id grant for it.
    const resources = approval.patterns
    const sessionResources =
      approval.toolName === 'skill' &&
      resources?.length === 2 &&
      resources[1].startsWith(`${resources[0]}@`)
        ? [resources[1]]
        : resources
    if (ctx.sessionAllows.covers(approval.toolName, sessionResources, ctx.platform)) {
      return { kind: 'session-allow' }
    }
    if (plan && command !== undefined) {
      const rule = allowCovers(command, ctx.rules.allow ?? [], 'lenient')?.segments[0]?.rule
      if (rule !== undefined) return { kind: 'allow-rule', rule }
    }
    return { kind: 'continue' }
  } catch (err) {
    try {
      ctx.onError?.(err)
    } catch {
      // A failing logger must not turn "never throws" into a throw.
    }
    return { kind: 'user-ask' }
  }
}
