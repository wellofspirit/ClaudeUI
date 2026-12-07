import { afterAll, describe, expect, it } from 'vitest'
import { AgyGate } from '../../core/antigravity/agy-gate'
import { readAgyChildInvokeId } from '../../core/antigravity/agy-brain'
import { agyDataDirs } from '../../core/antigravity/agy-data-dirs'
import { LiveCase, skipAgy, turnMs } from './agy-live-fixture'

describe.skipIf(skipAgy)('subagent lifecycle — real agy', () => {
  let c: LiveCase
  afterAll(() => c?.close())
  it(
    'links the root invoke to its child and completes the task on the fully idle child Stop',
    async () => {
      c = new LiveCase('subagent')
      const completedAtStop: string[] = []
      const s = c.open('default', {
        createGate: (opts) =>
          new AgyGate({
            ...opts,
            onRecord(event, payload) {
              const mark = c.at()
              opts.onRecord?.(event, payload)
              if (
                event === 'Stop' &&
                payload.fullyIdle === true &&
                payload.conversationId !== payload.rootConversationId &&
                c
                  .data('session:task-notification', mark)
                  .some((n) => n.status === 'completed' && n.taskId === payload.conversationId)
              )
                completedAtStop.push(String(payload.conversationId))
            }
          })
      })
      const start = await c.turn(
        s,
        'Use invoke_subagent once (self). Have the child send_message to you saying kiwi, then stop. Wait for the child.',
        (card) => (card.toolName === 'invoke_subagent' ? 'allow' : 'deny')
      )
      const starts = c.data('session:task-started', start)
      const first = starts.find((t) => t.taskId === t.toolUseId)
      expect(first).toBeDefined()
      const link = starts.find((t) => t.toolUseId === first!.toolUseId && t.taskId !== t.toolUseId)
      expect(link?.taskId).toMatch(/^[0-9a-f-]{36}$/)
      expect(
        await readAgyChildInvokeId(agyDataDirs(c.geminiDir), s.getSessionId()!, link!.taskId)
      ).toBe(first!.toolUseId)
      expect(completedAtStop).toEqual([link!.taskId])
    },
    turnMs + 30_000
  )
})
