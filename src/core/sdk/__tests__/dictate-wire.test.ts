/**
 * @vitest-environment node
 *
 * What the wire log keeps of `dictate` (ADR-127): no audio request or answer
 * one by one (a count instead), and no transcript.
 */
import { describe, expect, it } from 'vitest'
import { DictateWireTap } from '../dictate-wire'
import type { JsonLine } from '../protocol'

const request = (id: string, op: string, extra: Record<string, unknown> = {}): JsonLine => ({
  type: 'control_request',
  request_id: id,
  request: { subtype: 'dictate', op, ...extra }
})
const answer = (id: string, response: Record<string, unknown>): JsonLine => ({
  type: 'control_response',
  response: { subtype: 'success', request_id: id, response }
})

describe('DictateWireTap', () => {
  it('collapses a capture’s audio into one count before its next op, keeping no audio', () => {
    const tap = new DictateWireTap()
    const kept: JsonLine[] = []
    const out = (frame: JsonLine): void => void kept.push(...tap.outbound(frame))
    const inn = (line: JsonLine): void => {
      const k = tap.inbound(line)
      if (k) kept.push(k)
    }
    out(request('s', 'start', { language: 'en' }))
    inn(answer('s', { status: 'ok', text: '' }))
    for (const id of ['a1', 'a2', 'a3']) {
      out(request(id, 'audio', { pcm: 'U0VDUkVU' }))
      inn(answer(id, { status: 'ok', text: 'secret words', interim: 'more' }))
    }
    out(request('t', 'stop'))
    inn(answer('t', { status: 'ok', text: 'secret words.', done: true }))

    expect(kept).toEqual([
      request('s', 'start', { language: 'en' }),
      answer('s', { status: 'ok', text: '[0 chars]' }),
      { type: 'dictate_audio', count: 3 },
      request('t', 'stop'),
      answer('t', { status: 'ok', text: '[13 chars]', done: true })
    ])
    expect(JSON.stringify(kept)).not.toContain('U0VDUkVU')
    expect(JSON.stringify(kept)).not.toContain('secret')
  })

  it('passes every other frame through untouched', () => {
    const tap = new DictateWireTap()
    const other: JsonLine = {
      type: 'control_request',
      request_id: 'x',
      request: { subtype: 'interrupt' }
    }
    const reply = answer('x', { text: 'not dictation' })
    expect(tap.outbound(other)).toEqual([other])
    expect(tap.inbound(reply)).toBe(reply)
    expect(tap.inbound({ type: 'assistant' })).toEqual({ type: 'assistant' })
  })
})
