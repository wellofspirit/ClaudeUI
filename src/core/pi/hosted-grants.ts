/**
 * One-shot `/hosted-tool` execution grants (SECURITY, A1) — shared by
 * PiSession's own bridge and every host-run subagent's bridge (ADR-089), so
 * the mint / consume / withhold-after-abandon rules exist once.
 *
 *  - `mint` records `toolCallId -> toolName + input digest` the instant `/tool-call` decided
 *    'allow' for a hosted tool. Without a grant, the bearer token alone would
 *    gate `/hosted-tool` — and that token sits in the pi child's env, reachable
 *    from any already-approved bash command.
 *  - `consume` requires a grant for this EXACT id, name and input and deletes it on
 *    the first matching lookup; a mismatched or second use fails closed.
 *  - `abandon` (PiBridgeHost's "Long-poll protocol"): pi stopped waiting for
 *    this exchange. A grant already minted is dropped, and one NOT minted yet
 *    is withheld when its late `allow` arrives (an auto-mode-judged call has
 *    no pending card to force-deny, so its 'allow' can land seconds after the
 *    host dropped the exchange).
 *
 *  - A grant also records WHO it was minted for: the session's root agent, or a
 *    host-run subagent (`owner`). The session tools read it back on `consume` as
 *    the call's `callOwner`, so the service refuses a subagent's call even if the
 *    tools ever reached a child by some other route.
 *
 * Both maps are bounded to {@link MAX_HOSTED_GRANTS} entries, oldest evicted
 * first (Map/Set insertion order), so a long-running session cannot grow them
 * without limit. Evicting an old abandonment is safe: the worst case is the
 * pre-fix behaviour for a gate in flight past 256 later abandonments.
 */
import { createHash } from 'node:crypto'
import type { PiHostedToolPayload, PiToolCallPayload } from './PiBridgeHost'

export const MAX_HOSTED_GRANTS = 256

/** Whose call a grant was minted for. */
export type GrantOwner = 'root' | 'subagent'

// Both bridge requests serialize the same pi arguments. Bind the exact JSON,
// without retaining up to 256 2 MiB bodies between gate and execution.
function inputDigest(input: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

export class HostedGrants {
  private readonly grants = new Map<
    string,
    { toolName: string; digest: string; owner: GrantOwner }
  >()
  private readonly abandoned = new Set<string>()

  /**
   * Mint a grant for an allowed hosted-tool call. Returns false (and mints
   * nothing) when the exchange was abandoned before the gate resolved — the
   * allow is then authority for a call pi will never make. The withhold is
   * consumed one-shot, so a LATER exchange reusing the id is unaffected.
   */
  mint({ toolCallId, toolName, input }: PiToolCallPayload, owner: GrantOwner = 'root'): boolean {
    if (this.abandoned.delete(toolCallId)) return false
    this.grants.set(toolCallId, { toolName, digest: inputDigest(input), owner })
    if (this.grants.size > MAX_HOSTED_GRANTS) {
      const oldest = this.grants.keys().next().value
      if (oldest !== undefined) this.grants.delete(oldest)
    }
    return true
  }

  /** True (and the grant is gone) iff a grant exists for exactly this call. */
  consume(payload: PiHostedToolPayload): boolean {
    return this.consumeOwner(payload) !== null
  }

  /** As {@link consume}, and says whose call the grant was minted for (null: no grant). */
  consumeOwner({ toolCallId, toolName, input }: PiHostedToolPayload): GrantOwner | null {
    const granted = this.grants.get(toolCallId)
    if (
      granted === undefined ||
      granted.toolName !== toolName ||
      granted.digest !== inputDigest(input)
    )
      return null
    this.grants.delete(toolCallId)
    return granted.owner
  }

  /** pi abandoned the `/tool-call` exchange for this id: drop any grant, withhold a late one. */
  abandon(toolCallId: string): void {
    this.grants.delete(toolCallId)
    this.abandoned.add(toolCallId)
    if (this.abandoned.size > MAX_HOSTED_GRANTS) {
      const oldest = this.abandoned.values().next().value
      if (oldest !== undefined) this.abandoned.delete(oldest)
    }
  }

  /** Drop every grant (a turn being torn down must not leave usable tickets behind). */
  clear(): void {
    this.grants.clear()
  }
}

/** The fail-closed result for a `/hosted-tool` call with no matching grant. */
export function notApprovedHostedTool(): {
  content: Array<{ type: 'text'; text: string }>
  isError: true
} {
  return {
    content: [{ type: 'text', text: 'hosted tool call was not approved through the tool gate' }],
    isError: true
  }
}
