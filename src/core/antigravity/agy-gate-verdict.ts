/**
 * The approval gate's answer for one Antigravity (`agy`) tool call (ADR-126): the adapter's
 * verdicts (`agy-ladder-adapter.ts`) folded most-severe-wins and mapped to agy's PreToolUse hook
 * decisions per mode, and the same evaluation for an approval card.
 *
 * Per mode:
 *  - Auto (ClaudeUI `auto`, agy's own `auto` active): ClaudeUI's rules only. A deny rule or a
 *    containment refusal is `deny`; an ask rule, a human-only containment ask, an agent-control
 *    edit and agy's pre-rung asks are `force_ask`; everything else is `allow`, and agy's own auto
 *    mode decides it (ADR-125). The exception is a vouched-for MCP tool: agy asks natively, so
 *    a user's explicit consent, the hosted auto-allow rung, or an allow from ClaudeUI's own
 *    session-tool policy answers `auto_approve` there.
 *    After a delivery, evaluate as default while H4 still checks the actual agy mode.
 *  - `default`, `acceptEdits`, `plan`: the full ladder in that mode, no judge: allow is
 *    `auto_approve`, ask is `force_ask`, deny is `deny` with its reason. Plan mode's refusals say
 *    the user leaves plan mode from the picker (agy has no exit_plan tool).
 *
 * agy honours `force_ask` only on the tools it was probed on, by its own session mode (H4,
 * `agyForceAskHonoured`): the root's `read_file`, `run_command` and MCP tools, its `write_file` and
 * `edit_file` only in agy's `default` and `plan` modes, a child's `run_command` and `read_file`, and its MCP tools outside plan mode.
 * Any other ask is refused, with the rule or reason in the refusal.
 *
 * The hook prints the decision verbatim; an unreadable payload, or one for another conversation,
 * is refused.
 */
import type { PermissionSuggestion } from '../../shared/types'
import {
  normalizeWhitespace,
  piSessionAllowKey,
  PLAN_MODE_DENY_REASON_NO_EXIT_TOOL,
  type PermissionVerdict
} from '../pi/permission-engine'
import {
  outsideAllowRules,
  pathFacts,
  sameFacts,
  workspaceEditRules,
  type PiPathScope
} from '../pi/pi-path-scope'
import {
  agyForceAskHonoured,
  agyPathScope,
  evaluateAgyCall,
  isRecord,
  type AgyEvaluation,
  type AgyFactsCheck,
  type AgyGateContext,
  type AgyLadderCall,
  type AgyToolCall,
  type AgyVerdict,
  type AgyVerdictSource
} from './agy-ladder-adapter'

/** agy's PreToolUse decisions the gate answers with (agy merges hooks most-severe-first). */
export type AgyHookDecision = 'allow' | 'auto_approve' | 'force_ask' | 'deny'

export const AGY_HOOK_DECISIONS: readonly AgyHookDecision[] = [
  'allow',
  'auto_approve',
  'force_ask',
  'deny'
]

export interface AgyGateAnswer {
  decision: AgyHookDecision
  /** Reaches the model verbatim on a deny. */
  reason?: string
  source?: AgyVerdictSource
  rule?: string
  /** Private gate metadata, never returned to the hook. */
  hostedBare?: string
}

/** The card line when agy asks on its own (the gate did not force the ask). */
export const AGY_OWN_ASK_REASON = 'Antigravity asks before this call.'

const RANK: Record<AgyHookDecision, number> = { allow: 0, auto_approve: 1, force_ask: 2, deny: 3 }

function hookDecisionOf(verdict: AgyVerdict, auto: boolean): AgyHookDecision {
  if (verdict.decision === 'deny') return 'deny'
  if (verdict.decision === 'ask') return !auto || verdict.humanOnly ? 'force_ask' : 'allow'
  return (auto && !verdict.approveInAuto) || verdict.defer ? 'allow' : 'auto_approve'
}

/**
 * The most severe of an evaluation's verdicts, as a hook decision. On a tie the first one stands,
 * except that a verdict with a reason of its own (a rule, agy's pre-rung, a containment fence)
 * beats the mode base: the model and the card are told the specific reason.
 */
export function foldAgyVerdicts(evaluation: Pick<AgyEvaluation, 'verdicts' | 'auto'>): {
  decision: AgyHookDecision
  verdict: AgyVerdict
} {
  let best: { decision: AgyHookDecision; verdict: AgyVerdict } | undefined
  for (const verdict of evaluation.verdicts) {
    const decision = hookDecisionOf(verdict, evaluation.auto)
    const graver = !best || RANK[decision] > RANK[best.decision]
    const likeButNamed =
      best !== undefined &&
      RANK[decision] === RANK[best.decision] &&
      best.verdict.source === 'mode-base' &&
      verdict.source !== 'mode-base'
    if (graver || likeButNamed) best = { decision, verdict }
  }
  // Nothing decided the call (cannot happen: every tool row yields a verdict): refuse it.
  return (
    best ?? {
      decision: 'deny',
      verdict: {
        decision: 'deny',
        source: 'agy-payload',
        message: "ClaudeUI's permission gate could not decide this call."
      }
    }
  )
}

function denyReason(verdict: AgyVerdict, mode: AgyEvaluation['mode']): string {
  if (verdict.source === 'deny-rule' && verdict.rule) {
    return `Denied by permission rule: ${verdict.rule}`
  }
  if (verdict.message) return verdict.message
  if (verdict.source === 'mode-base' && mode === 'plan') return PLAN_MODE_DENY_REASON_NO_EXIT_TOOL
  return 'Denied by permission rules'
}

function askReason(verdict: AgyVerdict, name: string): string {
  if (verdict.source === 'ask-rule' && verdict.rule) {
    return `ClaudeUI's ask rule ${verdict.rule} asks before this call.`
  }
  return verdict.message ?? `ClaudeUI asks before ${name} runs in this mode.`
}

/** H4: an ask on a tool agy cannot ask about is a refusal, saying which rule or reason asked. */
function cannotAskReason(verdict: AgyVerdict, name: string): string {
  if (verdict.source === 'ask-rule' && verdict.rule) {
    return `ClaudeUI's ask rule ${verdict.rule} cannot be asked about on Antigravity, so the call was refused`
  }
  return `${askReason(verdict, name)} Antigravity cannot ask about ${name}, so the call was refused.`
}

function answer(decision: AgyHookDecision, verdict: AgyVerdict, reason?: string): AgyGateAnswer {
  return {
    decision,
    ...(reason === undefined ? {} : { reason }),
    source: verdict.source,
    ...(verdict.rule === undefined ? {} : { rule: verdict.rule })
  }
}

/**
 * The agy call a PreToolUse payload names, or why the gate refuses it: not an object, another
 * event, no tool name or call id, arguments that are not an object, no conversation, or a call
 * from another root conversation than the session's.
 */
export function readAgyHookPayload(
  payload: unknown,
  ctx: Pick<AgyGateContext, 'rootConversationId'>
): AgyToolCall | { refused: string } {
  if (!isRecord(payload)) return { refused: 'its payload is not a JSON object' }
  if (payload.hookEventName !== undefined && payload.hookEventName !== 'PreToolUse') {
    return { refused: 'it is not a PreToolUse event' }
  }
  const toolCall = payload.toolCall
  if (!isRecord(toolCall) || typeof toolCall.name !== 'string' || toolCall.name === '') {
    return { refused: 'it names no tool' }
  }
  if (typeof toolCall.id !== 'string' || toolCall.id === '') {
    return { refused: 'it carries no tool call id' }
  }
  const args = toolCall.args ?? {}
  if (!isRecord(args)) return { refused: 'its arguments are not a JSON object' }
  const { conversationId, rootConversationId } = payload
  if (
    typeof conversationId !== 'string' ||
    conversationId === '' ||
    typeof rootConversationId !== 'string' ||
    rootConversationId === ''
  ) {
    return { refused: 'it names no conversation' }
  }
  if (rootConversationId !== ctx.rootConversationId) {
    return { refused: "it belongs to another Antigravity conversation than this session's" }
  }
  return {
    name: toolCall.name,
    args,
    conversationId,
    rootConversationId,
    ...(payload.artifactDirectoryPath === undefined
      ? {}
      : { artifactDirectoryPath: payload.artifactDirectoryPath })
  }
}

/** The gate's answer to one PreToolUse hook payload. */
export function decideAgyPreTool(payload: unknown, ctx: AgyGateContext): AgyGateAnswer {
  const call = readAgyHookPayload(payload, ctx)
  if ('refused' in call) {
    return {
      decision: 'deny',
      reason: `ClaudeUI's permission gate refused the call: ${call.refused}.`,
      source: 'agy-payload'
    }
  }
  const evaluation = evaluateAgyCall(call, ctx)
  const { decision, verdict } = foldAgyVerdicts(evaluation)
  const metadata = evaluation.hostedBare ? { hostedBare: evaluation.hostedBare } : {}
  if (decision === 'deny')
    return { ...answer('deny', verdict, denyReason(verdict, evaluation.mode)), ...metadata }
  if (decision === 'force_ask') {
    const child = call.conversationId !== call.rootConversationId
    return agyForceAskHonoured(call.name, child, ctx.agyMode)
      ? { ...answer('force_ask', verdict, askReason(verdict, call.name)), ...metadata }
      : answer(
          'deny',
          verdict,
          cannotAskReason(verdict, call.name) +
            (ctx.nonUserInput && ctx.agyMode === 'auto'
              ? ' This turn follows a message that did not come from you.'
              : '')
        )
  }
  return { ...answer(decision, verdict), ...metadata }
}

// ---------------------------------------------------------------------------
// Cards (an ACP `session/request_permission`)
// ---------------------------------------------------------------------------

/**
 * The agy call an ACP permission request is about: agy's tool `name` and `rawInput` (`args` is its
 * duplicate), and the conversation from the call id (a child's is `<conversation>:call_<n>`).
 * Undefined when the request names no tool or call id: the card cannot be decided.
 */
export function agyCallFromPermissionRequest(
  toolCall: unknown,
  rootConversationId: string
): AgyToolCall | undefined {
  if (!isRecord(toolCall)) return undefined
  const { name, toolCallId } = toolCall
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof toolCallId !== 'string' || toolCallId === '') return undefined
  const input = toolCall.rawInput ?? toolCall.args
  const sep = toolCallId.indexOf(':')
  return {
    name,
    args: isRecord(input) ? input : {},
    conversationId: sep > 0 ? toolCallId.slice(0, sep) : rootConversationId,
    rootConversationId
  }
}

/** The path facts a card was raised on, re-checked when it is answered (R15). */
export type AgyFactsSnapshot = readonly AgyFactsCheck[]

export interface AgyCardInfo {
  /** Resolved to our current, initialized hosted shim. */
  ours: boolean
  /** What the gate answers for this call now (`force_ask` stays itself: a card can ask). */
  decision: AgyHookDecision
  /** Why, when the gate refuses the call now (the card is answered `deny` instead of shown). */
  reason?: string
  /** The card's line: the rule or reason ClaudeUI asks for, or that Antigravity asks on its own. */
  decisionReason?: string
  /** "Always allow" rules, offered only where a saved rule would answer the call next time. */
  suggestions?: PermissionSuggestion[]
  /** The key "allow for this session" adds; undefined: the click allows this call only. */
  sessionAllowKey?: string
  facts: AgyFactsSnapshot
}

/**
 * Re-run the ladder on an ACP permission request (S11): the card's reason, suggestions and
 * session-allow key, and the path facts to re-check at the answer.
 */
export function agyCardInfo(call: AgyToolCall, ctx: AgyGateContext): AgyCardInfo {
  const evaluation = evaluateAgyCall(call, ctx)
  const { decision, verdict } = foldAgyVerdicts(evaluation)
  const facts = evaluation.facts
  const ours = evaluation.hostedBare !== undefined
  if (decision === 'deny') {
    return { decision, reason: denyReason(verdict, evaluation.mode), facts, ours }
  }
  const primary = evaluation.calls[0]
  const sessionAllowKey = primary ? sessionKey(primary, ctx, evaluation.scope) : undefined
  const keyed = sessionAllowKey === undefined ? {} : { sessionAllowKey }
  if (decision !== 'force_ask') {
    return { decision, decisionReason: AGY_OWN_ASK_REASON, ...keyed, facts, ours }
  }
  const decisionReason =
    verdict.source === 'ask-rule' && verdict.rule
      ? `ClaudeUI asks because of your rule ${verdict.rule}.`
      : verdict.humanOnly || verdict.source.startsWith('agy-')
        ? verdict.message
        : undefined
  // A saved allow rule answers the call next time only when the primary call's mode base is the
  // only thing asking (never an ask rule, a human-only or sensitive ask, or agy's pre-rung).
  const alone = evaluation.verdicts.every((v) => v === verdict || v.decision === 'allow')
  const suggestions =
    !evaluation.auto &&
    alone &&
    primary !== undefined &&
    verdict.call === primary &&
    verdict.source === 'mode-base' &&
    !verdict.humanOnly
      ? suggestionsFor(primary, verdict.ladder, evaluation.scope)
      : undefined
  return {
    decision,
    ...(decisionReason ? { decisionReason } : {}),
    ...(suggestions ? { suggestions } : {}),
    ...keyed,
    ours,
    facts
  }
}

/** R15: are the path facts a card was raised on still the facts now? */
export function agyFactsHold(snapshot: AgyFactsSnapshot, ctx: AgyGateContext): boolean {
  const scope = agyPathScope(ctx)
  const platform = ctx.platform ?? process.platform
  return snapshot.every((check) => {
    const now = pathFacts(check.tool, check.input, scope)
    return now !== undefined && sameFacts(check.facts, now, platform)
  })
}

/**
 * pi's session-allow key for the card's primary ladder call: a file tool's path, a command, a
 * resolved MCP tool. None for `agy:<name>` (a tool ClaudeUI knows nothing of: the key would be a
 * standing allow for every call of it) or a subagent launch.
 */
function sessionKey(
  primary: AgyLadderCall,
  ctx: AgyGateContext,
  scope: PiPathScope
): string | undefined {
  if (primary.tool.startsWith('agy:') || primary.tool === 'agent') return undefined
  return piSessionAllowKey(primary.tool, primary.input, ctx.cwd, scope)
}

const DESTINATIONS = ['userSettings', 'projectSettings', 'localSettings'] as const

/** PiSession's suggestion shapes: `Bash(<command>:*)`, a path-scoped file rule, a whole MCP tool. */
function suggestionsFor(
  primary: AgyLadderCall,
  ladder: PermissionVerdict | undefined,
  scope: PiPathScope
): PermissionSuggestion[] | undefined {
  const platform = scope.platform ?? process.platform
  let rules: Array<{ toolName: string; ruleContent?: string }> | undefined
  if (primary.tool === 'bash') {
    const command = normalizeWhitespace(String(primary.input.command ?? ''))
    rules = command ? [{ toolName: 'Bash', ruleContent: `${command}:*` }] : undefined
  } else if (ladder?.pathReason === 'outside-scope') {
    rules = ladder.pathTarget
      ? outsideAllowRules(primary.tool, ladder.pathTarget, platform)
      : undefined
  } else if (primary.tool === 'edit' || primary.tool === 'write') {
    rules = workspaceEditRules(primary.tool, primary.input, scope)
  } else if (primary.tool.startsWith('mcp__')) {
    rules = [{ toolName: primary.tool }]
  }
  if (!rules) return undefined
  const ruleList = rules
  return DESTINATIONS.map((destination) => ({
    type: 'addRules',
    behavior: 'allow',
    destination,
    rules: ruleList
  }))
}
