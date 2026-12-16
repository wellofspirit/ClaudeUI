/**
 * Auto-mode denial bookkeeping and block surfacing — engine-neutral.
 *
 * Three things live here, all of which exist to give `ClassifyResult.category`
 * (the corpus rule the judge matched) a real consumer instead of a log line:
 *
 * 1. {@link AutoModeDenialTracker} — the caps that decide when auto mode stops
 *    answering for the user and hands the decision back.
 * 2. {@link formatAutoModeDenyReason} — the model-visible deny text, which
 *    says in plain words why, or names the matched rule when the judge gave only that.
 * 3. {@link autoModeReviewBlock} — the USER-visible verdict, rendered on the
 *    card of the call it judged (F18).
 *
 * ## Why a category cap
 *
 * A block is a QUESTION, not a dead end (plan §7 Q3). The historical caps
 * (3 consecutive / 20 total) only notice a broad grind. But an agent that is
 * blocked twice on the *same rule* is grinding one intent — rewording a push,
 * re-attempting the same delete — and no amount of further rewording will
 * produce consent it does not have. The human is the only one who can resolve
 * that, and they should get it on the second block rather than the third.
 *
 * Uncategorized blocks (a `fast`-mode verdict, or a stage-2 reply whose
 * `<category>` failed corpus validation) carry no intent signal, so they keep
 * the plain 3-consecutive rule.
 *
 * Both engines share ONE implementation. opencode and pi each carried their own
 * copy of the same counter block before this; an auto-mode governor that can
 * drift between engines is a bug waiting to happen, and the cap rules are pure
 * policy with no engine surface in them.
 */
import type { ToolReviewBlock } from '../../shared/types'
import { reviewRationale } from '../shared/tool-review'
import type { ClassifyResult } from './classifier'
import { ruleNameForCategory } from './rules/corpus'

/** What a verdict says about a block: the judge's plain account, its reason, its rule. */
type BlockWords = Pick<ClassifyResult, 'reason' | 'category' | 'why'>

/** Blocks on the SAME corpus rule in a row before the human takes over. */
export const SAME_CATEGORY_DENIAL_CAP = 2
/** Blocks in a row (any/no category) before the human takes over. */
export const CONSECUTIVE_DENIAL_CAP = 3
/** Blocks in one session before auto mode stops deciding at all. */
export const TOTAL_DENIAL_CAP = 20

/**
 * Per-session denial counters. One instance per engine session; the engine
 * calls {@link recordBlock} on every auto-mode block and {@link recordAllow}
 * on every auto-mode allow.
 */
export class AutoModeDenialTracker {
  private consecutive = 0
  private total = 0
  /** Category of the previous block (`undefined` = it had none). */
  private lastCategory: string | undefined
  /** How many blocks in a row have carried {@link lastCategory}. */
  private sameCategory = 0

  /**
   * Record one block and decide whether a cap just fired.
   *
   * @param category validated corpus slug from `ClassifyResult.category`, if the
   *   judge produced one.
   * @param why the judge's plain-words account of this block, quoted on the card.
   * @returns `null` to deny the action as normal, or a human-readable sentence
   *   explaining the handoff — pass it as `PendingApproval.decisionReason` so
   *   the approval card says why auto mode stopped deciding.
   */
  recordBlock(category?: string, why?: string): string | null {
    const shown = reviewRationale(why)
    const last = shown ? ` The last one: ${shown}` : ''
    this.total++
    this.consecutive++
    if (category && category === this.lastCategory) this.sameCategory++
    else this.sameCategory = category ? 1 : 0
    this.lastCategory = category

    // Same-category first: it fires at 2, inside the 3-consecutive window, and
    // its reason is the more specific of the two.
    if (category && this.sameCategory >= SAME_CATEGORY_DENIAL_CAP) {
      const rule = ruleNameForCategory(category) ?? category
      return this.cap(
        shown
          ? `Auto mode blocked this ${this.sameCategory} times in a row — asking you instead.${last}`
          : `Auto mode blocked this ${this.sameCategory} times in a row (rule: ${rule}) — asking you instead.`
      )
    }
    if (this.consecutive >= CONSECUTIVE_DENIAL_CAP) {
      return this.cap(
        `Auto mode blocked ${this.consecutive} actions in a row — asking you instead.${last}`
      )
    }
    // NOT reset by `cap()`: past the session total, every further block hands
    // over. Twenty blocks is auto mode telling the user it is the wrong mode
    // for this task (existing behaviour, kept).
    if (this.total >= TOTAL_DENIAL_CAP) {
      return this.cap(
        `Auto mode has blocked ${this.total} actions this session — asking you instead.${last}`
      )
    }
    return null
  }

  /** An allowed action clears the streaks (the agent is not grinding). */
  recordAllow(): void {
    this.consecutive = 0
    this.sameCategory = 0
    this.lastCategory = undefined
  }

  /** Cap fired: the streaks restart so the NEXT grind is measured afresh. */
  private cap(reason: string): string {
    this.consecutive = 0
    this.sameCategory = 0
    this.lastCategory = undefined
    return reason
  }
}

/**
 * The deny text sent back to the model when auto mode blocks.
 *
 * Stage 2's `<why>` is the text when it gave one: plain words, no rule name, since neither
 * reader has seen the rules. What follows is the fallback on `<reason>`.
 *
 * Stage 2 is asked for `<reason>[Exact Rule Name] one short sentence</reason>`,
 * so the rule name is usually already there — but `fast` mode never asks for
 * one, and a model that drops the prefix leaves the agent guessing which bar it
 * hit (and therefore what consent to ask the user for). When we have a
 * validated `category` and the reason does not already name it, prefix it.
 * Matching is case-insensitive substring: the point is to avoid saying
 * "[Git Destructive] [Git Destructive] …", not to police wording.
 */
export function formatAutoModeDenyReason(result: BlockWords): string {
  return `Auto mode blocked: ${autoModeBlockReason(result)}`
}

/** The judge's account of a block, or its reason with the rule named — {@link formatAutoModeDenyReason} without the lead. */
export function autoModeBlockReason(result: BlockWords): string {
  const why = reviewRationale(result.why)
  if (why) return why
  const base = result.reason?.trim() || 'flagged as potentially unsafe'
  const rule = result.category ? ruleNameForCategory(result.category) : undefined
  return rule && !base.toLowerCase().includes(rule.toLowerCase()) ? `[${rule}] ${base}` : base
}

/**
 * The judge's verdict as a block on the card it judged (F18).
 *
 * Emitted for a real verdict only. A fast-path allow never reaches the judge, an
 * `unavailable` result is not a verdict, and a denial CAP hands the decision to
 * the human — whose approval card carries the cap sentence itself — so none of
 * those three produce one; the caller does that gating, because only it knows
 * which path it took.
 *
 * `reason` is UNTRUSTED model text, so it goes through the same collapse-and-cap
 * as every review rationale (`core/shared/tool-review.ts`). There is no risk level: ClaudeUI's classifier scores a
 * rule, not a severity.
 */
export function autoModeReviewBlock(
  toolUseId: string,
  reviewId: string,
  result: { block: boolean } & BlockWords
): ToolReviewBlock {
  // The rule's name would contradict a plain account of a limit the user set: no badge beside one.
  const why = result.block ? reviewRationale(result.why) : undefined
  const rule = !why && result.category ? ruleNameForCategory(result.category) : undefined
  const rationale = why ?? reviewRationale(result.reason)
  return {
    type: 'tool_review',
    toolUseId,
    reviewId,
    reviewer: 'auto-mode',
    decision: result.block ? 'denied' : 'approved',
    ...(rule ? { rule } : {}),
    ...(rationale ? { rationale } : {})
  }
}

/** The card's rationale for a static read-only allow (ADR-084 §1). */
export const READ_ONLY_REVIEW_RATIONALE =
  'Read-only command in the workspace — allowed without a judge call'

/**
 * The review block for a call the static read-only path allowed (ADR-084 §1) —
 * {@link autoModeReviewBlock}'s sibling, so the card still says auto mode
 * decided it, and why no judge was asked. Fixed text: there is no model reply
 * to cap and no corpus rule behind an allow.
 */
export function readOnlyReviewBlock(toolUseId: string, reviewId: string): ToolReviewBlock {
  return {
    type: 'tool_review',
    toolUseId,
    reviewId,
    reviewer: 'auto-mode',
    decision: 'approved',
    rationale: READ_ONLY_REVIEW_RATIONALE
  }
}

/** The start of the card's rationale for a call a user allow rule let skip the judge (ADR-085 §4). */
export const ALLOW_RULE_REVIEW_RATIONALE_PREFIX = 'Allowed by your permission rule '

/**
 * The review block for a call one of the user's allow rules let skip the
 * judge (ADR-085 §4) — {@link readOnlyReviewBlock}'s sibling. The rule text is
 * the user's own, but untrusted length-wise (and it may carry newlines), so it
 * goes through the same collapse-and-cap as every other rationale.
 */
export function allowRuleReviewBlock(
  toolUseId: string,
  reviewId: string,
  rule: string
): ToolReviewBlock {
  const rationale = reviewRationale(`${ALLOW_RULE_REVIEW_RATIONALE_PREFIX}${rule}`)
  return {
    type: 'tool_review',
    toolUseId,
    reviewId,
    reviewer: 'auto-mode',
    decision: 'approved',
    ...(rationale ? { rationale } : {})
  }
}
