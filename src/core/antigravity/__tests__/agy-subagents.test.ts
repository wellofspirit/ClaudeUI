/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgySubagentTracker } from '../agy-subagents'

const root = '4de19c0d-b449-4057-ad9d-1c702de273c3'
const a = 'c9b4bc04-2126-42f7-8b4b-68ba5ab882e6'
const b = '0992e01d-0067-4b2f-a1eb-f9c978bc0387'
function harness(read: (id: string) => Promise<string | null> = async () => null) {
  const emit = vi.fn()
  const log = vi.fn()
  const readInvokeId = vi.fn(read)
  const tracker = new AgySubagentTracker({ rootConversationId: root, readInvokeId, emit, log })
  const seen = (id: string, name = 'read_file', args = {}) =>
    tracker.onConversationSeen(id, {
      rootConversationId: root,
      conversationId: id,
      toolCall: { name, args }
    })
  const stop = (id: string, fullyIdle = true) =>
    tracker.onRecord('Stop', { rootConversationId: root, conversationId: id, fullyIdle })
  return { tracker, emit, log, seen, stop, readInvokeId }
}
beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())
describe('AgySubagentTracker', () => {
  it('only an ACP spawn starts a task; two parallel children link by inbox, independent of hook order', async () => {
    const { tracker, emit, seen, stop } = harness(async (child) =>
      child === a ? 'call_1' : 'call_2'
    )
    const deliver = vi.fn()
    tracker.routeChild(b, deliver)
    seen(b)
    await vi.advanceTimersByTimeAsync(0)
    expect(emit).not.toHaveBeenCalled()
    tracker.spawn('call_1', { Role: 'One', TypeName: 'self' })
    tracker.spawn('call_2')
    tracker.spawn('call_2') // duplicate terminal ACP update
    expect(
      emit.mock.calls
        .filter(([ch]) => ch === 'session:task-started')
        .map(([, d]) => [d.toolUseId, d.taskId, d.taskType])
    ).toEqual([
      ['call_1', 'call_1', 'self'],
      ['call_2', 'call_2', 'subagent'],
      ['call_2', b, 'subagent']
    ])
    expect(deliver).toHaveBeenCalledExactlyOnceWith('call_2')
    seen(a, 'send_message', { Recipient: root, Message: 'draft' })
    seen(a, 'send_message', { Recipient: root, Message: 'report A' })
    seen(a, 'send_message', { Recipient: b, Message: 'not for root' })
    stop(a, false)
    stop(root)
    await vi.advanceTimersByTimeAsync(0)
    expect(tracker.agentFor(a)).toEqual({ agentId: a, label: 'One', subagentType: 'self' })
    expect(emit).toHaveBeenCalledWith(
      'session:task-progress',
      expect.objectContaining({
        toolUseId: 'call_1',
        lastToolName: 'send_message',
        usage: expect.objectContaining({ toolUses: 3 })
      })
    )
    expect(emit.mock.calls.filter(([ch]) => ch === 'session:task-notification')).toHaveLength(0)
    stop(a)
    stop(a)
    tracker.endTurn() // rejected B: no Stop, no report
    expect(
      emit.mock.calls
        .filter(([ch]) => ch === 'session:task-notification')
        .map(([, d]) => [d.taskId, d.status, d.summary])
    ).toEqual([
      [a, 'completed', 'report A'],
      [b, 'completed', '']
    ])
  })
  it('retries a missing inbox for one second; a Stop can precede the link', async () => {
    let landed = false
    const { tracker, emit, log, seen, stop } = harness(async () => (landed ? 'call_exact' : null))
    tracker.spawn('call_old')
    tracker.spawn('call_exact')
    seen(a, 'send_message', { Recipient: root, Message: 'done' })
    stop(a)
    await vi.advanceTimersByTimeAsync(925)
    expect(emit.mock.calls).toHaveLength(2)
    landed = true
    await vi.advanceTimersByTimeAsync(50)
    expect(emit).toHaveBeenLastCalledWith(
      'session:task-notification',
      expect.objectContaining({ toolUseId: 'call_exact', summary: 'done' })
    )
    expect(log).not.toHaveBeenCalled()
  })
  it('a missing inbox falls back to FIFO after 1s (parent metadata identifies only a parent); a known other parent does not guess', async () => {
    const { tracker, log, seen } = harness()
    tracker.spawn('call_1', { Role: 'One' })
    tracker.spawn('call_2')
    tracker.onMcpMeta({
      'antigravity.google/conversation_id': a,
      'antigravity.google/parent_conversation_id': root
    })
    tracker.onMcpMeta({
      'antigravity.google/conversation_id': b,
      'antigravity.google/parent_conversation_id': a
    })
    seen(a)
    seen(b)
    await vi.advanceTimersByTimeAsync(999)
    expect(tracker.agentFor(a)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(tracker.agentFor(a)?.label).toBe('One')
    expect(tracker.agentFor(b)).toBeUndefined()
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('FIFO'))
  })
  it('without parent metadata, guesses by FIFO; a conflicting inbox never guesses', async () => {
    const { tracker, seen, log } = harness(async (child) => (child === b ? 'call_elsewhere' : null))
    tracker.spawn('call_1', { Role: 'first' })
    seen(b)
    seen(a)
    await vi.advanceTimersByTimeAsync(1100)
    expect(tracker.agentFor(b)).toBeUndefined()
    expect(tracker.agentFor(a)?.label).toBe('first')
    expect(log).toHaveBeenCalledTimes(1)
  })
  it('process end stops all open tasks once; no pending read, late hook, or late ACP update revives one', async () => {
    let resolve!: (id: string) => void
    const { tracker, emit, seen, stop } = harness(
      () =>
        new Promise((r) => {
          resolve = r
        })
    )
    tracker.spawn('call_1')
    tracker.spawn('call_2')
    seen(a)
    tracker.stop()
    tracker.endTurn()
    expect(emit.mock.calls.slice(-2).map(([ch, d]) => [ch, d.toolUseId, d.status])).toEqual([
      ['session:task-notification', 'call_1', 'stopped'],
      ['session:task-notification', 'call_2', 'stopped']
    ])
    emit.mockClear()
    resolve('call_1')
    seen(b)
    stop(a)
    tracker.spawn('call_1')
    tracker.stop()
    await vi.advanceTimersByTimeAsync(2000)
    expect(emit).not.toHaveBeenCalled()
    expect(tracker.agentFor(a)).toBeUndefined()
    expect(harness().tracker.agentFor(a)).toBeUndefined() // a resume starts fresh
  })
})
