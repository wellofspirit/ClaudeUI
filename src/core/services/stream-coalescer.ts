/**
 * Per-connection coalescing of the stream lane's item appends (WebSocket sink only).
 *
 * A fast engine emits a delta per token, and each one used to leave as its own
 * WebSocket frame: on a phone or a Safari tab that is a frame, a parse, a fold and
 * a store commit per token. Appends are held for {@link STREAM_COALESCE_MS} on one
 * timer per connection and leave as `coalesceItemAppends` of the run, which for a
 * single streaming block is one frame per window.
 *
 * The contract with `sync-host.ts` stays what the unbuffered sink gave it:
 *
 *  - **Congestion is decided at ENQUEUE.** A congested socket refuses the append
 *    (`false`), so the session lands in the pending set and gets its `replace`
 *    replay exactly as before. An append reported as accepted is always sent: the
 *    flush does not re-check, because a refusal there could no longer be reported.
 *  - **Order.** Every other frame (a `replace` replay, a `stream-ev` tail) flushes
 *    the buffer first, and the event lane flushes it through {@link flush} before
 *    each event, so a seal never overtakes the appends that preceded it.
 *  - **Lifetime.** {@link dispose} drops the timer and the buffer with the socket.
 *
 * The desktop `MessagePort` sink is not wrapped: the renderer batches its own
 * commits per animation frame (`stores/replica.ts`).
 */
import { coalesceItemAppends, type ItemStreamFrame } from '../shared/sync/item-stream'
import type { StreamLaneFrame } from '../shared/sync/stream'
import type { StreamSink } from './sync-host'

/** How long an append may wait for company. Well under a perceptible stutter. */
export const STREAM_COALESCE_MS = 50

type ItemAppendFrame = Extract<ItemStreamFrame, { op: 'append' }>

export interface StreamCoalescer {
  /** The sink to register with `addStreamSubscriber`. */
  sink: StreamSink
  /** Send whatever is buffered now (the event lane calls this before each event). */
  flush: () => void
  /** Drop the timer and the buffer; the socket is gone. */
  dispose: () => void
}

export function createStreamCoalescer(options: {
  send: (frame: StreamLaneFrame) => void
  congested: () => boolean
  windowMs?: number
}): StreamCoalescer {
  const windowMs = options.windowMs ?? STREAM_COALESCE_MS
  let buffer: ItemAppendFrame[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!buffer.length) return
    const run = buffer
    buffer = []
    for (const frame of coalesceItemAppends(run)) options.send(frame)
  }

  const sink: StreamSink = (frame) => {
    if (disposed) return false
    if (frame.type === 'item-stream' && frame.op === 'append') {
      if (options.congested()) return false
      buffer.push(frame)
      timer ??= setTimeout(flush, windowMs)
      return true
    }
    flush()
    if (options.congested()) return false
    options.send(frame)
    return true
  }

  return {
    sink,
    flush,
    dispose: () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      buffer = []
    }
  }
}
