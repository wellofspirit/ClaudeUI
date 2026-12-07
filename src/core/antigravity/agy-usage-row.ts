/** Meter one interactive agy prompt answer. Its usage excludes child conversations. */
import { randomUUID } from 'node:crypto'
import { nativeAccountKey } from '../../shared/account-key'
import { engineMeta } from '../../shared/engine-meta'
import type { AcpUsage } from '../acp/acp-protocol'
import { agyTierBilling } from '../auth/AntigravityAuthProvider'
import type { UsageTurnEvent } from '../services/usage-recorder'
import { agyModelValue } from './agy-session-config'
import { agyPromptTokens } from './agy-status-line'
import { peekAgyTier } from './model-discovery'

/** ADR-071 §3: agy manages its own Google credential even on a Claude model. */
export function agyUsageAccount(
  tier = peekAgyTier()
): Pick<UsageTurnEvent, 'accountKey' | 'accountLabel' | 'billingType'> {
  return {
    accountKey: nativeAccountKey('antigravity', 'google'),
    accountLabel: tier?.name ?? null,
    billingType: agyTierBilling(tier)
  }
}

export function agyUsageEvent(
  usage: AcpUsage | null | undefined,
  opts: {
    conversationId: string
    /** Raw model name on the latest root hook of this turn (never a child's). */
    hookModelName?: string | null
    /** ClaudeUI model value, from agy's model update. */
    reportedModel: string
  }
): UsageTurnEvent | null {
  if (!usage) return null
  const model = engineMeta('antigravity').decodeModelValue(
    opts.hookModelName ? agyModelValue(opts.hookModelName) : opts.reportedModel
  )
  const { input, output, cacheRead, cacheWrite } = agyPromptTokens(usage)
  return {
    ...model,
    ...agyUsageAccount(),
    accountId: null,
    accountUuid: null,
    tokens: { input, output, cacheRead, cacheWrite, cacheWrite1h: 0 },
    engineCostUsd: null,
    engineCostIsEquivalent: true,
    sessionId: opts.conversationId,
    messageId: `antigravity:${opts.conversationId}:${randomUUID()}`,
    source: 'live',
    origin: 'session',
    parentRoutingId: null
  }
}
