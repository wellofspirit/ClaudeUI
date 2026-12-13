/**
 * Claude Code's cloud dictation as a voice transport (ADR-127).
 *
 * cli.js has its own dictation behind the `dictate` control request: `start`
 * opens the transcription connection, each `audio` request carries up to
 * 64,000 bytes of 16 kHz mono s16le and answers with the transcript so far,
 * `stop` finalizes, `cancel` drops (docs/protocol-cc/07-control-outbound.md).
 * Anthropic's binary gates it off for every entrypoint ClaudeUI could use;
 * ClaudeUI's install-time patch opens the gate (`harness/install/
 * claude-patch.ts`). Nothing is pushed: every transcript arrives as the answer
 * to a request, so this client polls by sending audio.
 *
 * The contract the relay sees is {@link VoiceTransport}'s, the socket client's
 * (`voice-stream-client.ts`): states, cumulative interim transcripts, ONE final
 * transcript always before `idle`, and messages. Specific to this transport:
 *
 * - **One audio request in flight.** Frames that arrive meanwhile wait and go
 *   out together when it answers, in requests of at most 64,000 bytes. Each
 *   has a timeout; a capture whose request times out or fails ends with the
 *   text so far as its final, then says why. Audio is never dropped silently.
 * - **No press is silently lost** (as the socket client): a stop before the
 *   start answered drains, and the start's answer sends what was buffered,
 *   then `stop`.
 * - **Fallback.** A `start` refused as `unsupported_request` (a binary without
 *   the patch) or `unavailable` for a reason that holds for the whole session
 *   (`provider`, `nonessential_traffic`, `not_available_here`, and
 *   `not_signed_in`: an API-key or third-party-provider login) hands the audio
 *   buffered so far to `onFallback`: the relay runs the same capture on the
 *   on-device worker (ADR-101), and nobody sees a failure.
 *
 * **Audio and transcripts are never logged** (security.md §Audit); the wire log
 * keeps neither (`sdk/dictate-wire.ts`).
 */
import { logger } from './logger'
import { ControlRequestError } from '../sdk/control'
import type { DictateChannel } from '../providers/ISession'
import type { DictateReply } from '../sdk/types'
import type { VoiceNoticeTone, VoiceState } from '../../shared/types'
import {
  SIGNAL_LEVEL,
  VOICE_READY_TIMEOUT_MESSAGE,
  emptyCaptureOutcome,
  finalizeTimeoutMs,
  pcm16LevelLe,
  type VoiceTransport
} from './voice-stream-client'

/** cli.js opens its connection inside `start`: up to 6 s to prepare and 4 s to open. */
export const DICTATE_START_TIMEOUT_MS = 15_000
/** One `audio` request's answer; a capture whose service stops answering ends. */
export const DICTATE_AUDIO_TIMEOUT_MS = 10_000
/** cli.js's ceiling for one capture (its default is 120 s). */
export const DICTATE_MAX_SECONDS = 600
/** cli.js's ceiling for one `audio` request's decoded `pcm`. */
export const DICTATE_MAX_CHUNK_BYTES = 64_000

/**
 * `unavailable` reasons that hold for the whole session: the capture moves
 * on-device. `not_signed_in` included (owner ruling 2026-12-12): a user without
 * a Claude subscription login (an API key) gets on-device voice, not a refusal.
 */
const FALLBACK_REASONS: ReadonlySet<string> = new Set([
  'provider',
  'nonessential_traffic',
  'not_available_here',
  'not_signed_in'
])

// Worded for the notice pill above the mic: short, no trailing full stop.
export const DICTATE_STOPPED_MESSAGE =
  'Voice stopped — the transcription service stopped responding'
export const DICTATE_LIMIT_MESSAGE = 'Dictation stopped at its 10-minute limit'

/** The message for an `unavailable` answer (other than the fallback reasons). */
export function dictateUnavailableMessage(reason: string | undefined): string {
  switch (reason) {
    case 'policy':
      return 'Your organization has turned voice off'
    case 'connection_failed':
      return 'Could not reach the voice service'
    case 'not_started':
      return DICTATE_STOPPED_MESSAGE
    default:
      return `Voice is unavailable (${reason ?? 'unknown'})`
  }
}

/** cli.js does not serve `dictate`: a binary without ClaudeUI's patch. */
export function isUnsupportedDictate(err: unknown): boolean {
  if (err instanceof ControlRequestError && err.code === 'unsupported_request') return true
  return err instanceof Error && err.message.startsWith('Unsupported control request subtype')
}

/** Where the client's emissions go. Never carries audio. */
export interface DictateSink {
  state(state: VoiceState): void
  transcript(text: string, isFinal: boolean): void
  error(message: string, tone: VoiceNoticeTone): void
}

function joined(text: string, interim: string): string {
  return [text.trim(), interim.trim()].filter(Boolean).join(' ')
}

export class DictateVoiceClient implements VoiceTransport {
  private state: VoiceState = 'idle'
  /** Bumped by every start and every end, so a late answer can tell it is stale. */
  private gen = 0
  /** `start` answered `ok`: audio may go out. */
  private started = false
  private stopRequested = false
  private pending: Buffer[] = []
  private pendingBytes = 0
  private inFlight = false
  private text = ''
  private interim = ''
  /** The last interim transcript emitted (cumulative). */
  private shown = ''
  private hadSignal = false
  private relayedBytes = 0
  private idleWaiters: Array<() => void> = []
  /** The `start` request in flight, if any: an end that releases the slot waits for it. */
  private starting: Promise<void> | null = null

  constructor(
    private readonly channel: DictateChannel,
    private readonly sink: DictateSink,
    private readonly logSource: string,
    /**
     * The session cannot dictate: run this capture on-device instead, with the
     * audio so far, and stop it at once when the owner already let go. The
     * client is idle afterwards and emits nothing more.
     */
    private readonly onFallback: (buffered: Buffer[], stopRequested: boolean) => void
  ) {}

  currentState(): VoiceState {
    return this.state
  }

  /** Released and finishing (its last audio, then `stop`): {@link whenIdle} ends it. */
  isEnding(): boolean {
    return this.state === 'processing' || (this.state !== 'idle' && this.stopRequested)
  }

  /** Resolves once the client is idle (at once when it is). */
  whenIdle(): Promise<void> {
    if (this.state === 'idle') return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  async startRecording(language: string, earlyBuffer: Buffer[] = []): Promise<void> {
    if (this.state !== 'idle') {
      logger.warn(this.logSource, `Cannot start dictation in state: ${this.state}`)
      return
    }
    const gen = ++this.gen
    this.started = false
    this.stopRequested = false
    this.pending = []
    this.pendingBytes = 0
    this.inFlight = false
    this.text = ''
    this.interim = ''
    this.shown = ''
    this.hadSignal = false
    this.relayedBytes = 0
    this.setState('connecting')
    for (const chunk of earlyBuffer) this.feed(chunk)
    // Not awaited: the owner keeps sending frames meanwhile, buffered here.
    const starting = this.runStart(gen, language).finally(() => {
      if (this.starting === starting) this.starting = null
    })
    this.starting = starting
  }

  feed(chunk: Buffer): void {
    if (this.state !== 'recording' && this.state !== 'connecting') return
    if (this.stopRequested || chunk.length === 0) return
    this.relayedBytes += chunk.length
    if (!this.hadSignal && pcm16LevelLe(chunk) > SIGNAL_LEVEL) this.hadSignal = true
    this.pending.push(chunk)
    this.pendingBytes += chunk.length
    this.pump()
  }

  async stopRecording(): Promise<void> {
    if (this.state === 'idle' || this.state === 'processing' || this.stopRequested) return
    this.stopRequested = true
    // Before `start` answered this is a drain: its answer sends the rest, then `stop`.
    this.pump()
  }

  destroy(): void {
    if (this.state === 'idle') return
    const open = this.started
    this.cleanup()
    if (open) void this.cancelQuietly()
  }

  /**
   * End this capture for another one on the same cli.js (it has one dictation
   * slot): the text so far as the final, `message`, and `cancel`, awaited so
   * the next `start` lands after it.
   */
  async abandon(message: string): Promise<void> {
    if (this.state === 'idle') return
    const open = this.started
    const starting = this.starting
    this.emitFinal(joined(this.text, this.interim) || this.shown)
    this.sink.error(message, 'info')
    this.cleanup()
    if (open) await this.cancelQuietly()
    // A start still in flight: its (now stale) answer cancels the slot it opened,
    // and the next `start` must not go out before that cancel.
    else if (starting) await starting
  }

  // -- Private -----------------------------------------------------------------

  private async runStart(gen: number, language: string): Promise<void> {
    let reply: DictateReply
    try {
      reply = await this.channel.request(
        { op: 'start', language, max_seconds: DICTATE_MAX_SECONDS },
        DICTATE_START_TIMEOUT_MS
      )
    } catch (err) {
      if (gen !== this.gen) return
      if (isUnsupportedDictate(err)) return this.fallBack()
      logger.warn(this.logSource, `dictate start failed: ${(err as Error).message}`)
      this.sink.error(VOICE_READY_TIMEOUT_MESSAGE, 'warn')
      return this.cleanup()
    }
    if (gen !== this.gen) {
      // Ended while the start was in flight: release cli.js's slot (awaited by `abandon`).
      if (reply.status === 'ok') await this.cancelQuietly()
      return
    }
    if (reply.status !== 'ok') {
      if (reply.reason && FALLBACK_REASONS.has(reply.reason)) return this.fallBack()
      logger.info(this.logSource, `dictate unavailable: ${reply.reason ?? 'no reason'}`)
      this.sink.error(dictateUnavailableMessage(reply.reason), 'warn')
      return this.cleanup()
    }
    this.started = true
    // A drain skips `recording`: the owner already let go.
    if (!this.stopRequested) this.setState('recording')
    this.pump()
  }

  /** Send the next request: audio while any is buffered, then `stop` once released. */
  private pump(): void {
    if (!this.started || this.inFlight) return
    if (this.state !== 'recording' && this.state !== 'connecting') return
    if (this.pendingBytes > 0) this.sendAudio(this.gen)
    else if (this.stopRequested) void this.sendStop(this.gen)
  }

  private takeChunk(): Buffer {
    const all = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending)
    const chunk = all.subarray(0, DICTATE_MAX_CHUNK_BYTES)
    const rest = all.subarray(DICTATE_MAX_CHUNK_BYTES)
    this.pending = rest.length > 0 ? [rest] : []
    this.pendingBytes = rest.length
    return chunk
  }

  private sendAudio(gen: number): void {
    const chunk = this.takeChunk()
    this.inFlight = true
    this.channel
      .request({ op: 'audio', pcm: chunk.toString('base64') }, DICTATE_AUDIO_TIMEOUT_MS)
      .then(
        (reply) => {
          if (gen !== this.gen) return
          this.inFlight = false
          if (reply.status !== 'ok') {
            // Its text, when it carries one, is the latest: keep its last finalized words.
            if (reply.text.trim() !== '') {
              this.text = reply.text
              this.interim = ''
            }
            return this.endEarly(dictateUnavailableMessage(reply.reason), 'warn', true)
          }
          this.show(reply)
          // cli.js ended the capture itself (its `max_seconds`).
          if (reply.done) return this.endEarly(DICTATE_LIMIT_MESSAGE, 'info', false)
          this.pump()
        },
        (err: unknown) => {
          if (gen !== this.gen) return
          this.inFlight = false
          logger.warn(this.logSource, `dictate audio failed: ${(err as Error).message}`)
          this.endEarly(DICTATE_STOPPED_MESSAGE, 'warn', true)
        }
      )
  }

  private async sendStop(gen: number): Promise<void> {
    this.setState('processing')
    this.inFlight = true
    let reply: DictateReply
    try {
      reply = await this.channel.request({ op: 'stop' }, finalizeTimeoutMs(this.relayedBytes))
    } catch (err) {
      if (gen !== this.gen) return
      logger.warn(this.logSource, `dictate stop failed: ${(err as Error).message}`)
      return this.endEarly(DICTATE_STOPPED_MESSAGE, 'warn', true)
    }
    if (gen !== this.gen) return
    const soFar = joined(this.text, this.interim) || this.shown
    if (reply.status !== 'ok') {
      this.emitFinal(reply.text.trim() || soFar)
      this.sink.error(dictateUnavailableMessage(reply.reason), 'warn')
      return this.cleanup()
    }
    const final = reply.text.trim() || soFar
    if (final) {
      this.emitFinal(final)
    } else {
      const outcome = emptyCaptureOutcome(this.relayedBytes, this.hadSignal)
      if (outcome) this.sink.error(outcome.message, outcome.tone)
    }
    this.cleanup()
  }

  /** The capture ended before a `stop`: the text so far as the final, then why. */
  private endEarly(message: string, tone: VoiceNoticeTone, cancel: boolean): void {
    this.emitFinal(joined(this.text, this.interim) || this.shown)
    this.sink.error(message, tone)
    this.cleanup()
    if (cancel) void this.cancelQuietly()
  }

  /** An `ok` answer's transcript: emitted as the cumulative interim when it changed. */
  private show(reply: DictateReply): void {
    this.text = reply.text
    this.interim = typeof reply.interim === 'string' ? reply.interim : ''
    const next = joined(this.text, this.interim)
    if (next === this.shown || next === '') return
    this.shown = next
    this.sink.transcript(next, false)
  }

  private emitFinal(text: string): void {
    if (text.trim() !== '') this.sink.transcript(text, true)
  }

  private fallBack(): void {
    const buffered = this.pending
    const stopped = this.stopRequested
    // Silent: the capture goes on, on the other transport, under the same owner.
    this.gen++
    this.pending = []
    this.pendingBytes = 0
    this.started = false
    this.stopRequested = false
    this.state = 'idle'
    this.releaseIdleWaiters()
    logger.info(this.logSource, 'dictation unavailable for this session: on-device voice instead')
    this.onFallback(buffered, stopped)
  }

  private async cancelQuietly(): Promise<void> {
    try {
      await this.channel.request({ op: 'cancel' }, DICTATE_AUDIO_TIMEOUT_MS)
    } catch {
      /* best effort: the session may be gone */
    }
  }

  private setState(state: VoiceState): void {
    this.state = state
    this.sink.state(state)
    if (state === 'idle') this.releaseIdleWaiters()
  }

  private releaseIdleWaiters(): void {
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  private cleanup(): void {
    this.gen++
    this.started = false
    this.stopRequested = false
    this.inFlight = false
    this.pending = []
    this.pendingBytes = 0
    this.setState('idle')
  }
}
