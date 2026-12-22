import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStreamCoalescer, STREAM_COALESCE_MS } from '../stream-coalescer'
import type { ItemStreamFrame, ItemStreamTarget } from '../../shared/sync/item-stream'
import type { StreamLaneFrame } from '../../shared/sync/stream'

type Append = Extract<ItemStreamFrame, { op: 'append' }>

const target: ItemStreamTarget = { messageId: 'm', blockIndex: 0, kind: 'text' }
const append = (offset: number, chunk: string, atSeq = 2): Append => ({
  type: 'item-stream',
  op: 'append',
  routingId: 's',
  atSeq,
  target,
  generation: 1,
  offset,
  chunk
})
const replace: ItemStreamFrame = {
  type: 'item-stream',
  op: 'replace',
  routingId: 's',
  atSeq: 3,
  streams: {}
}
const tail: StreamLaneFrame = { type: 'stream-ev', channel: 'session:bash-output', args: ['s'] }

describe('createStreamCoalescer', () => {
  let sent: StreamLaneFrame[]
  let congested: boolean
  beforeEach(() => {
    vi.useFakeTimers()
    sent = []
    congested = false
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  const make = () =>
    createStreamCoalescer({ send: (f) => sent.push(f), congested: () => congested })

  it('holds appends for one window and sends one merged frame', () => {
    const c = make()
    expect(c.sink(append(0, 'ab'))).toBe(true)
    expect(c.sink(append(2, 'cd', 3))).toBe(true)
    expect(sent).toEqual([])
    vi.advanceTimersByTime(STREAM_COALESCE_MS)
    expect(sent).toEqual([append(0, 'abcd', 3)])
    // The timer is one-shot per window, re-armed by the next append.
    c.sink(append(4, 'e'))
    vi.advanceTimersByTime(STREAM_COALESCE_MS)
    expect(sent).toEqual([append(0, 'abcd', 3), append(4, 'e')])
  })

  it('flushes the buffer before any other frame, in order', () => {
    const c = make()
    c.sink(append(0, 'a'))
    expect(c.sink(tail)).toBe(true)
    c.sink(append(1, 'b'))
    expect(c.sink(replace)).toBe(true)
    expect(sent).toEqual([append(0, 'a'), tail, append(1, 'b'), replace])
    vi.advanceTimersByTime(STREAM_COALESCE_MS)
    expect(sent).toHaveLength(4)
  })

  it('flush() sends now (the event lane calls it before each event)', () => {
    const c = make()
    c.sink(append(0, 'a'))
    c.flush()
    expect(sent).toEqual([append(0, 'a')])
    vi.advanceTimersByTime(STREAM_COALESCE_MS)
    expect(sent).toHaveLength(1)
  })

  it('refuses at enqueue when congested, and still sends what it accepted', () => {
    const c = make()
    expect(c.sink(append(0, 'a'))).toBe(true)
    congested = true
    expect(c.sink(append(1, 'b'))).toBe(false)
    vi.advanceTimersByTime(STREAM_COALESCE_MS)
    expect(sent).toEqual([append(0, 'a')])
  })

  it('a congested replace still flushes the accepted appends ahead of its refusal', () => {
    const c = make()
    c.sink(append(0, 'a'))
    congested = true
    expect(c.sink(replace)).toBe(false)
    expect(sent).toEqual([append(0, 'a')])
  })

  it('dispose drops the timer and the buffer', () => {
    const c = make()
    c.sink(append(0, 'a'))
    c.dispose()
    vi.advanceTimersByTime(STREAM_COALESCE_MS * 2)
    expect(sent).toEqual([])
    expect(c.sink(append(1, 'b'))).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})
