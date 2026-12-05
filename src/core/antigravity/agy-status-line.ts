/**
 * The Antigravity status line, built in one place for the live session
 * (`AntigravitySession.buildStatusLine`) and the cold load (`history.ts` via
 * `antigravity-session-list.ts`), so a reopened conversation and a running one report the same
 * figures the same way. agy reports no price (`totalCostUsd: null`); the context meter is its
 * `usage_update` (`used` of `size` tokens), and the token totals are the sums of its prompt
 * answers' `usage` (root prompts only; children and turns outside ClaudeUI aren't reported).
 * A cold load reads the same sums from `agy_conversation_meta`; agy replays no per-turn usage.
 */
import type { AcpUsage } from '../acp/acp-protocol'
import type { ModelCostEntry, StatusLineData } from '../../shared/types'
import { resolveAntigravityCapabilities } from '../../shared/model-capabilities'

/** A session's token sums; thought tokens are part of agy's output count. */
export interface AgyTokenTotals {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  thought: number
}

export const AGY_ZERO_TOTALS: Readonly<AgyTokenTotals> = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  thought: 0
})

/** A prompt's own counters. Never count `thoughtTokens` again on top of output. */
export function agyPromptTokens(usage: AcpUsage): AgyTokenTotals {
  const count = (n: unknown): number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0
  return {
    input: count(usage.inputTokens),
    output: count(usage.outputTokens),
    cacheRead: count(usage.cachedReadTokens),
    cacheWrite: count(usage.cachedWriteTokens),
    thought: count(usage.thoughtTokens)
  }
}

export interface AgyStatusLineExtras {
  /** The session's active time so far (live only). */
  totalDurationMs?: number
  /** When the running turn started; null when idle. */
  turnStartedAtMs?: number | null
  /** Per-model rows (the dispatched spend). */
  modelCosts?: ModelCostEntry[]
  /** The window when agy reported none (`size` 0): the session's model's; default the engine's. */
  windowFallback?: number
}

/**
 * `context` is the window as agy last reported it. A `size` of 0 (agy said none) falls back to the
 * model's window, live and cold alike, so the percentage shows either way.
 */
export function agyStatusLine(
  context: { used: number; size: number },
  totals: AgyTokenTotals,
  extras: AgyStatusLineExtras = {}
): StatusLineData {
  const { used } = context
  const size =
    context.size > 0
      ? context.size
      : (extras.windowFallback ?? resolveAntigravityCapabilities().contextWindow)
  const usedPercentage = size > 0 && used > 0 ? Math.round((used / size) * 100) : null
  const cachedTokens = totals.cacheRead + totals.cacheWrite
  return {
    totalCostUsd: null,
    totalDurationMs: extras.totalDurationMs ?? 0,
    totalApiDurationMs: 0,
    totalInputTokens: totals.input,
    totalOutputTokens: totals.output,
    cachedTokens,
    totalTokens: totals.input + totals.output + cachedTokens,
    contextWindow: { used, size },
    usedPercentage,
    remainingPercentage: usedPercentage === null ? null : 100 - usedPercentage,
    turnStartedAtMs: extras.turnStartedAtMs ?? null,
    modelCosts: extras.modelCosts ?? []
  }
}
