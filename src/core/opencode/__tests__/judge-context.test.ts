import { describe, it, expect, vi } from 'vitest'
import { handoffContext } from '../judge-context'

const links = vi.hoisted(
  () => new Map<string, { kind: string; parentRef: string; state: string }>()
)
vi.mock('../../services/db', () => ({
  findSessionRef: (id: string) => ({ ref: id }),
  getSessionLink: (ref: string) => links.get(ref)
}))

describe('handoff coordination', () => {
  it('uses the original start edge across handoffs, never the most recent sender', () => {
    links.set('current', { kind: 'handoff', parentRef: 'middle', state: 'starting' })
    links.set('middle', { kind: 'handoff', parentRef: 'original', state: 'live' })
    links.set('original', { kind: 'started', parentRef: 'author', state: 'ended' })
    expect(handoffContext('original')).toBeUndefined()
    expect(handoffContext('current')).toEqual({ author: 'author' })
    links.set('original', { kind: 'started', parentRef: 'author', state: 'failed' })
    expect(handoffContext('current')).toEqual({})
    links.set('original', { kind: 'handoff', parentRef: 'middle', state: 'live' })
    expect(handoffContext('current')).toEqual({})
    links.delete('original')
    expect(handoffContext('current')).toEqual({})
    expect(handoffContext('unknown')).toBeUndefined()
  })
})
