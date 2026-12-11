/**
 * Fixture-driven tests for mapPiEvent — the pure pi RPC event → MapperOutput[] mapper.
 */
import { describe, it, expect, vi } from 'vitest'
import {
  mapPiEvent,
  createPiMapperState,
  buildPiChatMessage,
  finishPiMessage
} from '../event-mapper'
import type { PiMapperState } from '../event-mapper'
import type {
  PiAssistantMessage,
  PiAssistantMessageEvent,
  PiEvent,
  PiToolResultMessage,
  PiUserMessage
} from '../pi-protocol'
import { blobRefOf } from '../../../test/helpers/blob-refs'

function assistantMsg(overrides: Partial<PiAssistantMessage> = {}): PiAssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 }
    },
    stopReason: 'stop',
    timestamp: 1000,
    ...overrides
  }
}

function userMsg(overrides: Partial<PiUserMessage> = {}): PiUserMessage {
  return { role: 'user', content: 'hello', timestamp: 1000, ...overrides }
}

function toolResultMsg(overrides: Partial<PiToolResultMessage> = {}): PiToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: 'call_1',
    toolName: 'bash',
    content: [{ type: 'text', text: 'ok' }],
    isError: false,
    timestamp: 1000,
    ...overrides
  }
}

/**
 * A pi 0.84.x `message_update` — deltas only. The pre-0.84 cumulative `message`
 * field and `assistantMessageEvent.partial` are GONE from the wire (rpc.md:
 * "intentionally omits"), so no fixture here may carry them. The top-level
 * `usage` is cumulative-for-the-in-flight-message and reads all zeros against
 * providers that don't report mid-stream (openai-codex) — the mapper ignores it.
 */
function messageUpdate(assistantMessageEvent: PiAssistantMessageEvent): PiEvent {
  return {
    type: 'message_update',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    assistantMessageEvent
  }
}

describe('mapPiEvent — message_start', () => {
  it('assistant role: mints a messageId in state, emits ignore', () => {
    const state = createPiMapperState()
    const out = mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    expect(out).toEqual([{ kind: 'ignore' }])
    expect(state.currentMessageId).toBeTruthy()
  })

  it('user role: ignored, no state mutation', () => {
    const state = createPiMapperState()
    const out = mapPiEvent({ type: 'message_start', message: userMsg() }, state)
    expect(out).toEqual([{ kind: 'ignore' }])
    expect(state.currentMessageId).toBeNull()
  })
})

describe('mapPiEvent — full happy turn', () => {
  it('start → text deltas → toolcall_end interim upsert → message_end w/ usage → toolResult → agent_settled', () => {
    const state = createPiMapperState()
    state.sessionId = 'sess-1'

    // 1. message_start
    let out = mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    expect(out).toEqual([{ kind: 'ignore' }])
    const messageId = state.currentMessageId!
    expect(messageId).toBeTruthy()

    // 2. text deltas, then the text_end that seals block 0
    out = mapPiEvent(messageUpdate({ type: 'text_start', contentIndex: 0 }), state)
    expect(out).toEqual([{ kind: 'ignore' }])

    out = mapPiEvent(messageUpdate({ type: 'text_delta', contentIndex: 0, delta: 'Hel' }), state)
    expect(out).toEqual([
      {
        kind: 'item_open',
        target: { messageId, blockIndex: 0, kind: 'text' },
        message: expect.objectContaining({ id: messageId, content: [{ type: 'text', text: '' }] })
      },
      expect.objectContaining({
        kind: 'item_delta',
        target: { messageId, blockIndex: 0, kind: 'text' },
        chunk: 'Hel'
      })
    ])

    out = mapPiEvent(messageUpdate({ type: 'text_delta', contentIndex: 0, delta: 'lo' }), state)
    expect(out).toEqual([
      expect.objectContaining({
        kind: 'item_delta',
        target: { messageId, blockIndex: 0, kind: 'text' },
        chunk: 'lo'
      })
    ])

    out = mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'Hello' }), state)
    expect(out).toEqual([
      {
        kind: 'item_seal',
        target: { messageId, blockIndex: 0, kind: 'text' },
        message: expect.objectContaining({
          id: messageId,
          content: [{ type: 'text', text: 'Hello' }]
        })
      }
    ])

    // 3. toolcall_end — interim upsert assembled from the accumulated blocks
    out = mapPiEvent(
      messageUpdate({
        type: 'toolcall_end',
        contentIndex: 1,
        toolCall: { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } }
      }),
      state
    )
    expect(out).toHaveLength(1)
    expect(out[0].kind).toBe('message')
    if (out[0].kind === 'message') {
      expect(out[0].message.id).toBe(messageId)
      expect(out[0].message.content).toEqual([
        { type: 'text', text: 'Hello' },
        { type: 'tool_use', toolUseId: 'call_1', toolName: 'bash', toolInput: { command: 'ls' } }
      ])
    }

    // 4. message_end (assistant) — final message + usage, clears state.currentMessageId
    const finalAssistant = assistantMsg({
      content: [
        { type: 'text', text: 'Hello' },
        { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } }
      ],
      stopReason: 'toolUse'
    })
    out = mapPiEvent({ type: 'message_end', message: finalAssistant }, state)
    expect(out).toHaveLength(2)
    expect(out[0]).toEqual({
      kind: 'item_seal',
      message: {
        id: messageId,
        role: 'assistant',
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'tool_use', toolUseId: 'call_1', toolName: 'bash', toolInput: { command: 'ls' } }
        ],
        timestamp: expect.any(Number),
        model: 'anthropic/claude-sonnet-4-6'
      }
    })
    expect(out[1]).toEqual({
      kind: 'usage',
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      // pi's `usage.cost` verbatim (the cost rule reads its components and
      // `totalFromProvider`; the ledger reads `total`).
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
      messageId
    })
    expect(state.currentMessageId).toBeNull()
    expect(state.totalCostUsd).toBeCloseTo(0.003)

    // 5. message_end (toolResult)
    out = mapPiEvent({ type: 'message_end', message: toolResultMsg() }, state)
    expect(out).toEqual([
      { kind: 'tool_result', toolUseId: 'call_1', result: 'ok', isError: false }
    ])

    // 6. agent_settled — reports the accumulated cost + sessionId
    out = mapPiEvent({ type: 'agent_settled' }, state)
    expect(out).toHaveLength(1)
    expect(out[0].kind).toBe('result')
    if (out[0].kind === 'result') {
      expect(out[0].totalCostUsd).toBeCloseTo(0.003)
      expect(out[0].sessionId).toBe('sess-1')
      expect(out[0].durationMs).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('mapPiEvent — thinking deltas', () => {
  it('thinking_delta opens and appends to its addressed block', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const messageId = state.currentMessageId!
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    const out = mapPiEvent(
      messageUpdate({ type: 'thinking_delta', contentIndex: 0, delta: 'pondering' }),
      state
    )
    now.mockRestore()
    expect(out).toEqual([
      {
        kind: 'item_open',
        target: { messageId, blockIndex: 0, kind: 'thinking' },
        // The thought's own start clock — the renderer's live timer reads it
        // instead of the message timestamp.
        startedAt: 1_700_000_000_000,
        message: expect.objectContaining({
          id: messageId,
          content: [{ type: 'thinking', text: '' }]
        })
      },
      expect.objectContaining({
        kind: 'item_delta',
        target: { messageId, blockIndex: 0, kind: 'thinking' },
        chunk: 'pondering'
      })
    ])
  })
})

describe('mapPiEvent — item lifecycle termination', () => {
  it('retains a received partial when the process ends before message_end', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const messageId = state.currentMessageId!
    mapPiEvent(messageUpdate({ type: 'text_delta', contentIndex: 0, delta: 'partial' }), state)

    expect(finishPiMessage(state)).toEqual([
      {
        kind: 'item_seal',
        message: expect.objectContaining({
          id: messageId,
          content: [{ type: 'text', text: 'partial' }]
        })
      }
    ])
    expect(finishPiMessage(state)).toEqual([])
  })

  it('finalizes an active thinking clock when the process ends', () => {
    vi.useFakeTimers()
    try {
      const state = createPiMapperState()
      mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
      vi.setSystemTime(1_000)
      mapPiEvent(
        messageUpdate({ type: 'thinking_delta', contentIndex: 0, delta: 'partial thought' }),
        state
      )
      vi.setSystemTime(2_250)

      const [sealed] = finishPiMessage(state)
      expect(sealed).toMatchObject({
        kind: 'item_seal',
        message: {
          content: [{ type: 'thinking', text: 'partial thought', durationMs: 1250 }]
        }
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores a late delta after message_end instead of minting a new row', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    mapPiEvent({ type: 'message_end', message: assistantMsg({ content: [] }) }, state)

    expect(
      mapPiEvent(messageUpdate({ type: 'text_delta', contentIndex: 0, delta: 'late' }), state)
    ).toEqual([{ kind: 'ignore' }])
    expect(state.currentMessageId).toBeNull()
  })

  it('ignores a duplicate assistant message_end without double-counting usage', () => {
    const state = createPiMapperState()
    const final = assistantMsg({ content: [{ type: 'text', text: 'done' }] })
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    mapPiEvent({ type: 'message_end', message: final }, state)
    const cost = state.totalCostUsd

    expect(mapPiEvent({ type: 'message_end', message: final }, state)).toEqual([{ kind: 'ignore' }])
    expect(state.totalCostUsd).toBe(cost)
  })

  it('keeps a text block after empty native thinking in its stable native slot', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const messageId = state.currentMessageId!
    mapPiEvent(messageUpdate({ type: 'thinking_start', contentIndex: 0 }), state)

    const outputs = mapPiEvent(
      messageUpdate({ type: 'text_delta', contentIndex: 1, delta: 'answer' }),
      state
    )
    expect(outputs.map((output) => output.kind)).toEqual(['item_open', 'item_delta'])
    expect(outputs[0]).toMatchObject({
      target: { messageId, blockIndex: 1, kind: 'text' },
      message: {
        content: [
          { type: 'thinking', text: '' },
          { type: 'text', text: '' }
        ]
      }
    })
    expect(
      mapPiEvent(messageUpdate({ type: 'thinking_end', contentIndex: 0, content: '' }), state)
    ).toEqual([{ kind: 'ignore' }])
  })

  it('uses toolcall_start to stabilize the following text slot before arguments finish', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const messageId = state.currentMessageId!
    mapPiEvent(
      messageUpdate({ type: 'toolcall_start', contentIndex: 0, id: 'call', toolName: 'read' }),
      state
    )

    const outputs = mapPiEvent(
      messageUpdate({ type: 'text_delta', contentIndex: 1, delta: 'after tool' }),
      state
    )
    expect(outputs[0]).toMatchObject({
      kind: 'item_open',
      target: { messageId, blockIndex: 1, kind: 'text' },
      message: {
        content: [
          { type: 'tool_use', toolUseId: 'call', toolName: 'read' },
          { type: 'text', text: '' }
        ]
      }
    })
  })

  it('does not reopen a block on a duplicate end notification', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    mapPiEvent(messageUpdate({ type: 'text_start', contentIndex: 0 }), state)
    const first = mapPiEvent(
      messageUpdate({ type: 'text_end', contentIndex: 0, content: 'done' }),
      state
    )
    expect(first.map((output) => output.kind)).toEqual(['item_open', 'item_seal'])
    expect(
      mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'done' }), state)
    ).toEqual([{ kind: 'ignore' }])
  })
})

describe('mapPiEvent — abort', () => {
  it('stopReason aborted still emits the message (partial content is real) + a settled result follows', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const messageId = state.currentMessageId!

    const aborted = assistantMsg({
      content: [{ type: 'text', text: 'partial output' }],
      stopReason: 'aborted'
    })
    const out = mapPiEvent({ type: 'message_end', message: aborted }, state)
    expect(out[0]).toEqual({
      kind: 'item_seal',
      message: {
        id: messageId,
        role: 'assistant',
        content: [{ type: 'text', text: 'partial output' }],
        timestamp: expect.any(Number),
        model: 'anthropic/claude-sonnet-4-6'
      }
    })
    expect(out[1].kind).toBe('usage')

    const settled = mapPiEvent({ type: 'agent_settled' }, state)
    expect(settled[0].kind).toBe('result')
  })
})

describe('mapPiEvent — empty assistant message (M-PI4 fork-anchor parity)', () => {
  it('does NOT emit a message for an empty-content assistant message_end (instant Esc-abort)', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)

    // Instant abort: the turn ends before any content was produced.
    const empty = assistantMsg({ content: [], stopReason: 'aborted' })
    const out = mapPiEvent({ type: 'message_end', message: empty }, state)

    // Pre-fix this emitted a {kind:'message'} with empty content, which the
    // persisted converter drops — skewing every later position-based fork.
    expect(out.some((o) => o.kind === 'message')).toBe(false)
    // Usage is still surfaced (cost accounting must not be lost).
    expect(out.some((o) => o.kind === 'usage')).toBe(true)
  })

  it('still emits a message when the aborted turn has partial content', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({ content: [{ type: 'text', text: 'hi' }], stopReason: 'aborted' })
      },
      state
    )
    expect(out.some((o) => o.kind === 'item_seal')).toBe(true)
  })
})

describe('mapPiEvent — turn error surfacing (M-PI2)', () => {
  it('emits an error output for stopReason:error with the errorMessage', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)

    const errored = assistantMsg({
      content: [],
      stopReason: 'error',
      errorMessage: 'Rate limit exceeded'
    })
    const out = mapPiEvent({ type: 'message_end', message: errored }, state)

    // Pre-fix the error was swallowed — an empty message with no banner.
    const err = out.find((o) => o.kind === 'error')
    expect(err).toBeDefined()
    if (err && err.kind === 'error') expect(err.message).toBe('Rate limit exceeded')
    // Empty errored turn also drops the empty message (M-PI4) but keeps usage.
    expect(out.some((o) => o.kind === 'message')).toBe(false)
    expect(out.some((o) => o.kind === 'usage')).toBe(true)
  })

  it('falls back to a generic message when stopReason:error carries no errorMessage', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const out = mapPiEvent(
      { type: 'message_end', message: assistantMsg({ content: [], stopReason: 'error' }) },
      state
    )
    const err = out.find((o) => o.kind === 'error')
    expect(err && err.kind === 'error' ? err.message : '').toMatch(/pi reported a turn error/)
  })

  it('does NOT emit an error for a normal stop or a user abort', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const stopped = mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({ content: [{ type: 'text', text: 'done' }], stopReason: 'stop' })
      },
      state
    )
    expect(stopped.some((o) => o.kind === 'error')).toBe(false)

    const state2 = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state2)
    const aborted = mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({ content: [{ type: 'text', text: 'x' }], stopReason: 'aborted' })
      },
      state2
    )
    expect(aborted.some((o) => o.kind === 'error')).toBe(false)
  })
})

/**
 * A rejected credential must raise the SIGN-IN, not a bare turn error
 * (ADR-068 §4).
 *
 * pi has no status field on the wire: it hands the adapter's own error text
 * through verbatim, so the status arrives in two different shapes depending on
 * `msg.api`, and one of them can carry no response body at all. Every fixture
 * below is a string probed off the real vendored pi 0.84.3, which is why they
 * are asserted literally rather than paraphrased.
 */
describe('mapPiEvent — a rejected credential raises auth-required, not a turn error', () => {
  function endedWith(errorMessage: string, overrides: Partial<PiAssistantMessage> = {}) {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg(overrides) }, state)
    return mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({ content: [], stopReason: 'error', errorMessage, ...overrides })
      },
      state
    )
  }

  function authOutput(out: ReturnType<typeof mapPiEvent>) {
    return out.find((o) => o.kind === 'auth-required')
  }

  it('anthropic-messages 401: status at position 0, JSON body after it', () => {
    const out = endedWith(
      '401 {"type":"error","error":{"type":"authentication_error","message":"API key is invalid."},"request_id":null}',
      { api: 'anthropic-messages', provider: 'anthropic' }
    )
    const auth = authOutput(out)
    expect(auth).toBeDefined()
    if (auth?.kind !== 'auth-required') throw new Error('expected auth-required')
    // pi's OWN vendor id rides along — only the session can map it to a provider.
    expect(auth.vendorId).toBe('anthropic')
    // The vendor's verbatim words survive, so the session can keep them.
    expect(auth.message).toContain('API key is invalid.')
    // …and it is NOT also an ordinary error row (that would double-report).
    expect(out.some((o) => o.kind === 'error')).toBe(false)
  })

  it('openai-responses 401: status inside `OpenAI API error (401):`', () => {
    const out = endedWith(
      'OpenAI API error (401): {"message":"Missing bearer or basic authentication in header","type":"invalid_request_error","code":"unauthorized"}',
      { api: 'openai-responses', provider: 'openai-codex' }
    )
    const auth = authOutput(out)
    if (auth?.kind !== 'auth-required') throw new Error('expected auth-required')
    // The ChatGPT route's pi vendor id (CHATGPT_ROUTE_PROVIDER_IDS.pi).
    expect(auth.vendorId).toBe('openai-codex')
    expect(out.some((o) => o.kind === 'error')).toBe(false)
  })

  it('openai-responses 403 with NO body at all still raises auth-required', () => {
    // The whole reason this keys on the STATUS and never on body text.
    const out = endedWith('OpenAI API error (403): 403 status code (no body)', {
      api: 'openai-responses',
      provider: 'openai-codex'
    })
    expect(authOutput(out)?.kind).toBe('auth-required')
  })

  it('429 stays an ordinary turn error — the credential is live, the quota is not', () => {
    const out = endedWith(
      'OpenAI API error (429): {"message":"Rate limit reached","type":"rate_limit_error"}',
      { api: 'openai-responses', provider: 'openai-codex' }
    )
    expect(authOutput(out)).toBeUndefined()
    const err = out.find((o) => o.kind === 'error')
    if (err?.kind !== 'error') throw new Error('expected error')
    expect(err.message).toContain('Rate limit reached')
  })

  it('500 stays an ordinary turn error — the vendor broke, not the credential', () => {
    const out = endedWith('OpenAI API error (500): {"message":"internal","type":"server_error"}', {
      api: 'openai-responses',
      provider: 'openai-codex'
    })
    expect(authOutput(out)).toBeUndefined()
    expect(out.some((o) => o.kind === 'error')).toBe(true)
  })

  it('a bare 401 in the middle of a provider’s prose never raises a sign-in', () => {
    // Anchoring is the whole defence: an unanchored \d{3} would fire here.
    const out = endedWith('The model refused: your earlier 401 has since been cleared.')
    expect(authOutput(out)).toBeUndefined()
    expect(out.some((o) => o.kind === 'error')).toBe(true)
  })

  it('a longer leading number is not a status code', () => {
    const out = endedWith('4011 tokens exceeded the budget')
    expect(authOutput(out)).toBeUndefined()
    expect(out.some((o) => o.kind === 'error')).toBe(true)
  })

  it('no errorMessage at all stays the generic turn error', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const out = mapPiEvent(
      { type: 'message_end', message: assistantMsg({ content: [], stopReason: 'error' }) },
      state
    )
    expect(authOutput(out)).toBeUndefined()
    expect(out.some((o) => o.kind === 'error')).toBe(true)
  })
})

describe('mapPiEvent — compaction_end', () => {
  it('with a result: emits a compact_separator message carrying the WHOLE summary', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'compaction_end',
        reason: 'threshold',
        result: {
          summary: 'First line summary.\nMore details on a second line.',
          firstKeptEntryId: 'abc',
          tokensBefore: 1000,
          estimatedTokensAfter: 200
        },
        aborted: false,
        willRetry: false
      },
      state
    )
    expect(out).toHaveLength(1)
    expect(out[0].kind).toBe('message')
    if (out[0].kind === 'message') {
      expect(out[0].message.role).toBe('system')
      // The WHOLE summary, not its first line (F20): `CompactSeparator` renders
      // a non-empty `text` as the expandable card and only shows the body on
      // click, so nothing was gained by truncating it.
      expect(out[0].message.content).toEqual([
        {
          type: 'compact_separator',
          text: 'First line summary.\nMore details on a second line.'
        }
      ])
    }
  })

  it('aborted (result: null) → ignore', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      { type: 'compaction_end', reason: 'manual', result: null, aborted: true, willRetry: false },
      state
    )
    expect(out).toEqual([{ kind: 'ignore' }])
  })
})

describe('mapPiEvent — usage extraction incl. reasoning tokens', () => {
  it('carries usage.reasoning through to tokens.reasoning when present', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const msg = assistantMsg({
      usage: {
        input: 100,
        output: 20,
        cacheRead: 5,
        cacheWrite: 0,
        reasoning: 15,
        totalTokens: 140,
        cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 }
      }
    })
    const out = mapPiEvent({ type: 'message_end', message: msg }, state)
    const usageOutput = out.find((o) => o.kind === 'usage')
    expect(usageOutput).toBeDefined()
    if (usageOutput?.kind === 'usage') {
      expect(usageOutput.tokens).toEqual({
        input: 100,
        output: 20,
        cacheRead: 5,
        cacheWrite: 0,
        reasoning: 15
      })
      expect(usageOutput.cost?.total).toBeCloseTo(0.03)
    }
  })

  it('carries usage.cost verbatim, including a provider-billed totalFromProvider (pi 1.5.0)', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const msg = assistantMsg({
      usage: {
        input: 100,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 120,
        cost: {
          input: 0.01,
          output: 0.02,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.5,
          totalFromProvider: true
        }
      }
    })
    const out = mapPiEvent({ type: 'message_end', message: msg }, state)
    const usageOutput = out.find((o) => o.kind === 'usage')
    if (usageOutput?.kind !== 'usage') throw new Error('no usage output')
    // The cost rule needs the components and the flag; the ledger needs `total`.
    expect(usageOutput.cost).toEqual({
      input: 0.01,
      output: 0.02,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.5,
      totalFromProvider: true
    })
  })

  it('omits tokens.reasoning entirely when usage.reasoning is absent', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const out = mapPiEvent({ type: 'message_end', message: assistantMsg() }, state)
    const usageOutput = out.find((o) => o.kind === 'usage')
    if (usageOutput?.kind === 'usage') {
      expect(usageOutput.tokens.reasoning).toBeUndefined()
      expect('reasoning' in usageOutput.tokens).toBe(false)
    }
  })
})

describe('mapPiEvent — malformed/unknown event', () => {
  it('an unrecognised event type maps to ignore', () => {
    const state = createPiMapperState()
    const out = mapPiEvent({ type: 'some_future_event', foo: 'bar' } as unknown as PiEvent, state)
    expect(out).toEqual([{ kind: 'ignore' }])
  })

  it('known-but-unhandled event types (tool_execution_start, queue_update) map to ignore; agent_start is a turn_start (ADR-089 S3)', () => {
    const state = createPiMapperState()
    expect(mapPiEvent({ type: 'agent_start' }, state)).toEqual([{ kind: 'turn_start' }])
    expect(
      mapPiEvent(
        { type: 'tool_execution_start', toolCallId: 'x', toolName: 'bash', args: {} },
        state
      )
    ).toEqual([{ kind: 'ignore' }])
    expect(mapPiEvent({ type: 'queue_update', steering: [], followUp: [] }, state)).toEqual([
      { kind: 'ignore' }
    ])
  })

  it('agent_end (distinct from agent_settled, the real turn-complete signal) also maps to ignore', () => {
    const state = createPiMapperState()
    const out = mapPiEvent({ type: 'agent_end', messages: [], willRetry: false }, state)
    expect(out).toEqual([{ kind: 'ignore' }])
  })
})

describe('mapPiEvent — agent_settled durationMs guard', () => {
  it('startTimeMs > 0: reports the elapsed wall-clock span', () => {
    const state = createPiMapperState()
    state.startTimeMs = Date.now() - 1000
    const out = mapPiEvent({ type: 'agent_settled' }, state)
    expect(out[0].kind).toBe('result')
    if (out[0].kind === 'result') {
      expect(out[0].durationMs).toBeGreaterThanOrEqual(1000)
    }
  })

  it('startTimeMs === 0 (never set by the caller): reports 0, not Date.now() - 0', () => {
    const state = createPiMapperState()
    expect(state.startTimeMs).toBe(0)
    const out = mapPiEvent({ type: 'agent_settled' }, state)
    expect(out[0].kind).toBe('result')
    if (out[0].kind === 'result') {
      expect(out[0].durationMs).toBe(0)
    }
  })
})

describe('mapPiEvent — extension_error', () => {
  it('maps to an error output carrying the message', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      { type: 'extension_error', extensionPath: '/x.ts', event: 'tool_call', error: 'boom' },
      state
    )
    expect(out).toEqual([{ kind: 'error', message: 'boom' }])
  })
})

describe('mapPiEvent — tool_execution_update (M2b live bash output streaming)', () => {
  it('bash: maps to bash_output carrying the ACCUMULATED text (joined across content blocks)', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'tool_execution_update',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: { command: 'ls -la' },
        partialResult: {
          content: [
            { type: 'text', text: 'partial output so far' },
            { type: 'text', text: '...' }
          ],
          details: { truncation: null, fullOutputPath: null }
        }
      },
      state
    )
    expect(out).toEqual([
      { kind: 'bash_output', toolUseId: 'call_1', output: 'partial output so far...' }
    ])
  })

  it('bash with no text content blocks (e.g. only an image): maps to bash_output with an empty string, not ignore', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'tool_execution_update',
        toolCallId: 'call_2',
        toolName: 'bash',
        args: {},
        partialResult: { content: [] }
      },
      state
    )
    expect(out).toEqual([{ kind: 'bash_output', toolUseId: 'call_2', output: '' }])
  })

  it('non-bash tool (e.g. edit): ignored — live streaming is bash-only in M2b', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'tool_execution_update',
        toolCallId: 'call_3',
        toolName: 'edit',
        args: { path: 'a.ts' },
        partialResult: { content: [{ type: 'text', text: 'diff so far' }] }
      },
      state
    )
    expect(out).toEqual([{ kind: 'ignore' }])
  })
})

describe('mapPiEvent — the retired M5b subagent tool (ADR-089)', () => {
  // The in-pi `subagent` extension is retired (host-run subagents, ADR-089):
  // its `cuiSubagent` payloads no longer have a mapper output of their own. A
  // legacy transcript, or pi's upstream example extension, still maps safely.
  const cuiSubagent = { v: 1, agents: [{ agent: 'echoer', status: 'running', newMessages: [] }] }

  it('a subagent tool_execution_update is ignored (no subagent_update output any more)', () => {
    const out = mapPiEvent(
      {
        type: 'tool_execution_update',
        toolCallId: 'outer_call_1',
        toolName: 'subagent',
        args: {},
        partialResult: { content: [{ type: 'text', text: 'running' }], details: { cuiSubagent } }
      },
      createPiMapperState()
    )
    expect(out).toEqual([{ kind: 'ignore' }])
  })

  it('a subagent toolResult carrying cuiSubagent details emits ONLY its tool_result', () => {
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'outer_call_9',
          toolName: 'subagent',
          content: [{ type: 'text', text: 'done' }],
          details: { cuiSubagent }
        })
      },
      createPiMapperState()
    )
    expect(out).toEqual([
      { kind: 'tool_result', toolUseId: 'outer_call_9', result: 'done', isError: false }
    ])
  })

  it('a non-subagent toolResult (e.g. bash) is unchanged', () => {
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_bash',
          toolName: 'bash',
          content: [{ type: 'text', text: 'ok' }]
        })
      },
      createPiMapperState()
    )
    expect(out).toEqual([
      { kind: 'tool_result', toolUseId: 'call_bash', result: 'ok', isError: false }
    ])
  })
})

describe('mapPiEvent — message_end (toolResult, edit/write): rich diff fileDiffs (M2)', () => {
  const UNIFIED_DIFF = [
    '--- a/foo.ts',
    '+++ b/foo.ts',
    '@@ -1,2 +1,2 @@',
    '-old line',
    '+new line',
    '+another new line'
  ].join('\n')

  function editToolCall(
    id: string,
    path: string,
    edits: Array<{ oldText: string; newText: string }>
  ) {
    return { type: 'toolCall' as const, id, name: 'edit', arguments: { path, edits } }
  }

  it('single-edit call: the assistant tool_use path is threaded through to the toolResult as fileDiffs', () => {
    const state = createPiMapperState()
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          content: [
            editToolCall('call_1', '/src/foo.ts', [{ oldText: 'old line', newText: 'new line' }])
          ],
          stopReason: 'toolUse'
        })
      },
      state
    )

    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_1',
          toolName: 'edit',
          content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in /src/foo.ts.' }],
          details: { diff: 'ignored ascii view', patch: UNIFIED_DIFF, firstChangedLine: 1 }
        })
      },
      state
    )

    expect(out).toEqual([
      {
        kind: 'tool_result',
        toolUseId: 'call_1',
        result: 'Successfully replaced 1 block(s) in /src/foo.ts.',
        isError: false,
        fileDiffs: [
          {
            path: '/src/foo.ts',
            patch: UNIFIED_DIFF,
            changeType: 'update',
            additions: 2,
            deletions: 1
          }
        ]
      }
    ])
  })

  it('multi-edit call: still ONE FileDiff from the ready-made patch — the whole point of M2', () => {
    const state = createPiMapperState()
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          content: [
            editToolCall('call_multi', '/src/bar.ts', [
              { oldText: 'a', newText: 'b' },
              { oldText: 'c', newText: 'd' }
            ])
          ],
          stopReason: 'toolUse'
        })
      },
      state
    )

    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_multi',
          toolName: 'edit',
          content: [{ type: 'text', text: 'Successfully replaced 2 block(s) in /src/bar.ts.' }],
          details: { diff: 'ignored', patch: UNIFIED_DIFF, firstChangedLine: 1 }
        })
      },
      state
    )

    expect(out[0].kind).toBe('tool_result')
    if (out[0].kind === 'tool_result') {
      expect(out[0].fileDiffs).toEqual([
        {
          path: '/src/bar.ts',
          patch: UNIFIED_DIFF,
          changeType: 'update',
          additions: 2,
          deletions: 1
        }
      ])
    }
  })

  it('captured also via the toolcall_end interim upsert (not just the final message_end assistant branch)', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    mapPiEvent(
      messageUpdate({
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: editToolCall('call_interim', '/src/interim.ts', [{ oldText: 'x', newText: 'y' }])
      }),
      state
    )

    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_interim',
          toolName: 'edit',
          content: [{ type: 'text', text: 'ok' }],
          details: { diff: 'ignored', patch: UNIFIED_DIFF }
        })
      },
      state
    )

    expect(out[0].kind).toBe('tool_result')
    if (out[0].kind === 'tool_result') {
      expect(out[0].fileDiffs).toEqual([
        {
          path: '/src/interim.ts',
          patch: UNIFIED_DIFF,
          changeType: 'update',
          additions: 2,
          deletions: 1
        }
      ])
    }
  })

  it('no recorded path (no preceding tool_use capture) → no fileDiffs — never fabricates', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_orphan',
          toolName: 'edit',
          content: [{ type: 'text', text: 'ok' }],
          details: { diff: 'ignored', patch: UNIFIED_DIFF }
        })
      },
      state
    )
    expect(out).toEqual([
      { kind: 'tool_result', toolUseId: 'call_orphan', result: 'ok', isError: false }
    ])
  })

  it('recorded path but no details on the toolResult → no fileDiffs', () => {
    const state = createPiMapperState()
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          content: [
            editToolCall('call_nodetails', '/src/nodetails.ts', [{ oldText: 'x', newText: 'y' }])
          ],
          stopReason: 'toolUse'
        })
      },
      state
    )
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_nodetails',
          toolName: 'edit',
          content: [{ type: 'text', text: 'ok' }]
        })
      },
      state
    )
    expect(out).toEqual([
      { kind: 'tool_result', toolUseId: 'call_nodetails', result: 'ok', isError: false }
    ])
  })

  it('recorded path but details.patch is empty/absent → no fileDiffs', () => {
    const state = createPiMapperState()
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          content: [editToolCall('call_emptypatch', '/src/e.ts', [{ oldText: 'x', newText: 'y' }])],
          stopReason: 'toolUse'
        })
      },
      state
    )
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_emptypatch',
          toolName: 'edit',
          content: [{ type: 'text', text: 'ok' }],
          details: { diff: 'ignored', patch: '' }
        })
      },
      state
    )
    expect(out).toEqual([
      { kind: 'tool_result', toolUseId: 'call_emptypatch', result: 'ok', isError: false }
    ])
  })

  it('the path entry is consumed: a second toolResult for the same toolCallId gets no fileDiffs', () => {
    const state = createPiMapperState()
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          content: [editToolCall('call_once', '/src/once.ts', [{ oldText: 'x', newText: 'y' }])],
          stopReason: 'toolUse'
        })
      },
      state
    )
    const first = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_once',
          toolName: 'edit',
          content: [{ type: 'text', text: 'ok' }],
          details: { diff: 'ignored', patch: UNIFIED_DIFF }
        })
      },
      state
    )
    expect(first[0].kind).toBe('tool_result')
    if (first[0].kind === 'tool_result') expect(first[0].fileDiffs).toBeDefined()

    const second = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_once',
          toolName: 'edit',
          content: [{ type: 'text', text: 'ok again' }],
          details: { diff: 'ignored', patch: UNIFIED_DIFF }
        })
      },
      state
    )
    expect(second).toEqual([
      { kind: 'tool_result', toolUseId: 'call_once', result: 'ok again', isError: false }
    ])
  })

  it("write tool_use path is recorded, but write never produces fileDiffs (pi's write.execute() always returns details: undefined)", () => {
    const state = createPiMapperState()
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          content: [
            {
              type: 'toolCall',
              id: 'call_write',
              name: 'write',
              arguments: { path: '/src/new.ts', content: 'hi' }
            }
          ],
          stopReason: 'toolUse'
        })
      },
      state
    )
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_write',
          toolName: 'write',
          content: [{ type: 'text', text: 'Successfully wrote 2 bytes to /src/new.ts' }]
          // details omitted — matches write.execute()'s real `details: undefined`.
        })
      },
      state
    )
    expect(out).toEqual([
      {
        kind: 'tool_result',
        toolUseId: 'call_write',
        result: 'Successfully wrote 2 bytes to /src/new.ts',
        isError: false
      }
    ])
  })

  it('a non-edit/non-write tool_use (e.g. bash) never records a path, even if it happens to have one in its args', () => {
    const state = createPiMapperState()
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          content: [
            {
              type: 'toolCall',
              id: 'call_bash_path',
              name: 'bash',
              arguments: { command: 'ls', path: '/decoy.ts' }
            }
          ],
          stopReason: 'toolUse'
        })
      },
      state
    )
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_bash_path',
          toolName: 'bash',
          content: [{ type: 'text', text: 'ok' }],
          details: { diff: 'ignored', patch: UNIFIED_DIFF }
        })
      },
      state
    )
    // bash is never recorded as an edit/write path, so even a details.patch present
    // here (defensive/unrealistic for bash) must not fabricate fileDiffs.
    expect(out).toEqual([
      { kind: 'tool_result', toolUseId: 'call_bash_path', result: 'ok', isError: false }
    ])
  })
})

describe('mapPiEvent — tool_execution_end (untouched — final result comes via toolResult message_end)', () => {
  it('still maps to ignore regardless of toolName', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        toolName: 'bash',
        result: {},
        isError: false
      },
      state
    )
    expect(out).toEqual([{ kind: 'ignore' }])
  })
})

describe('mapPiEvent — defensive fallback when message_start was missed', () => {
  it('message_update still gets a messageId (minted + stored) even without a prior message_start', () => {
    const state: PiMapperState = createPiMapperState()
    const out = mapPiEvent(
      messageUpdate({ type: 'text_delta', contentIndex: 0, delta: 'x' }),
      state
    )
    expect(state.currentMessageId).toBeTruthy()
    expect(out.map((item) => item.kind)).toEqual(['item_open', 'item_delta'])
    expect(out[1]).toEqual(
      expect.objectContaining({
        kind: 'item_delta',
        target: { messageId: state.currentMessageId, blockIndex: 0, kind: 'text' },
        chunk: 'x'
      })
    )
  })
})

describe('buildPiChatMessage', () => {
  it('maps text/thinking/toolCall blocks — thinking uses the `text` field (not `thinking`)', () => {
    const msg = buildPiChatMessage('m1', [
      { type: 'text', text: 'hi' },
      { type: 'thinking', thinking: 'considering' },
      { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/a.ts' } }
    ])
    expect(msg).toEqual({
      id: 'm1',
      role: 'assistant',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'thinking', text: 'considering' },
        { type: 'tool_use', toolUseId: 'c1', toolName: 'read', toolInput: { path: '/a.ts' } }
      ],
      timestamp: expect.any(Number)
    })
  })
})

describe('mapPiEvent — toolResult images', () => {
  it('collects image content blocks onto the tool_result output', () => {
    // pi's read tool on an image returns PiImageContent blocks
    // (`{type:'image', data, mimeType}`); the mapper used to filter to text only.
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_img',
          toolName: 'read',
          content: [
            { type: 'text', text: 'Image read' },
            { type: 'image', data: 'LIVEIMG', mimeType: 'image/png' }
          ]
        })
      },
      state
    )
    expect(out).toEqual([
      {
        kind: 'tool_result',
        toolUseId: 'call_img',
        result: 'Image read',
        isError: false,
        images: [{ mediaType: 'image/png', ...blobRefOf('LIVEIMG') }]
      }
    ])
  })

  it('drops image blocks whose mime type is outside the modelled set', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: toolResultMsg({
          toolCallId: 'call_svg',
          content: [{ type: 'image', data: 'SVG', mimeType: 'image/svg+xml' }]
        })
      },
      state
    )
    expect(out).toEqual([
      { kind: 'tool_result', toolUseId: 'call_svg', result: '', isError: false }
    ])
  })
})

describe('mapPiEvent — message_update block assembly (pi 0.84.x deltas-only wire)', () => {
  const writeCall = {
    type: 'toolCall' as const,
    id: 'call_write',
    name: 'write',
    arguments: { path: 'hello.txt', content: 'hi' }
  }

  it('assembles the interim upsert from accumulated blocks, in contentIndex order', () => {
    // The exact probed 0.84.3 sequence (wire.jsonl lines 7-21): thinking block
    // at index 0, tool call at index 1, no cumulative `message` anywhere.
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const messageId = state.currentMessageId!

    expect(mapPiEvent(messageUpdate({ type: 'thinking_start', contentIndex: 0 }), state)).toEqual([
      { kind: 'ignore' }
    ])
    expect(
      mapPiEvent(
        messageUpdate({ type: 'thinking_end', contentIndex: 0, content: 'weighing options' }),
        state
      )
    ).toEqual([
      expect.objectContaining({
        kind: 'item_open',
        target: { messageId, blockIndex: 0, kind: 'thinking' }
      }),
      expect.objectContaining({
        kind: 'item_seal',
        target: { messageId, blockIndex: 0, kind: 'thinking' }
      })
    ])
    expect(
      mapPiEvent(
        messageUpdate({
          type: 'toolcall_start',
          contentIndex: 1,
          id: writeCall.id,
          toolName: writeCall.name
        }),
        state
      )
    ).toEqual([{ kind: 'ignore' }])
    expect(
      mapPiEvent(messageUpdate({ type: 'toolcall_delta', contentIndex: 1, delta: '{"' }), state)
    ).toEqual([{ kind: 'ignore' }])

    const out = mapPiEvent(
      messageUpdate({ type: 'toolcall_end', contentIndex: 1, toolCall: writeCall }),
      state
    )
    expect(out).toHaveLength(1)
    expect(out[0].kind).toBe('message')
    if (out[0].kind === 'message') {
      expect(out[0].message.id).toBe(messageId)
      expect(out[0].message.content).toEqual([
        { type: 'thinking', text: 'weighing options' },
        {
          type: 'tool_use',
          toolUseId: 'call_write',
          toolName: 'write',
          toolInput: { path: 'hello.txt', content: 'hi' }
        }
      ])
    }
  })

  it('multi-tool turn: each toolcall_end upserts, the later one carrying every block so far', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)

    const first = mapPiEvent(
      messageUpdate({
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'c0', name: 'read', arguments: { path: '/a.ts' } }
      }),
      state
    )
    expect(first).toHaveLength(1)
    if (first[0].kind === 'message') {
      expect(first[0].message.content).toEqual([
        { type: 'tool_use', toolUseId: 'c0', toolName: 'read', toolInput: { path: '/a.ts' } }
      ])
    }

    // A text block lands BETWEEN the two calls and must keep its wire position.
    mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 1, content: 'now writing' }), state)

    const second = mapPiEvent(
      messageUpdate({ type: 'toolcall_end', contentIndex: 2, toolCall: writeCall }),
      state
    )
    expect(second).toHaveLength(1)
    expect(second[0].kind).toBe('message')
    if (second[0].kind === 'message') {
      expect(second[0].message.content).toEqual([
        { type: 'tool_use', toolUseId: 'c0', toolName: 'read', toolInput: { path: '/a.ts' } },
        { type: 'text', text: 'now writing' },
        {
          type: 'tool_use',
          toolUseId: 'call_write',
          toolName: 'write',
          toolInput: { path: 'hello.txt', content: 'hi' }
        }
      ])
    }
  })

  it('message_end stays authoritative: it replaces the assembled approximation under the same id', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const messageId = state.currentMessageId!

    mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'draft' }), state)
    mapPiEvent(messageUpdate({ type: 'toolcall_end', contentIndex: 1, toolCall: writeCall }), state)

    const out = mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          content: [{ type: 'text', text: 'final answer' }],
          stopReason: 'stop'
        })
      },
      state
    )
    expect(out[0]).toEqual({
      kind: 'item_seal',
      message: {
        id: messageId,
        role: 'assistant',
        content: [{ type: 'text', text: 'final answer' }],
        timestamp: expect.any(Number),
        model: 'anthropic/claude-sonnet-4-6'
      }
    })
  })

  it('a second assistant message_start resets the accumulator — no bleed between messages', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'turn one' }), state)
    mapPiEvent(messageUpdate({ type: 'toolcall_end', contentIndex: 1, toolCall: writeCall }), state)
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({ content: [{ type: 'text', text: 'turn one' }] })
      },
      state
    )

    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    const out = mapPiEvent(
      messageUpdate({
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'c_two', name: 'read', arguments: { path: '/b.ts' } }
      }),
      state
    )
    expect(out[0].kind).toBe('message')
    if (out[0].kind === 'message') {
      expect(out[0].message.content).toEqual([
        { type: 'tool_use', toolUseId: 'c_two', toolName: 'read', toolInput: { path: '/b.ts' } }
      ])
    }
  })

  it('toolcall_end with no toolCall payload → ignored, no crash and no empty upsert', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'hi' }), state)
    const out = mapPiEvent(messageUpdate({ type: 'toolcall_end', contentIndex: 1 }), state)
    expect(out).toEqual([{ kind: 'ignore' }])
  })

  it('a block event with no contentIndex is appended rather than crashing the mapper', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg() }, state)
    mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'first' }), state)
    const out = mapPiEvent(messageUpdate({ type: 'toolcall_end', toolCall: writeCall }), state)
    expect(out[0].kind).toBe('message')
    if (out[0].kind === 'message') {
      expect(out[0].message.content).toEqual([
        { type: 'text', text: 'first' },
        {
          type: 'tool_use',
          toolUseId: 'call_write',
          toolName: 'write',
          toolInput: { path: 'hello.txt', content: 'hi' }
        }
      ])
    }
  })
})

describe('mapPiEvent — custom messages (ADR-089 S3)', () => {
  const ourDetails = {
    v: 1,
    kind: 'task-notification',
    deliveryId: 'd-1',
    title: 'Agent "scout" completed',
    agentId: 'ag-1',
    toolUseId: 'call-1'
  }

  it('our custom message_end → a system context_note row plus agent_delivery', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'message_end',
        message: {
          role: 'custom',
          customType: 'claudeui-agent-message',
          content: [{ type: 'text', text: '<task-notification>x</task-notification>' }],
          display: true,
          details: ourDetails,
          timestamp: 1
        }
      } as PiEvent,
      state
    )
    expect(out).toEqual([
      {
        kind: 'message',
        // The message says which delivery it is, so a host that shows its own row can skip the echo.
        deliveryId: 'd-1',
        message: {
          id: expect.any(String),
          role: 'system',
          content: [
            {
              type: 'context_note',
              title: 'Agent "scout" completed',
              fragments: [
                {
                  text: '<task-notification>x</task-notification>',
                  label: 'from an agent, not from you'
                }
              ],
              source: 'task'
            }
          ],
          timestamp: expect.any(Number)
        }
      },
      { kind: 'agent_delivery', deliveryId: 'd-1' }
    ])
  })

  it("another extension's custom message renders like history (title = customType), no delivery; hidden ones are ignored", () => {
    const state = createPiMapperState()
    const other = (display: boolean): PiEvent =>
      ({
        type: 'message_end',
        message: {
          role: 'custom',
          customType: 'some-ext',
          content: 'hello',
          display,
          details: ourDetails,
          timestamp: 1
        }
      }) as PiEvent
    expect(mapPiEvent(other(true), state)).toEqual([
      {
        kind: 'message',
        message: expect.objectContaining({
          role: 'system',
          content: [{ type: 'context_note', title: 'some-ext', fragments: [{ text: 'hello' }] }]
        })
      }
    ])
    expect(mapPiEvent(other(false), state)).toEqual([{ kind: 'ignore' }])
  })

  it('a custom message_start does not touch the assistant slot', () => {
    const state = createPiMapperState()
    const out = mapPiEvent(
      {
        type: 'message_start',
        message: { role: 'custom', customType: 'x', content: 'y', display: true, timestamp: 1 }
      } as PiEvent,
      state
    )
    expect(out).toEqual([{ kind: 'ignore' }])
    expect(state.currentMessageId).toBeNull()
  })
})

describe('mapPiEvent — a cui-deliver extension_error (ADR-089 S3 review M-2)', () => {
  it('maps to delivery_error, not a turn error; any other extension error is unchanged', () => {
    const state = createPiMapperState()
    expect(
      mapPiEvent(
        {
          type: 'extension_error',
          extensionPath: 'command:cui-deliver',
          event: 'command',
          error: 'invalid delivery'
        },
        state
      )
    ).toEqual([{ kind: 'delivery_error', message: 'invalid delivery' }])
    expect(
      mapPiEvent(
        { type: 'extension_error', extensionPath: 'command:other', event: 'command', error: 'x' },
        state
      )
    ).toEqual([{ kind: 'error', message: 'x' }])
  })
})

describe('mapPiEvent — a runtime send_message extension_error (ADR-089 review F3)', () => {
  it('maps to send_message_error; any other runtime extension error stays an error', () => {
    const state = createPiMapperState()
    expect(
      mapPiEvent(
        { type: 'extension_error', extensionPath: '<runtime>', event: 'send_message', error: 'x' },
        state
      )
    ).toEqual([{ kind: 'send_message_error', message: 'x' }])
    expect(
      mapPiEvent(
        { type: 'extension_error', extensionPath: '<runtime>', event: 'tool_call', error: 'y' },
        state
      )
    ).toEqual([{ kind: 'error', message: 'y' }])
  })
})

describe('mapPiEvent — extension_ui_request notify (ADR-096)', () => {
  const notify = (message: string, notifyType?: string): unknown => ({
    type: 'extension_ui_request',
    id: 'n',
    method: 'notify',
    message,
    ...(notifyType ? { notifyType } : {})
  })

  it('surfaces MCP warnings and errors (pi\'s MCP extension and the bridge both start with "MCP ")', () => {
    const state = createPiMapperState()
    expect(
      mapPiEvent(
        notify('MCP servers need attention:\n  docs: needs sign-in', 'warning') as never,
        state
      )
    ).toEqual([
      { kind: 'mcp_notice', message: 'MCP servers need attention:\n  docs: needs sign-in' }
    ])
    expect(mapPiEvent(notify('MCP failed to load: x', 'error') as never, state)).toEqual([
      { kind: 'mcp_notice', message: 'MCP failed to load: x' }
    ])
  })

  it('ignores info notifies, other extensions, and dialogs', () => {
    const state = createPiMapperState()
    expect(mapPiEvent(notify('MCP servers are still connecting', 'info') as never, state)).toEqual([
      { kind: 'ignore' }
    ])
    expect(mapPiEvent(notify('Something else', 'warning') as never, state)).toEqual([
      { kind: 'ignore' }
    ])
    expect(
      mapPiEvent(
        { type: 'extension_ui_request', id: 'd', method: 'input', title: 'MCP x' } as never,
        state
      )
    ).toEqual([{ kind: 'ignore' }])
  })
})

describe('mapPiEvent — the model a message ran on', () => {
  const ran = { provider: 'openai-codex', model: 'gpt-6-sol' }
  const label = 'openai-codex/gpt-6-sol'

  it('message_start stashes provider/model; the mid-turn publish and message_end both carry it', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg(ran) }, state)
    expect(state.currentMessageModel).toBe(label)

    const mid = mapPiEvent(
      messageUpdate({
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/a.ts' } }
      }),
      state
    )
    expect(mid[0].kind).toBe('message')
    if (mid[0].kind === 'message') expect(mid[0].message.model).toBe(label)

    const end = mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({
          ...ran,
          content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/a.ts' } }]
        })
      },
      state
    )
    expect(end[0].kind).toBe('item_seal')
    if (end[0].kind === 'item_seal') expect(end[0].message.model).toBe(label)
    expect(state.currentMessageModel).toBeNull()
  })

  it('the in-flight fallback (message_end with no content) carries it too', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg(ran) }, state)
    mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'draft' }), state)
    const end = mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({ ...ran, content: [], stopReason: 'aborted' })
      },
      state
    )
    expect(end[0].kind).toBe('item_seal')
    if (end[0].kind === 'item_seal') {
      expect(end[0].message.content).toEqual([{ type: 'text', text: 'draft' }])
      expect(end[0].message.model).toBe(label)
    }
  })

  it('a cut stream (finishPiMessage) still seals with it', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg(ran) }, state)
    mapPiEvent(messageUpdate({ type: 'text_end', contentIndex: 0, content: 'draft' }), state)
    const [sealed] = finishPiMessage(state)
    expect(sealed.kind).toBe('item_seal')
    if (sealed.kind === 'item_seal') expect(sealed.message.model).toBe(label)
  })

  it('the next message does not inherit the previous message model', () => {
    const state = createPiMapperState()
    mapPiEvent({ type: 'message_start', message: assistantMsg(ran) }, state)
    mapPiEvent(
      {
        type: 'message_end',
        message: assistantMsg({ ...ran, content: [{ type: 'text', text: 'a' }] })
      },
      state
    )
    mapPiEvent(
      {
        type: 'message_start',
        message: assistantMsg({ provider: 'anthropic', model: 'claude-haiku-4-5' })
      },
      state
    )
    expect(state.currentMessageModel).toBe('anthropic/claude-haiku-4-5')
  })

  describe('entry_appended usage entries', () => {
    const warm = (over: Record<string, unknown> = {}): PiEvent => ({
      type: 'entry_appended',
      entry: {
        type: 'usage',
        kind: 'cache_warm',
        id: 'warm-1',
        parentId: null,
        timestamp: '2026-11-10T00:00:00Z',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        usage: {
          input: 1,
          output: 0,
          cacheRead: 900,
          cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0.0003, cacheWrite: 0, total: 0.0003 }
        },
        ...over
      }
    })

    it('maps a warm without charging the turn', () => {
      const state = createPiMapperState()
      state.sessionId = 'sess-a'
      expect(mapPiEvent(warm(), state)).toEqual([
        {
          kind: 'usage',
          provider: 'anthropic',
          modelId: 'claude-sonnet-4-6',
          tokens: { input: 1, output: 0, cacheRead: 900, cacheWrite: 0 },
          cost: { input: 0, output: 0, cacheRead: 0.0003, cacheWrite: 0, total: 0.0003 },
          messageId: 'pi-warm:sess-a:warm-1',
          usageEntryKind: 'cache_warm'
        }
      ])
      expect(state.totalCostUsd).toBe(0)
    })

    it('namespaces the ledger key with the pi session id (entry ids repeat across sessions)', () => {
      const state = createPiMapperState()
      state.sessionId = 'sess-a'
      const [out] = mapPiEvent(warm(), state)
      expect(out).toMatchObject({ kind: 'usage', messageId: 'pi-warm:sess-a:warm-1' })
    })

    it('counts an arbitrary extension kind once per session and keeps it out of turn spend', () => {
      const state = createPiMapperState()
      const event = warm({ kind: 'extension:summary', id: '12345678' })
      state.sessionId = 'a'
      expect(mapPiEvent(event, state)).toEqual([
        expect.objectContaining({
          kind: 'usage',
          usageEntryKind: 'extension:summary',
          messageId: 'pi-usage:a:12345678'
        })
      ])
      expect(mapPiEvent(event, state)).toEqual([{ kind: 'ignore' }])
      state.sessionId = 'b'
      expect(mapPiEvent(event, state)[0]).toMatchObject({ messageId: 'pi-usage:b:12345678' })
      expect(state.totalCostUsd).toBe(0)
    })

    it('ignores non-usage entries', () => {
      const ev: PiEvent = { type: 'entry_appended', entry: { type: 'message', id: 'm1' } }
      expect(mapPiEvent(ev, createPiMapperState())).toEqual([{ kind: 'ignore' }])
    })

    it('ignores malformed usage entries without throwing', () => {
      const state = createPiMapperState()
      for (const ev of [
        { type: 'entry_appended' } as PiEvent,
        { type: 'entry_appended', entry: null } as PiEvent,
        warm({ usage: undefined }),
        warm({ usage: { input: 'x' } }),
        warm({ id: undefined }),
        warm({ kind: undefined }),
        warm({ provider: 3 })
      ]) {
        expect(mapPiEvent(ev, state)).toEqual([{ kind: 'ignore' }])
      }
    })
  })
})
