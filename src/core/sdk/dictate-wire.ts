/**
 * What the per-query wire log keeps of `dictate` (ADR-127): microphone content
 * is never written anywhere (security.md §Audit), and a capture sends an
 * `audio` request every few hundred milliseconds, which would flush the ring
 * buffer of everything else.
 *
 * - An `audio` request and its answer are not recorded one by one. The next
 *   other `dictate` op (`stop`, `cancel`, a new `start`) is preceded by one
 *   `{type: 'dictate_audio', count}` line for the requests since the last.
 * - Every other `dictate` answer is recorded with its `text` and `interim`
 *   masked (their lengths only).
 *
 * The requests' `pcm` is masked too: only `audio` carries it, and that is not
 * recorded at all.
 */
import { redactDictateResponse } from './control'
import type { JsonLine } from './protocol'

function dictateOp(frame: JsonLine): { id: string; op: unknown } | null {
  if (frame.type !== 'control_request') return null
  const request = frame.request as { subtype?: unknown; op?: unknown } | undefined
  if (request?.subtype !== 'dictate' || typeof frame.request_id !== 'string') return null
  return { id: frame.request_id, op: request.op }
}

export class DictateWireTap {
  private readonly audioIds = new Set<string>()
  private readonly otherIds = new Set<string>()
  private audioCount = 0

  /** The lines to record for an outbound frame: none, the frame, or a summary then the frame. */
  outbound(frame: JsonLine): JsonLine[] {
    const dictate = dictateOp(frame)
    if (!dictate) return [frame]
    if (dictate.op === 'audio') {
      this.audioIds.add(dictate.id)
      this.audioCount++
      return []
    }
    this.otherIds.add(dictate.id)
    const lines: JsonLine[] = []
    if (this.audioCount > 0) {
      lines.push({ type: 'dictate_audio', count: this.audioCount })
      this.audioCount = 0
    }
    lines.push(frame)
    return lines
  }

  /** The line to record for an inbound one, or null to keep nothing. */
  inbound(line: JsonLine): JsonLine | null {
    if (line.type !== 'control_response') return line
    const response = line.response as { request_id?: unknown; response?: unknown } | undefined
    const id = response?.request_id
    if (!response || typeof id !== 'string') return line
    if (this.audioIds.delete(id)) return null
    if (!this.otherIds.delete(id)) return line
    return {
      ...line,
      response: { ...response, response: redactDictateResponse(response.response) }
    }
  }
}
