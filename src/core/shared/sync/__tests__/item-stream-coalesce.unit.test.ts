import { describe, expect, it } from 'vitest'
import {
  applyItemStreamFrame,
  coalesceItemAppends,
  type ItemStreamFrame,
  type ItemStreamTarget
} from '../item-stream'
import { emptyCanonicalState, emptySession, type CanonicalState } from '../state'

type Append = Extract<ItemStreamFrame, { op: 'append' }>

const text: ItemStreamTarget = { messageId: 'm', blockIndex: 1, kind: 'text' }
const thinking: ItemStreamTarget = { messageId: 'm', blockIndex: 0, kind: 'thinking' }

function append(
  target: ItemStreamTarget,
  offset: number,
  chunk: string,
  atSeq = 5,
  extra: Partial<Append> = {}
): Append {
  return {
    type: 'item-stream',
    op: 'append',
    routingId: 's',
    atSeq,
    target,
    generation: 3,
    offset,
    chunk,
    ...extra
  }
}

describe('coalesceItemAppends', () => {
  it('merges a contiguous run into one frame carrying the later atSeq', () => {
    const out = coalesceItemAppends([
      append(text, 0, 'Hel', 5),
      append(text, 3, 'lo', 6),
      append(text, 5, ' world', 7)
    ])
    expect(out).toEqual([append(text, 0, 'Hello world', 7)])
  })

  it('never bridges a gap, a different generation, target or session', () => {
    const frames = [
      append(text, 0, 'ab'),
      append(text, 5, 'gap'),
      append(text, 8, 'x', 5, { generation: 4 }),
      append(thinking, 0, 'hm'),
      append(text, 0, 'other', 5, { routingId: 't' })
    ]
    expect(coalesceItemAppends(frames)).toEqual(frames)
  })

  it('keeps each stream in order across interleaved targets', () => {
    const out = coalesceItemAppends([
      append(thinking, 0, 'a'),
      append(text, 0, 'X'),
      append(thinking, 1, 'b'),
      append(text, 1, 'Y'),
      append(thinking, 2, 'c')
    ])
    expect(out).toEqual([append(thinking, 0, 'abc'), append(text, 0, 'XY')])
  })

  it('continues from the latest frame of a stream after a gap', () => {
    const out = coalesceItemAppends([
      append(text, 0, 'a'),
      append(text, 4, 'e'),
      append(text, 5, 'f')
    ])
    expect(out).toEqual([append(text, 0, 'a'), append(text, 4, 'ef')])
  })

  it('folds to the same state as the frames one by one', () => {
    const session = {
      ...emptySession('s', '/r'),
      itemStreamRevision: 3,
      itemStreams: {
        [JSON.stringify([null, 'm', 1, 'text'])]: { target: text, generation: 3, value: '' }
      }
    }
    const start: CanonicalState = { ...emptyCanonicalState(), sessions: { s: session } }
    const frames = ['a', 'bc', 'def', 'g'].reduce<Append[]>((acc, chunk) => {
      const offset = acc.reduce((n, f) => n + f.chunk.length, 0)
      return [...acc, append(text, offset, chunk)]
    }, [])
    const fold = (fs: Append[]) =>
      fs.reduce((state, f) => {
        const outcome = applyItemStreamFrame(state, f)
        expect(outcome.result).toBe('applied')
        return outcome.state
      }, start)
    expect(fold(coalesceItemAppends(frames))).toEqual(fold(frames))
  })
})
