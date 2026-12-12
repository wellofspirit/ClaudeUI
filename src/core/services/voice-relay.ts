/**
 * Voice relay — the main process's half of voice input, for every client.
 *
 * Capture happens in a RENDERER: the desktop window and a remote web client run
 * the same Web Audio implementation (`renderer/src/lib/voice/`), which pushes
 * 16 kHz i16LE PCM here. The main process owns no microphone at all — it used to
 * load Claude Code's native `audio-capture` module for the desktop, which binds
 * the OS default input at start and exposes no device API, and that was the
 * reason to move. What is left here is the join: PUSHED audio from one capture
 * owner, fed into the session's voice transport ({@link VoiceTransport}): the
 * on-device worker's socket protocol ({@link VoiceStreamClient}, ADR-101), or
 * Claude Code's cloud dictation ({@link DictateVoiceClient}, ADR-127) — with
 * the transcripts routed back to that ONE owner.
 *
 * ## Capture owners
 *
 * An owner is an opaque KEY plus a DELIVERY strategy ({@link VoiceOwner}):
 *
 *  - a remote browser — key = its WebSocket `connectionId`, delivery = targeted
 *    `stream-ev` lane frames to that socket ({@link remoteVoiceOwner});
 *  - the desktop window — key = `desktop:<webContents.id>`, delivery =
 *    `voice:state` / `voice:transcript` sent to that window's webContents, and
 *    `voice:error` through the funnel ({@link desktopVoiceOwner}; see its
 *    `error` for why that one channel is different).
 *
 * The audio arrives on the owner's own wire — the `voice-audio` lane frame for a
 * socket, the `voice:audio` IPC message for the desktop window — and both land
 * in {@link VoiceRelayRegistry.feed} under the owner's key.
 *
 * ## The three rules that make it safe
 *
 * 1. **One capture per owner.** Starting voice for a second session stops the
 *    first. Not a limitation to work around — a client has one microphone, and a
 *    model where two captures on one owner could interleave would need
 *    per-frame stream identity for no user-visible gain.
 * 2. **Audio is refused unless a capture is live for that exact owner.** A stray
 *    or replayed audio frame is dropped in silence, with no answer — the same
 *    no-oracle discipline stale `term-input` follows: an error would tell a
 *    prober whether a capture exists.
 * 3. **Nothing about the audio is ever logged or audited.** Microphone content
 *    is keystrokes (security.md §Audit). The CONTROL verbs (`voice:start` /
 *    `voice:stop` remotely, `voice:start-recording` / `voice:stop-recording` on
 *    the desktop) run through the command registry and are audited like any
 *    other command, which is the honest line: who turned a microphone on and
 *    when is a security fact; what they said is not ours to record.
 *
 * ## Lifetime
 *
 * A capture dies with whatever it depends on, and every one of those is already
 * a signal we have:
 *  - the owner says stop;
 *  - the OWNER dies — a socket closes (including ADR-054's 4010 max-age cut,
 *    which closes it) or the desktop window's webContents is destroyed — and
 *    {@link VoiceRelayRegistry.releaseOwner} runs from the place that notices
 *    (`remote-server.ts`'s close handler; `main/ipc/voice-feed.ts`);
 *  - the TRANSPORT ends: the on-device worker's socket closes, or a Claude
 *    session's cli.js exits and rejects its `dictate` requests; either client
 *    cleans up, and the resulting `idle` transition retires the registry entry.
 *
 * ## Claude Code: dictation, else on-device
 *
 * A Claude session on a binary with ClaudeUI's patch answers a `dictate`
 * endpoint. When cli.js turns dictation down for good (no provider that can,
 * nonessential traffic off, not available here, or a binary without the patch),
 * the session is marked and THIS capture moves on-device with the audio it
 * already has: the owner sees nothing but a capture that works. cli.js has ONE
 * dictation slot per session, so a second owner starting on the same session
 * ends the first owner's capture (its text so far kept, with a notice), and a
 * start waits for a released capture to finish.
 */

import { emitEvent, sendToStreamConnection } from './sync-host'
import { logger } from './logger'
import { VoiceStartReported, VoiceStreamClient, type VoiceTransport } from './voice-stream-client'
import { DictateVoiceClient } from './dictate-voice-client'
import { VOICE_UNSUPPORTED, voiceRefusal } from './voice-gate'
import { isVoicePackMissing } from '../voice/local-voice-server'
import {
  VOICE_PACK_APPROX_BYTES,
  voicePackPlatformKey,
  voicePlatformUnsupportedMessage
} from '../../shared/voice-pack'
import type { ISession, VoiceEndpoint } from '../providers/ISession'
import type { SessionManager } from './session-manager'
import type { HostWindowHandle } from '../host'
import type { StreamEventFrame } from '../shared/sync/stream'
import type { VoiceNoticeAction, VoiceNoticeTone, VoiceState } from '../../shared/types'

const LOG_SOURCE = 'VoiceRelay'

/**
 * The notice that offers the speech-model download (ADR-101 §6). Words only for
 * the human: the pill's button keys on the `install-voice-pack` action, never on
 * this text.
 */
export const VOICE_PACK_MISSING_MESSAGE = `Voice input for this engine needs the on-device speech model (~${Math.round(VOICE_PACK_APPROX_BYTES / 1e6)} MB)`

/**
 * Cap on ONE decoded audio frame.
 *
 * The capture posts ~150 ms batches, which is 4800 bytes of 16 kHz i16LE mono —
 * 32 KB is a full second of audio and roughly seven times any honest frame, so
 * it bounds a hostile sender without constraining a real one. Bounded for the
 * same reason `MAX_STREAM_WATCH` is: the length is chosen by a client and the
 * work happens in the main process.
 */
export const MAX_VOICE_FRAME_BYTES = 32 * 1024

/** The notice for a dictation another window's start ended (one slot per Claude session). */
export const VOICE_MOVED_MESSAGE = 'Voice moved to another window'

// ---------------------------------------------------------------------------
// Owners
// ---------------------------------------------------------------------------

/** Where one owner's voice emissions go. Never carries audio. */
export interface VoiceDelivery {
  state(routingId: string, state: VoiceState): void
  transcript(routingId: string, text: string, isFinal: boolean): void
  /**
   * A voice message for the notice pill. The tone ALWAYS rides the wire as the
   * channel's third argument, so the renderer never infers it from the wording.
   * `action` is the button the pill offers with it, the fourth — likewise data,
   * never wording.
   */
  error(routingId: string, message: string, tone: VoiceNoticeTone, action?: VoiceNoticeAction): void
}

export interface VoiceOwner {
  /** Opaque, unique per owner; the key {@link VoiceRelayRegistry.feed} matches against. */
  readonly key: string
  /** The voice-server client's log tag, so the two kinds stay separable in the log. */
  readonly logSource: string
  readonly delivery: VoiceDelivery
}

/**
 * A remote browser: the socket that started the capture is the one the
 * transcripts go back to, as PASS-THROUGH lane frames carrying the channel and
 * args verbatim, so the web client dispatches them into the very same
 * per-channel listeners the desktop path feeds — `session-store`'s `voiceState`
 * / `voiceInterimTranscript`, and the mic's notice pill for a message (with its
 * tone). The transport moved; the meaning did not, and there is no second
 * interpretation of a transcript to drift.
 *
 * Its failures are TARGETED too, and therefore never touch the `voice:error`
 * ring entry the desktop raises. See the NOTE in `shared/sync/channels.ts`.
 */
export function remoteVoiceOwner(connectionId: string): VoiceOwner {
  const deliver = (channel: string, args: unknown[]): void => {
    const frame: StreamEventFrame = { type: 'stream-ev', channel, args }
    sendToStreamConnection(connectionId, frame)
  }
  return {
    key: connectionId,
    logSource: 'RemoteVoice',
    delivery: {
      state: (routingId, state) => deliver('voice:state', [routingId, state]),
      transcript: (routingId, text, isFinal) =>
        deliver('voice:transcript', [routingId, { text, isFinal }]),
      error: (routingId, message, tone, action) =>
        deliver(
          'voice:error',
          action ? [routingId, message, tone, action] : [routingId, message, tone]
        )
    }
  }
}

/**
 * The desktop owner key for a webContents. ONE derivation, shared by the start
 * (`session.ipc.ts`) and the audio feed (`main/ipc/voice-feed.ts`) — a mismatch
 * would drop every frame in silence, which is exactly what rule 2 is for.
 */
export function desktopVoiceOwnerKey(webContentsId: number): string {
  return `desktop:${webContentsId}`
}

/**
 * The desktop window.
 *
 * `voice:state` / `voice:transcript` are HOST-LOCAL (microphone capture belongs to
 * the window holding the microphone), so they go to this window's webContents
 * and nowhere else. Guarded: the window can be destroyed while a capture is still
 * finalizing (closed mid-transcription), and sending to a destroyed webContents
 * throws — which would surface as an uncaughtException. `isDestroyed?.()`
 * tolerates the plain test double.
 *
 * `voice:error` is the one channel that is NOT host-local, and goes through the
 * funnel instead. It is classified `replicated` (rings, reaches every client) —
 * an anomaly `shared/sync/channels.ts` records rather than papers over — and
 * since SyncCore phase 4c the desktop renderer subscribes to it on the sync
 * transport, so a targeted `webContents.send` would land nowhere. A remote
 * owner's errors never come through here and never enter the event lane at all.
 */
export function desktopVoiceOwner(win: HostWindowHandle): VoiceOwner {
  const wc = win.webContents
  // The ONE computed-channel window send, and every literal handed to it is
  // host-local — which is what sync-funnel-guard.test.ts checks of this file.
  const host = {
    send(channel: string, args: unknown[]): void {
      if (win.isDestroyed?.() || wc.isDestroyed?.()) return
      wc.send(channel, ...args)
    }
  }
  return {
    key: desktopVoiceOwnerKey(wc.id),
    logSource: 'DesktopVoice',
    delivery: {
      state: (routingId, state) => host.send('voice:state', [routingId, state]),
      transcript: (routingId, text, isFinal) =>
        host.send('voice:transcript', [routingId, { text, isFinal }]),
      error: (routingId, message, tone, action) =>
        emitEvent(
          'voice:error',
          action ? [routingId, message, tone, action] : [routingId, message, tone]
        )
    }
  }
}

// ---------------------------------------------------------------------------
// The voice-server client
// ---------------------------------------------------------------------------

/**
 * A capture whose audio is PUSHED in from a renderer rather than pulled from a
 * device.
 *
 * `startAudioSource` has nothing to start — by the time the start resolves, the
 * renderer is already producing frames, and any that arrived early were buffered
 * by the base class's pre-`ready` queue.
 */
class RelayVoiceClient extends VoiceStreamClient implements VoiceTransport {
  constructor(
    port: number,
    private readonly owner: VoiceOwner,
    /**
     * Read per emit, never copied: a brand-new session's routing id is REKEYED
     * when cli.js mints its id — usually mid-capture, because the first press is
     * what spawns cli.js. A copied id keeps emitting on the old key, which the
     * client drops.
     */
    private readonly getRoutingId: () => string,
    /** Called on every transition to `idle`, so the registry can retire us. */
    private readonly onIdle: () => void,
    /**
     * A fresh server endpoint for the one retry after a refused connect; only
     * given for the on-device server, whose worker idle-exits (see
     * {@link RelayVoiceClient.reacquireEndpoint}).
     */
    private readonly reacquire?: () => Promise<{
      port: number
      startFields?: Record<string, unknown>
    }>
  ) {
    super(port, owner.logSource)
  }

  /** One decoded PCM chunk from the owner. */
  feed(chunk: Buffer): void {
    this.pushAudio(chunk)
  }

  protected startAudioSource(): boolean {
    return true
  }

  protected stopAudioSource(): void {
    /* The source is the renderer; there is nothing local to switch off. */
  }

  /**
   * Unreachable today — {@link RelayVoiceClient.startAudioSource} cannot fail,
   * because there is no device here to refuse. Stated rather than left to a
   * default so the base class has no wording of its own to fall back on, and so
   * a future push source that CAN fail has an honest message waiting.
   */
  protected audioSourceFailureMessage(): string {
    return 'Failed to start audio capture.'
  }

  protected override async reacquireEndpoint(): Promise<{
    port: number
    startFields?: Record<string, unknown>
  } | null> {
    return this.reacquire ? this.reacquire() : null
  }

  protected emitState(state: VoiceState): void {
    this.owner.delivery.state(this.getRoutingId(), state)
    if (state === 'idle') this.onIdle()
  }

  protected emitTranscript(text: string, isFinal: boolean): void {
    this.owner.delivery.transcript(this.getRoutingId(), text, isFinal)
  }

  protected emitError(message: string, tone: VoiceNoticeTone = 'warn'): void {
    this.owner.delivery.error(this.getRoutingId(), message, tone)
  }
}

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

interface Entry {
  client: VoiceTransport
}

/** Holds a capture's frames while its on-device endpoint is acquired (a dictation's fallback). */
class CarryTransport implements VoiceTransport {
  readonly frames: Buffer[]
  stopped = false
  dead = false
  constructor(frames: Buffer[], stopped: boolean) {
    this.frames = [...frames]
    this.stopped = stopped
  }
  /** Never called: the fallback starts the real client with {@link frames}. */
  async startRecording(): Promise<void> {
    /* nothing to start: the frames wait for the on-device client */
  }
  feed(chunk: Buffer): void {
    if (!this.stopped && !this.dead) this.frames.push(chunk)
  }
  async stopRecording(): Promise<void> {
    this.stopped = true
  }
  destroy(): void {
    this.dead = true
  }
  currentState(): VoiceState {
    return this.dead ? 'idle' : 'connecting'
  }
}

/** One accepted start, for the paths that open its capture. */
interface CaptureArgs {
  session: ISession
  owner: VoiceOwner
  key: string
  routingId: () => string
  language: string
  opts: { preview?: boolean }
}

interface PendingStart {
  gen: number
  owner: VoiceOwner
  /** Read at cancellation, so a cancelled start reports idle under the live id. */
  routingId: () => string
}

export class VoiceRelayRegistry {
  private entries = new Map<string, Entry>()
  /**
   * Per owner, the start still awaiting the voice server (a first start spawns
   * cli.js — seconds). {@link VoiceRelayRegistry.stop} deletes it, so a start
   * that wakes without its generation here was cancelled and must not open a
   * capture nobody is holding.
   */
  private pendingStarts = new Map<string, PendingStart>()
  private startGen = 0
  /** Per Claude session, its dictation (cli.js has one slot). */
  private dictations = new WeakMap<ISession, { key: string; client: DictateVoiceClient }>()

  /**
   * Bind this owner's audio to `routingId`'s voice server and start relaying.
   *
   * Gated by `capabilities.voice`. Every engine can use the host's on-device
   * worker (ADR-101), which needs the speech pack — a start without it ends with
   * the download offer, not a throw (see below); Claude uses its cloud
   * dictation instead on a patched binary (ADR-127). Throws on refusal: unlike
   * the audio frames, the control verb is a request the caller is entitled to
   * an answer to.
   *
   * `opts.preview: false` turns the on-device server's live preview off for this
   * capture (the client's setting); cli.js ignores it.
   */
  async start(
    manager: SessionManager,
    owner: VoiceOwner,
    routingId: string,
    language?: string,
    opts: { preview?: boolean } = {}
  ): Promise<void> {
    if (typeof routingId !== 'string' || routingId === '') {
      throw new Error('voice:start requires a session id')
    }
    const session = manager.get(routingId)
    if (!session) throw new Error('No active session')
    const refusal = voiceRefusal(session)
    if (refusal) throw new Error(refusal)
    if (!session.voiceStartServer) throw new Error(VOICE_UNSUPPORTED)

    const key = owner.key
    const liveRoutingId = (): string => session.routingId

    // Registered before anything awaits, so a stop that lands at any point from
    // here on cancels this start. Overwriting also cancels an older start still
    // pending for this owner.
    const gen = ++this.startGen
    this.pendingStarts.set(key, { gen, owner, routingId: liveRoutingId })

    // One microphone per owner (rule 1). Stopping first also means a client that
    // lost track of its own state can always recover by starting again.
    // `endCapture`, not `stop`: that would cancel this very start.
    await this.endCapture(key)

    // Every owner hears `connecting` the moment its start is accepted, not only
    // once the voice server is reachable: a first press spawns cli.js — seconds
    // during which the mic should already read as live, on a phone as much as
    // on the desktop. Announced AFTER the previous capture has begun finalizing,
    // so its `processing` cannot land on top of this start's `connecting`; and
    // only if this start survived that await (a stop in it already said idle).
    if (this.pendingStarts.get(key)?.gen === gen) {
      owner.delivery.state(liveRoutingId(), 'connecting')
    }

    let server: VoiceEndpoint
    try {
      server = await session.voiceStartServer()
    } catch (err) {
      // Cancelled while spawning: the stop already answered; this is not its failure.
      if (this.pendingStarts.get(key)?.gen !== gen) return
      this.pendingStarts.delete(key)
      // The speech model is not installed: not a failure of the start but a step
      // the user has to take. The pill explains it and offers the download, so
      // there is nothing to throw (a rejected start would put a second, generic
      // message on top of it).
      if (isVoicePackMissing(err)) {
        owner.delivery.error(
          liveRoutingId(),
          VOICE_PACK_MISSING_MESSAGE,
          'warn',
          'install-voice-pack'
        )
        owner.delivery.state(liveRoutingId(), 'idle')
        return
      }
      owner.delivery.state(liveRoutingId(), 'idle')
      throw err
    }
    // A stop, a newer start or the owner going away landed during the spawn.
    if (this.pendingStarts.get(key)?.gen !== gen) return
    const capture: CaptureArgs = {
      session,
      owner,
      key,
      routingId: liveRoutingId,
      language: language && language !== '' ? language : 'en',
      opts
    }
    // A dictation may first wait for the session's previous one: it stays a
    // pending start (a stop or release still cancels it) until it opens.
    if (server.kind === 'dictate') return this.startDictation(capture, server, gen)
    this.pendingStarts.delete(key)
    await this.startSocket(capture, server, [], false, true)
  }

  /**
   * A socket capture (the on-device worker). `earlyBuffer` and `stopAfter`
   * carry a dictation's fallback: its audio so far, and a release that already
   * happened. `register: false` runs it with no registry entry: the owner
   * already let go, so it only finalizes.
   */
  private async startSocket(
    capture: CaptureArgs,
    server: Extract<VoiceEndpoint, { kind: 'socket' }>,
    earlyBuffer: Buffer[],
    stopAfter: boolean,
    register: boolean
  ): Promise<void> {
    const { session, owner, key, routingId: liveRoutingId, opts } = capture
    const { port } = server
    if (!port) {
      owner.delivery.state(liveRoutingId(), 'idle')
      throw new Error('Voice server failed to return a port')
    }

    // The on-device worker idle-exits, so the port just handed out can be dead by
    // the time the socket opens; the client asks for ONE fresh endpoint then.
    // Only that server has start fields (the token).
    const reacquire = server.startFields
      ? async (): Promise<{ port: number; startFields?: Record<string, unknown> }> => {
          try {
            const next = await session.voiceStartServer!()
            if (next.kind === 'dictate') throw new Error('Voice server failed to return a port')
            return { port: next.port, startFields: this.startFieldsFor(next, opts) }
          } catch (err) {
            // The pack was removed since the first answer: the same offer a first
            // start gets, and the client ends without a generic error on top.
            if (!isVoicePackMissing(err)) throw err
            owner.delivery.error(
              liveRoutingId(),
              VOICE_PACK_MISSING_MESSAGE,
              'warn',
              'install-voice-pack'
            )
            throw new VoiceStartReported()
          }
        }
      : undefined
    const client = new RelayVoiceClient(
      port,
      owner,
      liveRoutingId,
      () => {
        // Retire only if we are still the live entry: a stop-then-start in the same
        // tick would otherwise have the OLD client's idle transition delete the new
        // one's registration and silently drop every frame that follows.
        if (this.entries.get(key)?.client === client) this.entries.delete(key)
      },
      reacquire
    )
    if (register) this.entries.set(key, { client })

    try {
      await client.startRecording(capture.language, earlyBuffer, this.startFieldsFor(server, opts))
      if (stopAfter) await client.stopRecording()
    } catch (err) {
      if (this.entries.get(key)?.client === client) this.entries.delete(key)
      client.destroy()
      throw err
    }
  }

  /**
   * A Claude session's cloud dictation (ADR-127). cli.js has one dictation
   * slot: a released capture of this session finishes first; another owner's
   * live one ends with a notice, its text so far kept.
   */
  private async startDictation(
    capture: CaptureArgs,
    endpoint: Extract<VoiceEndpoint, { kind: 'dictate' }>,
    gen: number
  ): Promise<void> {
    const { session, owner, key, routingId: liveRoutingId } = capture
    const prior = this.dictations.get(session)
    if (prior && prior.client.currentState() !== 'idle') {
      if (prior.client.isEnding()) {
        await prior.client.whenIdle()
      } else {
        if (this.entries.get(prior.key)?.client === prior.client) this.entries.delete(prior.key)
        await prior.client.abandon(VOICE_MOVED_MESSAGE)
      }
    }
    // A stop, a release or a newer start landed during that wait: it already
    // answered `idle`, and nothing may open now.
    if (this.pendingStarts.get(key)?.gen !== gen) return
    this.pendingStarts.delete(key)
    const client: DictateVoiceClient = new DictateVoiceClient(
      endpoint.channel,
      {
        state: (state) => {
          owner.delivery.state(liveRoutingId(), state)
          if (state === 'idle' && this.entries.get(key)?.client === client) {
            this.entries.delete(key)
          }
        },
        transcript: (text, isFinal) => owner.delivery.transcript(liveRoutingId(), text, isFinal),
        error: (message, tone) => owner.delivery.error(liveRoutingId(), message, tone)
      },
      owner.logSource,
      (buffered, stopped) => {
        endpoint.unsupported()
        const live = this.entries.get(key)?.client === client
        void this.fallBackOnDevice(capture, buffered, stopped, live)
      }
    )
    this.dictations.set(session, { key, client })
    this.entries.set(key, { client })
    await client.startRecording(capture.language)
  }

  /**
   * The session cannot dictate: run the capture on the on-device worker with
   * the audio so far. Frames that arrive while its endpoint is acquired are
   * held ({@link CarryTransport}), so nothing the owner said is lost; a release
   * meanwhile still finalizes. `live`: the capture was still this owner's entry.
   */
  private async fallBackOnDevice(
    capture: CaptureArgs,
    buffered: Buffer[],
    stopped: boolean,
    live: boolean
  ): Promise<void> {
    const { session, owner, key, routingId: liveRoutingId } = capture
    const carry = new CarryTransport(buffered, stopped)
    if (live) this.entries.set(key, { client: carry })
    const fail = (message: string, action?: VoiceNoticeAction): void => {
      if (this.entries.get(key)?.client === carry) this.entries.delete(key)
      if (carry.dead) return
      owner.delivery.error(liveRoutingId(), message, 'warn', action)
      owner.delivery.state(liveRoutingId(), 'idle')
    }
    // No speech runtime on this host: say so rather than end in silence.
    if (voicePackPlatformKey() === null) return fail(voicePlatformUnsupportedMessage())
    let server: VoiceEndpoint
    try {
      server = await session.voiceStartServer!()
    } catch (err) {
      if (isVoicePackMissing(err)) return fail(VOICE_PACK_MISSING_MESSAGE, 'install-voice-pack')
      logger.warn(LOG_SOURCE, `on-device voice failed to start: ${(err as Error).message}`)
      return fail(`Failed to start voice: ${(err as Error).message}`)
    }
    if (server.kind === 'dictate') return fail('Voice server failed to return a port')
    // The owner died meanwhile, or started again (which replaced the entry).
    if (carry.dead) return
    const stillOurs = this.entries.get(key)?.client === carry
    if (live && !stillOurs && !carry.stopped) return
    if (stillOurs) this.entries.delete(key)
    try {
      await this.startSocket(capture, server, carry.frames, carry.stopped, !carry.stopped)
    } catch (err) {
      logger.warn(LOG_SOURCE, `on-device voice failed to start: ${(err as Error).message}`)
    }
  }

  /** The server's own start fields, plus `preview: false` when this capture opted out. */
  private startFieldsFor(
    server: { startFields?: Record<string, unknown> },
    opts: { preview?: boolean }
  ): Record<string, unknown> {
    return { ...server.startFields, ...(opts.preview === false ? { preview: false } : {}) }
  }

  /**
   * One inbound audio frame for `ownerKey`.
   *
   * Silent about everything: no capture, an oversized payload and undecodable
   * base64 all return without an answer and without logging the payload. The
   * only thing worth a log line is the oversize case, and it says the size and
   * nothing else — a length is already more than we would print about audio if
   * it were not needed to diagnose a client that batches wrong.
   */
  feed(ownerKey: string, dataB64: unknown): void {
    const entry = this.entries.get(ownerKey)
    if (!entry) return
    if (typeof dataB64 !== 'string' || dataB64 === '') return
    // Bound BEFORE decoding: base64 is 4 characters per 3 bytes, so this refuses
    // an over-budget frame without ever allocating its buffer.
    if (dataB64.length > Math.ceil(MAX_VOICE_FRAME_BYTES / 3) * 4) {
      logger.warn(LOG_SOURCE, `Dropped an oversized voice frame (${dataB64.length} b64 chars)`)
      return
    }
    const chunk = Buffer.from(dataB64, 'base64')
    // Undecodable base64 decodes to nothing — dropped like any other frame we
    // cannot use, and not worth a log line a prober could provoke at will.
    if (chunk.length === 0) return
    // The character-count gate above is one BOUNDARY sample coarse (base64 packs
    // 3 bytes into 4 chars, so the last group can carry up to two bytes past the
    // budget). This is the exact one.
    if (chunk.length > MAX_VOICE_FRAME_BYTES) {
      logger.warn(LOG_SOURCE, `Dropped an oversized voice frame (${chunk.length} bytes)`)
      return
    }
    entry.client.feed(chunk)
  }

  /**
   * End this owner's capture, if it has one. Idempotent, and awaited by the stop
   * verb so the client knows the stop has landed — finalization begins now, or
   * at `ready` for a capture released before the stream was up (the drain in
   * `VoiceStreamClient`), and the remaining transcripts arrive asynchronously.
   */
  async stop(ownerKey: string): Promise<void> {
    const pending = this.pendingStarts.get(ownerKey)
    this.pendingStarts.delete(ownerKey)
    // The owner was told `connecting` for a start that will now never open; a
    // release must always leave it idle.
    if (pending) pending.owner.delivery.state(pending.routingId(), 'idle')
    await this.endCapture(ownerKey)
  }

  /** Finalize this owner's live capture, leaving any pending start alone. */
  private async endCapture(ownerKey: string): Promise<void> {
    const entry = this.entries.get(ownerKey)
    if (!entry) return
    this.entries.delete(ownerKey)
    await entry.client.stopRecording()
  }

  /**
   * The owner died (a socket closed — including ADR-054's 4010 max-age cut — or
   * the desktop window's webContents was destroyed). Tear the capture down
   * without waiting on finalization: there is nobody left to deliver a
   * transcript to, and the point is that no authority outlives its owner.
   */
  releaseOwner(ownerKey: string): void {
    this.pendingStarts.delete(ownerKey)
    const entry = this.entries.get(ownerKey)
    if (!entry) return
    this.entries.delete(ownerKey)
    entry.client.destroy()
  }

  /** Is a capture live for this owner? Diagnostics + tests. */
  isCapturing(ownerKey: string): boolean {
    return this.entries.has(ownerKey)
  }

  /** Drop every capture. Test seam only. */
  clearForTests(): void {
    for (const ownerKey of [...this.entries.keys()]) this.releaseOwner(ownerKey)
    this.pendingStarts.clear()
  }
}

/** The one registry both transports feed. */
export const voiceRelay = new VoiceRelayRegistry()
