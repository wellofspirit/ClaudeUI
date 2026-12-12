/**
 * @vitest-environment node
 *
 * Claude Code's cloud dictation as a voice transport (ADR-127): the state
 * machine, the one-request-in-flight audio pump and its chunk cap, cumulative
 * interims, a final always before `idle`, every way a capture ends early, and
 * the fallback to on-device. The channel is a fake whose every request the
 * test answers by hand.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import {
  DICTATE_AUDIO_TIMEOUT_MS,
  DICTATE_LIMIT_MESSAGE,
  DICTATE_MAX_CHUNK_BYTES,
  DICTATE_START_TIMEOUT_MS,
  DICTATE_STOPPED_MESSAGE,
  DictateVoiceClient,
  dictateUnavailableMessage,
  isUnsupportedDictate
} from '../dictate-voice-client'
import {
  VOICE_NO_AUDIO_MESSAGE,
  VOICE_NO_SPEECH_MESSAGE,
  finalizeTimeoutMs
} from '../voice-stream-client'
import { ControlRequestError } from '../../sdk/control'
import type { DictateReply, DictateRequest } from '../../sdk/types'

interface Call {
  req: DictateRequest
  timeoutMs: number
  answer(reply: Partial<DictateReply>): Promise<void>
  fail(err: Error): Promise<void>
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

function harness() {
  const calls: Call[] = []
  const events: unknown[][] = []
  const fallbacks: Array<{ buffered: Buffer[]; stopped: boolean }> = []
  const channel = {
    request: (req: DictateRequest, timeoutMs: number): Promise<DictateReply> =>
      new Promise((resolve, reject) => {
        calls.push({
          req,
          timeoutMs,
          answer: async (reply) => {
            resolve({ status: 'ok', text: '', ...reply })
            await tick()
          },
          fail: async (err) => {
            reject(err)
            await tick()
          }
        })
      })
  }
  const client = new DictateVoiceClient(
    channel,
    {
      state: (s) => events.push(['state', s]),
      transcript: (text, isFinal) => events.push(['transcript', text, isFinal]),
      error: (message, tone) => events.push(['error', message, tone])
    },
    'TestVoice',
    (buffered, stopped) => fallbacks.push({ buffered, stopped })
  )
  const ops = (): unknown[] => calls.map((c) => c.req.op)
  const last = (): Call => calls[calls.length - 1]
  const pcmOf = (call: Call): Buffer => Buffer.from((call.req as { pcm: string }).pcm, 'base64')
  return { client, calls, events, fallbacks, ops, last, pcmOf }
}

/** `bytes` of 16 kHz i16LE audio; `level` > 0 is speech-loud. */
function pcm(bytes: number, level = 0): Buffer {
  const b = Buffer.alloc(bytes)
  for (let i = 0; i + 1 < bytes; i += 2) b.writeInt16LE(level, i)
  return b
}

async function started(h: ReturnType<typeof harness>): Promise<void> {
  await h.client.startRecording('en')
  await h.calls[0].answer({ status: 'ok' })
}

describe('DictateVoiceClient: start', () => {
  it('asks for a ten-minute capture in the language, then records', async () => {
    const h = harness()
    await h.client.startRecording('fr')
    expect(h.calls[0].req).toEqual({ op: 'start', language: 'fr', max_seconds: 600 })
    expect(h.calls[0].timeoutMs).toBe(DICTATE_START_TIMEOUT_MS)
    expect(h.events).toEqual([['state', 'connecting']])
    await h.calls[0].answer({ status: 'ok' })
    expect(h.events).toEqual([
      ['state', 'connecting'],
      ['state', 'recording']
    ])
  })

  it('buffers audio until the start answers, then sends it in one request', async () => {
    const h = harness()
    await h.client.startRecording('en', [pcm(100)])
    h.client.feed(pcm(200))
    expect(h.ops()).toEqual(['start'])
    await h.calls[0].answer({ status: 'ok' })
    expect(h.ops()).toEqual(['start', 'audio'])
    expect(h.pcmOf(h.last()).length).toBe(300)
    expect(h.last().timeoutMs).toBe(DICTATE_AUDIO_TIMEOUT_MS)
  })

  it.each([
    ['not_signed_in', 'Sign in to Claude to use cloud voice'],
    ['policy', 'Your organization has turned voice off'],
    ['connection_failed', 'Could not reach the voice service'],
    ['started_by_session', 'Voice is unavailable (started_by_session)']
  ])('ends a start refused as %s with its message', async (reason, message) => {
    const h = harness()
    await h.client.startRecording('en')
    await h.calls[0].answer({ status: 'unavailable', reason })
    expect(h.events).toEqual([
      ['state', 'connecting'],
      ['error', message, 'warn'],
      ['state', 'idle']
    ])
    expect(h.fallbacks).toEqual([])
    expect(dictateUnavailableMessage(reason)).toBe(message)
  })

  it.each(['provider', 'nonessential_traffic', 'not_available_here'])(
    'hands a start refused as %s to the fallback with the audio so far, silently',
    async (reason) => {
      const h = harness()
      await h.client.startRecording('en', [pcm(10)])
      h.client.feed(pcm(20))
      await h.calls[0].answer({ status: 'unavailable', reason })
      expect(h.fallbacks).toHaveLength(1)
      expect(Buffer.concat(h.fallbacks[0].buffered).length).toBe(30)
      expect(h.fallbacks[0].stopped).toBe(false)
      expect(h.events).toEqual([['state', 'connecting']])
      expect(h.client.currentState()).toBe('idle')
    }
  )

  it('falls back on a binary without the patch, by error code or by message', async () => {
    for (const err of [
      new ControlRequestError('whatever', 'unsupported_request'),
      new Error('Unsupported control request subtype: dictate')
    ]) {
      const h = harness()
      await h.client.startRecording('en')
      await h.client.stopRecording()
      await h.calls[0].fail(err)
      expect(h.fallbacks).toEqual([{ buffered: [], stopped: true }])
      expect(isUnsupportedDictate(err)).toBe(true)
    }
    expect(isUnsupportedDictate(new ControlRequestError('x', 'other'))).toBe(false)
  })

  it('ends a start that fails otherwise with a retry hint', async () => {
    const h = harness()
    await h.client.startRecording('en')
    await h.calls[0].fail(new Error('control_request dictate timed out'))
    expect(h.events.slice(1)).toEqual([
      ['error', 'Voice transcription didn’t start — try again', 'warn'],
      ['state', 'idle']
    ])
  })
})

describe('DictateVoiceClient: audio', () => {
  it('keeps one audio request in flight, sending what arrived meanwhile together', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(10))
    h.client.feed(pcm(20))
    h.client.feed(pcm(30))
    expect(h.ops()).toEqual(['start', 'audio'])
    expect(h.pcmOf(h.last()).length).toBe(10)
    await h.last().answer({})
    expect(h.ops()).toEqual(['start', 'audio', 'audio'])
    expect(h.pcmOf(h.last()).length).toBe(50)
  })

  it('never sends more than 64,000 bytes in one request', async () => {
    const h = harness()
    await h.client.startRecording('en', [pcm(50_000), pcm(50_000), pcm(30_000)])
    await h.calls[0].answer({ status: 'ok' })
    const sizes: number[] = []
    while (h.last().req.op === 'audio') {
      sizes.push(h.pcmOf(h.last()).length)
      const before = h.calls.length
      await h.last().answer({})
      if (h.calls.length === before) break
    }
    expect(sizes).toEqual([DICTATE_MAX_CHUNK_BYTES, DICTATE_MAX_CHUNK_BYTES, 2_000])
  })

  it('emits the transcript so far as a cumulative interim, only when it changed', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(10))
    await h.last().answer({ text: '', interim: 'hel' })
    h.client.feed(pcm(10))
    await h.last().answer({ text: 'Hello', interim: 'wor' })
    h.client.feed(pcm(10))
    await h.last().answer({ text: 'Hello', interim: 'wor' })
    h.client.feed(pcm(10))
    await h.last().answer({ text: 'Hello world.', interim: '' })
    expect(h.events.filter((e) => e[0] === 'transcript')).toEqual([
      ['transcript', 'hel', false],
      ['transcript', 'Hello wor', false],
      ['transcript', 'Hello world.', false]
    ])
  })

  it('a timed-out or failed audio request ends the capture with the text so far, then says why', async () => {
    for (const err of [new Error('timed out after 10000ms'), new Error('cli.js exited')]) {
      const h = harness()
      await started(h)
      h.client.feed(pcm(10))
      await h.last().answer({ text: 'Hello', interim: 'there' })
      h.client.feed(pcm(10))
      await h.last().fail(err)
      expect(h.events.slice(-3)).toEqual([
        ['transcript', 'Hello there', true],
        ['error', DICTATE_STOPPED_MESSAGE, 'warn'],
        ['state', 'idle']
      ])
      // cli.js's slot is released, best effort.
      expect(h.last().req).toEqual({ op: 'cancel' })
      // Nothing more is accepted.
      h.client.feed(pcm(10))
      expect(h.last().req).toEqual({ op: 'cancel' })
    }
  })

  it('an audio answer that the capture is gone ends it the same way', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(10))
    await h.last().answer({ status: 'unavailable', reason: 'not_started', text: '' })
    expect(h.events.slice(-2)).toEqual([
      ['error', DICTATE_STOPPED_MESSAGE, 'warn'],
      ['state', 'idle']
    ])
  })

  it('cli.js ending the capture itself (its limit) gives the final, the notice, then idle', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(10))
    await h.last().answer({ text: 'A long thought.', interim: '', done: true })
    expect(h.events.slice(-4)).toEqual([
      ['transcript', 'A long thought.', false],
      ['transcript', 'A long thought.', true],
      ['error', DICTATE_LIMIT_MESSAGE, 'info'],
      ['state', 'idle']
    ])
    expect(h.ops()).not.toContain('cancel')
  })
})

describe('DictateVoiceClient: stop', () => {
  it('finalizes: processing, the final transcript, then idle', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(64_000))
    await h.last().answer({ text: 'Hello', interim: 'wor' })
    await h.client.stopRecording()
    expect(h.last().req).toEqual({ op: 'stop' })
    expect(h.last().timeoutMs).toBe(finalizeTimeoutMs(64_000))
    await h.last().answer({ text: 'Hello world.', done: true })
    expect(h.events.slice(-3)).toEqual([
      ['state', 'processing'],
      ['transcript', 'Hello world.', true],
      ['state', 'idle']
    ])
  })

  it('waits for the audio in flight and sends the rest before stopping', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(10))
    h.client.feed(pcm(20))
    await h.client.stopRecording()
    // Released: nothing more is taken.
    h.client.feed(pcm(40))
    expect(h.ops()).toEqual(['start', 'audio'])
    await h.last().answer({})
    expect(h.ops()).toEqual(['start', 'audio', 'audio'])
    expect(h.pcmOf(h.last()).length).toBe(20)
    await h.last().answer({})
    expect(h.ops()).toEqual(['start', 'audio', 'audio', 'stop'])
  })

  it('drains a release before the start answered: the audio, then stop, never `recording`', async () => {
    const h = harness()
    await h.client.startRecording('en', [pcm(10)])
    await h.client.stopRecording()
    await h.calls[0].answer({ status: 'ok' })
    expect(h.ops()).toEqual(['start', 'audio'])
    await h.last().answer({ text: 'Quick.' })
    expect(h.ops()).toEqual(['start', 'audio', 'stop'])
    await h.last().answer({ text: 'Quick.' })
    expect(h.events.map((e) => e[1])).not.toContain('recording')
    expect(h.events.slice(-2)).toEqual([
      ['transcript', 'Quick.', true],
      ['state', 'idle']
    ])
  })

  it.each([
    ['speech-loud', 3000, VOICE_NO_SPEECH_MESSAGE, 'info'],
    ['silent', 0, VOICE_NO_AUDIO_MESSAGE, 'warn']
  ] as const)('says why a %s capture produced nothing', async (_label, level, message, tone) => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(64_000, level))
    await h.last().answer({})
    h.client.feed(pcm(64_000, level))
    await h.last().answer({})
    await h.client.stopRecording()
    await h.last().answer({ text: '' })
    expect(h.events.slice(-2)).toEqual([
      ['error', message, tone],
      ['state', 'idle']
    ])
  })

  it('keeps the words so far when the stop fails or answers unavailable', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(10))
    await h.last().answer({ text: 'Almost', interim: 'done' })
    await h.client.stopRecording()
    await h.last().fail(new Error('timed out'))
    expect(h.events.slice(-3)).toEqual([
      ['transcript', 'Almost done', true],
      ['error', DICTATE_STOPPED_MESSAGE, 'warn'],
      ['state', 'idle']
    ])

    const u = harness()
    await started(u)
    u.client.feed(pcm(10))
    await u.last().answer({ text: 'Half' })
    await u.client.stopRecording()
    await u.last().answer({ status: 'unavailable', reason: 'connection_failed', text: 'Half a' })
    expect(u.events.slice(-3)).toEqual([
      ['transcript', 'Half a', true],
      ['error', 'Could not reach the voice service', 'warn'],
      ['state', 'idle']
    ])
  })
})

describe('DictateVoiceClient: teardown', () => {
  it('destroy cancels an open capture and ignores its late answers', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(10))
    h.client.destroy()
    expect(h.last().req).toEqual({ op: 'cancel' })
    expect(h.events.at(-1)).toEqual(['state', 'idle'])
    const before = h.events.length
    await h.calls[1].answer({ text: 'late' })
    expect(h.events).toHaveLength(before)
  })

  it('a destroy while the start is in flight cancels the slot the start then opens', async () => {
    const h = harness()
    await h.client.startRecording('en')
    h.client.destroy()
    expect(h.ops()).toEqual(['start'])
    await h.calls[0].answer({ status: 'ok' })
    expect(h.ops()).toEqual(['start', 'cancel'])
    expect(h.events).toEqual([
      ['state', 'connecting'],
      ['state', 'idle']
    ])
  })

  it('abandon keeps the words so far, says why, and awaits the cancel', async () => {
    const h = harness()
    await started(h)
    h.client.feed(pcm(10))
    await h.last().answer({ text: 'Mine', interim: 'so far' })
    const done = h.client.abandon('Voice moved to another window')
    expect(h.events.slice(-3)).toEqual([
      ['transcript', 'Mine so far', true],
      ['error', 'Voice moved to another window', 'info'],
      ['state', 'idle']
    ])
    let settled = false
    void done.then(() => (settled = true))
    await tick()
    expect(settled).toBe(false)
    await h.last().answer({ done: true })
    await done
  })

  it('whenIdle and isEnding follow a release to its end', async () => {
    const h = harness()
    await started(h)
    expect(h.client.isEnding()).toBe(false)
    await h.client.stopRecording()
    expect(h.client.isEnding()).toBe(true)
    const idle = h.client.whenIdle()
    await h.last().answer({ text: '' })
    await idle
    expect(h.client.isEnding()).toBe(false)
  })
})
