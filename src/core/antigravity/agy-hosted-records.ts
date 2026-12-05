import { createHash } from 'node:crypto'
import type { AgyHookDecision } from './agy-gate-verdict'

import { AGY_STRIPPED_ARGS } from './agy-hook-source'
export { AGY_STRIPPED_ARGS }

const OMITTED = new Set<string>(['toolSummary', ...AGY_STRIPPED_ARGS])

export function argsHash(args: unknown): string {
  if (args === null || typeof args !== 'object' || Array.isArray(args))
    throw new Error('Expected a JSON argument object')
  const canonical = (value: unknown, root = false): string => {
    if (Array.isArray(value)) return `[${value.map((v) => canonical(v)).join(',')}]`
    if (value !== null && typeof value === 'object') {
      return `{${Object.entries(value)
        .filter(([k]) => !root || !OMITTED.has(k))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
        .join(',')}}`
    }
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new Error('Expected a finite JSON number')
    const json = JSON.stringify(value)
    if (json === undefined) throw new Error('Expected JSON')
    return json
  }
  return createHash('sha256').update(canonical(args, true)).digest('hex')
}

export interface AgyAcpCallView {
  /** Live ROOT ACP calls only (never populated from hook or MCP requests). */
  get(id: string): { name: string; rawInput: unknown; terminal: boolean } | undefined
  waitFor(id: string, ms: number): Promise<void>
}
interface Query {
  conversationId: string
  stepIdx: number
  bare: string
  argsHash: string
}
interface HostedRecord extends Query {
  id: string
  decision: AgyHookDecision
}

export class AgyHostedRecordOverflow extends Error {
  constructor() {
    super('Too many pending Antigravity hosted calls (limit: 256).')
  }
}

/** A hook record alone conveys no authority: the live ACP call independently binds its id, name and args. */
export class AgyHostedRecords {
  private readonly entries = new Map<
    string,
    HostedRecord & { approved: boolean; consumed: boolean }
  >()
  has(id: string): boolean {
    return this.entries.has(id)
  }
  note(rec: HostedRecord): 'ok' | 'duplicate' {
    if (this.has(rec.id)) return 'duplicate'
    if (this.entries.size >= 256) throw new AgyHostedRecordOverflow()
    this.entries.set(rec.id, { ...rec, approved: rec.decision === 'auto_approve', consumed: false })
    return 'ok'
  }
  approve(acpId: string): boolean {
    const rec = this.entries.get(acpId)
    if (!rec || rec.consumed || rec.decision === 'deny') return false
    rec.approved = true
    return true
  }
  async consume(q: Query, acp: AgyAcpCallView): Promise<{ toolCallId: string } | null> {
    const matching = () =>
      [...this.entries.values()].filter(
        (r) =>
          r.conversationId === q.conversationId &&
          r.stepIdx === q.stepIdx &&
          r.bare === q.bare &&
          r.argsHash === q.argsHash
      )
    const candidates = matching()
    const rec = candidates[0]
    if (candidates.length !== 1 || !rec?.approved || rec.consumed) return null
    if (!acp.get(rec.id)) {
      // The view is event-driven. Impose our own absolute deadline even on a stalled view.
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          acp.waitFor(rec.id, 250),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 250)
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    const frame = acp.get(rec.id)
    const live = matching()
    if (
      live.length !== 1 ||
      live[0] !== rec ||
      rec.consumed ||
      !frame ||
      frame.terminal ||
      frame.name !== `mcp_claudeui_${rec.bare}` ||
      frame.rawInput === null ||
      typeof frame.rawInput !== 'object' ||
      Array.isArray(frame.rawInput) ||
      argsHash(frame.rawInput) !== rec.argsHash
    )
      return null
    rec.consumed = true
    return { toolCallId: rec.id }
  }
  revoke(acpId: string): void {
    this.entries.delete(acpId)
  }
  clear(): void {
    this.entries.clear()
  }
}
