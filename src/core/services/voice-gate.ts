/**
 * Why a session cannot take voice input — the wording of the refusal that the
 * desktop IPC (`voice:start-recording`) and the remote `voice:start` verb give
 * (both through `voice-relay.ts`, which re-checks it).
 *
 * The decision itself is `session.capabilities.voice` and nothing else. This
 * only picks the words: for opencode, pi and Antigravity that flag is false
 * exactly when the host has no speech runtime, and for Claude when, on top of
 * that, its binary cannot dictate (no ClaudeUI patch, ADR-127;
 * `ClaudeSession.capabilities`) — "Provider does not support voice" would
 * misdescribe both.
 */
import type { EngineId } from '../../shared/types'
import { voicePlatformUnsupportedMessage } from '../../shared/voice-pack'

export interface VoiceGatedSession {
  readonly engineId?: EngineId
  readonly capabilities: { readonly voice: boolean }
}

export const VOICE_UNSUPPORTED = 'Provider does not support voice'

/** Claude with neither cloud dictation nor an on-device runtime on this host. */
export function claudeVoiceUnavailableMessage(): string {
  return `Cloud voice needs ClaudeUI's copy of Claude Code, and ${voicePlatformUnsupportedMessage().replace(/^On-device/, 'on-device')}`
}

/** The engines whose voice is the host's on-device worker (ADR-101). */
const ON_DEVICE_ENGINES: ReadonlySet<EngineId> = new Set<EngineId>([
  'opencode',
  'pi',
  'antigravity'
])

/**
 * The refusal message for `session`, or null when it can take voice input.
 *
 * For an on-device engine the flag is static `true` narrowed by the host's
 * platform, so `false` can only mean this host has no speech runtime — say so,
 * rather than "Provider does not support voice", which would be untrue.
 */
export function voiceRefusal(session: VoiceGatedSession): string | null {
  if (session.capabilities.voice) return null
  if (session.engineId === 'claude') return claudeVoiceUnavailableMessage()
  if (session.engineId && ON_DEVICE_ENGINES.has(session.engineId)) {
    return voicePlatformUnsupportedMessage()
  }
  return VOICE_UNSUPPORTED
}
