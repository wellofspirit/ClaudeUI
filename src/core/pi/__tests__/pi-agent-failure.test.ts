import { describe, expect, it } from 'vitest'
import {
  classifyPiAgentFailure,
  failureSummary,
  parsePiAgentFailure,
  type PiAgentFailureInput
} from '../pi-agent-failure'
import { isPiAuthStatus, piErrorStatusCode } from '../pi-error-status'

const turn = (message: string): PiAgentFailureInput => ({ kind: 'turn-error', message })
const classify = (message: string) => classifyPiAgentFailure(turn(message))

describe('pi 1.10.0 failure compatibility', () => {
  it.each([
    'Throttling error: too many tokens',
    'upstream_error: upstream SSE stream failed',
    'Provider stopped with: MALFORMED_RESPONSE',
    'You reached your monthly Gemini allowance',
    "You reached today's usage limit",
    'Monthly Google AI Ultra allowance reached'
  ])('allows a later resume: %s', (message) => {
    expect(classify(message)).toBe('transient')
  })

  it.each([
    '400: Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes',
    '429 rate limit exceeded: this model is not available on the Google AI Ultra plan'
  ])('rejects a resume despite transient wording: %s', (message) => {
    expect(classify(message)).toBe('permanent')
  })
})

describe('pi 1.5.0 failure compatibility', () => {
  it.each([
    'upstream request failed',
    'upstream_stream_read_error',
    'stream was interrupted',
    'HTTP/2 stream failed',
    'http2 stream failed',
    'request to https://oauth2.googleapis.com/token failed, reason:',
    'stream disconnected before completion: stream closed before response.completed',
    "Claude Code's stream from Anthropic was cut short after the reply had begun",
    'subscription_sharing_workplace_individual_usage_limit_exceeded',
    'subscription_sharing_workplace_individual_usage_limit_exceeded: Contact your workspace admin to raise your limit',
    'status (503)',
    '429'
  ])('keeps environmental failure resumable: %s', (message) => {
    expect(classify(message)).toBe('transient')
  })

  it.each(['req_011CU503xyz', '5242880 bytes', 'error500code', 'status 15003'])(
    'does not mistake embedded digits for retry status: %s',
    (message) => {
      expect(classify(message)).toBe('permanent')
    }
  )

  it.each([
    '413: server error',
    '413 server error',
    'github-copilot API error (413): server error'
  ])('prioritizes anchored request-size overflow: %s', (message) => {
    expect(classify(message)).toBe('permanent')
  })

  it.each(['server error: previous status 413', '500 {"status":413}', '4130 server error'])(
    'does not treat embedded or body-only 413 as overflow: %s',
    (message) => {
      expect(classify(message)).toBe('transient')
    }
  )
})

describe('pi 1.7.0 failure compatibility', () => {
  it.each([
    [
      'admission ceiling',
      "waited 73.4s in queue, reaching this model's admission ceiling of 60s; retry after the hinted delay"
    ],
    ['slow_down throttle', 'Your rate increased too quickly. Slow down'],
    ['Cloudflare 525', '525'],
    ['Cloudflare 525 in a status line', 'status (525)'],
    ['provider temporarily unavailable', 'The provider is temporarily unavailable. Retry shortly.'],
    [
      'Anthropic api_error',
      '{"type":"error","error":{"type":"api_error","message":"Unable to complete this request right now. Please try again."}}'
    ],
    ['OpenRouter finish_reason', 'Provider finish_reason: error'],
    ['Mistral finish_reason', 'Provider stopped with: error'],
    ['OpenRouter empty response', 'Provider returned an empty response'],
    [
      'OpenRouter wrapped give-up',
      'Upstream error from Relace: The model stopped before completing the response.'
    ],
    ['gateway SSE ended', 'The provider ended the response before it was complete.'],
    ['gateway SSE reset', 'The connection to the provider was reset.'],
    ['gateway SSE failure', 'The provider reported a failure while generating the response.'],
    ['recursive repeat', 'Unable to process request. Repeat the request later.']
  ])('treats %s as resumable', (_name, message) => {
    expect(classify(message)).toBe('transient')
  })

  it('keeps 525 word-bounded', () => {
    expect(classify('req_5250xyz')).toBe('permanent')
  })

  it('plugin_request_too_large is not an overflow, a bare request_too_large still is', () => {
    expect(classify('500 {"error":{"type":"plugin_request_too_large"}}')).toBe('transient')
    expect(classify('500 {"error":{"type":"request_too_large"}}')).toBe('permanent')
    expect(classify('{"type":"request_too_large"}')).toBe('permanent')
  })
})

describe('classifyPiAgentFailure (ADR-089 S1b) — one case per rule, first match wins', () => {
  it('1. a context overflow is permanent (several providers)', () => {
    for (const m of [
      'prompt is too long: 213462 tokens > 200000 maximum',
      '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
      'Your input exceeds the context window of this model',
      "Requested token count exceeds the model's maximum context length of 131072 tokens",
      'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)',
      'context_length_exceeded',
      '400 status code (no body)'
    ]) {
      expect(classify(m), m).toBe('permanent')
    }
  })

  it('1. overflow beats retryable: an overflow that also names a retryable status stays permanent', () => {
    // "500" would match the retryable pattern; the overflow check runs first.
    expect(classify('500 prompt is too long: 213462 tokens > 200000 maximum')).toBe('permanent')
    expect(classify('503 {"error":"Your input exceeds the context window of this model"}')).toBe(
      'permanent'
    )
  })

  it('1. throttling that mentions tokens is NOT an overflow (pi NON_OVERFLOW_PATTERNS) and stays retryable', () => {
    expect(classify('Rate limit reached: too many tokens per minute')).toBe('transient')
    expect(classify('429 Too many requests, too many tokens')).toBe('transient')
  })

  it('2. a rejected credential (anchored 401/403) is transient', () => {
    expect(classify('401 {"type":"error","error":{"type":"authentication_error"}}')).toBe(
      'transient'
    )
    expect(classify('OpenAI API error (401): {"error":{"message":"bad key"}}')).toBe('transient')
    expect(classify('OpenAI API error (403): 403 status code (no body)')).toBe('transient')
  })

  it('2. the status is anchored: prose that merely contains 401 is not auth (and, matching nothing, is permanent)', () => {
    expect(classify('the previous 401 has been cleared, but the tool failed')).toBe('permanent')
    // And a 4-digit number or a trailing 401 is not a status either.
    expect(classify('code 4011 returned by the tool')).toBe('permanent')
    expect(piErrorStatusCode('the previous 401 has been cleared')).toBeNull()
  })

  it('3. quota and usage limits are transient', () => {
    for (const m of [
      'insufficient_quota: You exceeded your current quota',
      'GoUsageLimitError: limit reached',
      'Monthly usage limit reached',
      'quota exceeded for this project',
      'Your credit balance is too low; check billing'
    ]) {
      expect(classify(m), m).toBe('transient')
    }
  })

  it("4. pi's retryable provider and transport errors are transient", () => {
    for (const m of [
      '529 {"type":"error","error":{"type":"overloaded_error"}}',
      'Provider returned error',
      'fetch failed',
      'The operation timed out',
      'connection lost',
      '503 Service Unavailable',
      'stream ended before message_stop',
      'ECONNRESET: socket hang up',
      'Too many requests'
    ]) {
      expect(classify(m), m).toBe('transient')
    }
  })

  it('follows the patterns pi 1.6.0 added (connection closed, bare socket codes, Codex WebSocket limit)', () => {
    for (const m of [
      '{"type":"error","error":{"type":"api_error","message":"Connection closed."}}',
      'read ECONNRESET',
      'write EPIPE',
      'connect ETIMEDOUT 1.2.3.4:443',
      'connect ECONNREFUSED 127.0.0.1:443',
      'socket ECONNABORTED',
      'Connection reset by peer',
      'websocket_connection_limit_reached',
      'Responses websocket connection limit reached'
    ]) {
      expect(classify(m), m).toBe('transient')
    }
    // A socket code inside a longer identifier is not the bare code.
    expect(classify('MY_ECONNRESETTING_FLAG is not set')).toBe('permanent')
  })

  it('follows the patterns pi 1.0.4 added (z.ai CN overflow, ChatGPT subscription, capacity, HTTP/2 cancel)', () => {
    expect(classify('{"code":"1261","message":"Prompt exceeds max length"}')).toBe('permanent')
    for (const m of [
      'subscription_sharing_usage_limit_exceeded',
      'The model is at capacity, try again later',
      'The pending stream has been canceled',
      'subscription_sharing_usage_unavailable',
      'subscription_sharing_user_unavailable'
    ]) {
      expect(classify(m), m).toBe('transient')
    }
  })

  it('follows the patterns pi 1.1.0 added (server_busy, "servers are currently busy")', () => {
    for (const m of [
      '{"error":{"code":"server_busy","message":"try later"}}',
      'The servers are currently busy, please try again later'
    ]) {
      expect(classify(m), m).toBe('transient')
    }
  })

  it('follows the patterns pi 1.3.0 added (temporary unavailability, upstream-forwarding gateways)', () => {
    for (const m of [
      'The service is temporarily unavailable',
      'The upstream provider returned an error',
      'Unable to forward upstream stream'
    ]) {
      expect(classify(m), m).toBe('transient')
    }
  })

  it('follows the patterns pi 1.5.0 added (LiteLLM pre-call overflow, z.ai error code 1308)', () => {
    // LiteLLM's pre-call ContextWindowExceededError is an overflow even when the
    // gateway also names a retryable status (429 would otherwise read transient).
    expect(
      classify('429 litellm.ContextWindowExceededError: Context Window exceeded for given call.')
    ).toBe('permanent')
    for (const m of [
      '429 {"code":"1308","message":"Usage limit reached for this plan"}',
      '{"code":1308,"message":"The plan usage limit has been reached"}'
    ]) {
      expect(classify(m), m).toBe('transient')
    }
    // The code must not match a longer number.
    expect(classify('{"code":"13080","message":"tool failed"}')).toBe('permanent')
  })

  it('5. a crashed child process is transient', () => {
    expect(classifyPiAgentFailure({ kind: 'process-exit' })).toBe('transient')
  })

  it('6. a launch failure is transient for a resume and permanent for the first run', () => {
    expect(classifyPiAgentFailure({ kind: 'launch-failure', firstRun: false })).toBe('transient')
    expect(classifyPiAgentFailure({ kind: 'launch-failure', firstRun: true })).toBe('permanent')
  })

  it('7. a refused /cui- prompt and anything unmatched are permanent', () => {
    expect(classifyPiAgentFailure({ kind: 'refused-command' })).toBe('permanent')
    expect(classify('The model returned something we do not understand')).toBe('permanent')
    expect(classify('')).toBe('permanent')
  })
})

describe('the shared status parse', () => {
  it('reads the anchored status of both adapter shapes; only 401/403 are auth', () => {
    expect(piErrorStatusCode('401 {"a":1}')).toBe(401)
    expect(piErrorStatusCode('OpenAI API error (403): x')).toBe(403)
    expect(isPiAuthStatus(401)).toBe(true)
    expect(isPiAuthStatus(403)).toBe(true)
    expect(isPiAuthStatus(429)).toBe(false)
    expect(isPiAuthStatus(null)).toBe(false)
  })
})

describe('failureSummary / parsePiAgentFailure', () => {
  it('keeps the first line, at most 200 characters', () => {
    expect(failureSummary('first\nsecond')).toBe('first')
    expect(failureSummary('x'.repeat(500))).toHaveLength(200)
    expect(failureSummary('')).toBe('')
  })

  it('accepts only the two known values (history is untrusted data)', () => {
    expect(parsePiAgentFailure('transient')).toBe('transient')
    expect(parsePiAgentFailure('permanent')).toBe('permanent')
    expect(parsePiAgentFailure('bogus')).toBeUndefined()
    expect(parsePiAgentFailure(undefined)).toBeUndefined()
    expect(parsePiAgentFailure(1)).toBeUndefined()
  })
})
