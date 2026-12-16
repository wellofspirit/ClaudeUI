/**
 * @vitest-environment node
 *
 * The `from` key on a session message's note: the auto-mode judge reads it to tell the author of a
 * started session's brief from every other sender. Set for a ClaudeUI session's message only, on
 * every engine's live path and on reload.
 */
import { describe, it, expect } from 'vitest'
import { sessionMessageNote, wrappedUserRowAsNote } from '../agent-note'
import { piCustomMessageToChat } from '../../pi/pi-custom-message'
import { PI_AGENT_MESSAGE_CUSTOM_TYPE } from '../../pi/pi-delivery'
import { buildSessionMessageWrapper } from '../../../shared/session-message-wrapper'
import { MEDIA_JOB_KEY_PREFIX } from '../../../shared/media-generation'
import type { ChatMessage } from '../../../shared/types'

function fromOf(message: ChatMessage | null): string | undefined {
  const block = message?.content[0]
  if (block?.type !== 'context_note') throw new Error('not a note')
  return block.from
}

const note = (fromKey: string | undefined, native?: boolean): ChatMessage =>
  sessionMessageNote({
    id: 'n',
    fromTitle: 'x',
    ...(fromKey === undefined ? {} : { fromKey }),
    ...(native ? { native } : {}),
    text: 'GO',
    timestamp: 1
  })

describe('sessionMessageNote `from`', () => {
  it('names a ClaudeUI session sender', () => {
    expect(fromOf(note('s-abc234'))).toBe('s-abc234')
  })

  it('is absent for an X-Agent report or message, a media job, a native peer and a missing key', () => {
    expect(fromOf(note('x-agent:s-abc234'))).toBeUndefined()
    expect(fromOf(note('x-agent-message:s-abc234'))).toBeUndefined()
    expect(fromOf(note(`${MEDIA_JOB_KEY_PREFIX}j1`))).toBeUndefined()
    expect(fromOf(note('s-abc234', true))).toBeUndefined()
    expect(fromOf(note(undefined))).toBeUndefined()
    expect(fromOf(note(''))).toBeUndefined()
  })

  it('is the same on the opencode reload path (a wrapped user row)', () => {
    const text = buildSessionMessageWrapper({ key: 's-abc234', title: 'Triage' }, 'GO')
    const row: ChatMessage = {
      id: 'u1',
      role: 'user',
      content: [{ type: 'text', text }],
      timestamp: 1
    }
    expect(fromOf(wrappedUserRowAsNote(row))).toBe('s-abc234')
  })

  it('is the same on the pi path, live and read back', () => {
    const wrapper = buildSessionMessageWrapper({ key: 's-abc234', title: 'Triage' }, 'GO')
    const row = piCustomMessageToChat({
      id: 'p1',
      customType: PI_AGENT_MESSAGE_CUSTOM_TYPE,
      content: wrapper,
      display: true,
      details: {
        v: 1,
        kind: 'session-message',
        deliveryId: 'd1',
        from: 'Triage',
        fromId: 's-abc234'
      },
      timestamp: 1
    } as never)
    expect(fromOf(row)).toBe('s-abc234')
  })
})
