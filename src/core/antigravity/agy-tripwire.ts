/**
 * The runtime tripwire of the Antigravity approval gate (ADR-126; design round 1 B1, round 2
 * H1–H4). agy runs no hook at all when its `hooks.json` does not parse, and would then run every
 * call unchecked: the session watches the tool calls agy reports over ACP and stops everything the
 * moment one shows that the gate was bypassed or ignored.
 *
 * Ids are ACP's: a root call is `call_<n>`, a child's `<child conversation>:call_<n>` (the hook's
 * `(conversationId, toolCall.id)`, flattened as agy flattens it into the parent).
 *
 * - H1: the gate marks a call when its hook request arrives, before answering. A post-hook event
 *   for an unmarked call trips at once: `pending`, a permission request (answered deny by the
 *   session first), a terminal status. `in_progress` comes before agy runs hooks, so it only arms a
 *   check after a grace period (re-armed while a card is open: a human holds agy's queue). When the
 *   grace runs out the hooks file is checked: broken, the session trips; sound, the grace is
 *   extended once, to agy's own 30 s hook limit and a margin (a user's slow hook may run before
 *   ours). Agy runs the hooks before its own argument checks (capture 95: a read of a missing file
 *   reached the hook first), so a call agy fails is still marked.
 * - H2: armed by the session once its handshake is done; the session never replays history on
 *   this connection (resume sends none, cold loads use another process).
 * - H3: a `failed` call whose output is agy's own plain-string text for another hook stopping it
 *   ("tool call denied by pre-tool hook: …", on an allowlisted built-in only) is not a bypass:
 *   an earlier hook in the chain ended it before ours ran. Nor is a `failed` call while the user's stop is pending (agy fails the running
 *   call on a cancel, before its hooks may have run). A rejected permission request also cancels
 *   never-started siblings in that prompt (trip-r1/r4): a lone failed announcement, without output.
 * - H4: a call the gate answered `force_ask` that ends without a permission request, or one it
 *   answered `deny` that completes, trips.
 */
import { AGY_GATE_UNAVAILABLE } from './agy-hook-source'
import type { AgyHookDecision } from './agy-gate-verdict'

/** H1's grace for `in_progress` (agy emits it before running the hooks). */
export const AGY_TRIP_GRACE_MS = 5_000

/** The grace once extended (from `in_progress`): agy's 30 s hook limit plus a margin. */
export const AGY_TRIP_EXTENDED_GRACE_MS = 35_000

interface CallRecord {
  decision?: AgyHookDecision
  /** agy raised a permission request for it. */
  asked: boolean
}

export interface AgyToolEvent {
  sessionUpdate?: unknown
  content?: unknown
  toolCallId?: unknown
  status?: unknown
  name?: unknown
  rawOutput?: unknown
}

export interface AgyTripwireOptions {
  onTrip: (reason: string) => void
  /** A card is open: a call queued behind it may not have reached its hooks yet. */
  cardsOpen?: () => boolean
  /** Why the hooks file would not load now, or undefined (checked when a grace runs out). */
  verify?: () => string | undefined
  graceMs?: number
  extendedGraceMs?: number
}

const HOOK_DENIED = 'tool call denied by pre-tool hook:'
// H3 is an exception, not tool classification. New names must not inherit it; never trust
// external output (including MCP and web tools) to identify a pre-execution failure.
const H3_BUILTINS: ReadonlySet<string> = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'run_command',
  // Not `send_command_input` / `command_status`: they return a running process's text and no
  // capture shows their failed frame, so their output could imitate the denial.
  'manage_task',
  'update_steps',
  'invoke_subagent',
  'send_message'
])

/** agy's own plain-string words when an earlier hook in the chain stopped the call (H3). */
function otherHookStopped({ name, rawOutput }: AgyToolEvent): boolean {
  return (
    typeof name === 'string' &&
    H3_BUILTINS.has(name) &&
    typeof rawOutput === 'string' &&
    rawOutput.startsWith(HOOK_DENIED)
  )
}

/** The ACP id of a hook call: the root's own id, a child's prefixed with its conversation. */
export function acpToolCallId(
  conversationId: string,
  rootConversationId: string,
  toolCallId: string
): string {
  return conversationId === rootConversationId ? toolCallId : `${conversationId}:${toolCallId}`
}

export class AgyTripwire {
  private readonly calls = new Map<string, CallRecord>()
  private readonly ended = new Set<string>()
  /** Seen on ACP (including request_permission), independent of the hook's receipt. */
  private readonly seenOnAcp = new Set<string>()
  private rejectedInPrompt = false
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private armed = false
  private stopping = false
  private tripped = false
  private readonly graceMs: number
  private readonly extendedGraceMs: number
  /**
   * Calls whose grace has been extended once (dropped when the call is seen or ends). `calls` and
   * `ended` are kept for the process's life: bounded by its tool calls.
   */
  private readonly extended = new Set<string>()

  constructor(private readonly opts: AgyTripwireOptions) {
    this.graceMs = opts.graceMs ?? AGY_TRIP_GRACE_MS
    this.extendedGraceMs = Math.max(
      opts.extendedGraceMs ?? AGY_TRIP_EXTENDED_GRACE_MS,
      this.graceMs
    )
  }

  /** Live traffic from here on (H2). */
  arm(): void {
    this.armed = true
  }

  /** The user's stop is pending: a call agy fails for it is not a bypass. */
  setStopping(stopping: boolean): void {
    this.stopping = stopping
    if (stopping) this.clearTimers()
  }

  rejectAnswered(): void {
    this.rejectedInPrompt = true
  }

  promptAnswered(): void {
    this.rejectedInPrompt = false
  }

  /** The gate received the hook request for this call (before answering). */
  received(acpId: string): void {
    if (!this.calls.has(acpId)) this.calls.set(acpId, { asked: false })
    this.clearTimer(acpId)
    this.extended.delete(acpId)
  }

  /** The gate's answer for a call it received. */
  decided(acpId: string, decision: AgyHookDecision): void {
    const record = this.calls.get(acpId) ?? { asked: false }
    record.decision = decision
    this.calls.set(acpId, record)
  }

  seen(acpId: string): boolean {
    return this.calls.has(acpId)
  }

  decisionOf(acpId: string): AgyHookDecision | undefined {
    return this.calls.get(acpId)?.decision
  }

  /**
   * agy asks the client about a call. False when the gate never saw it: the session answers the
   * request deny, then trips the gate (H1: never a card for such a call).
   */
  permissionRequested(acpId: string): boolean {
    this.seenOnAcp.add(acpId)
    const record = this.calls.get(acpId)
    if (!record) return false
    record.asked = true
    return true
  }

  /** A `tool_call` / `tool_call_update` from the live connection. */
  toolEvent(event: AgyToolEvent): void {
    if (!this.armed || this.tripped) return
    const acpId = typeof event.toolCallId === 'string' ? event.toolCallId : ''
    if (acpId === '') return
    const firstFrame = !this.seenOnAcp.has(acpId)
    this.seenOnAcp.add(acpId)
    const status = event.status
    const record = this.calls.get(acpId)
    if (status === 'in_progress') {
      if (!record && !this.ended.has(acpId) && !this.timers.has(acpId) && !this.stopping) {
        this.armGrace(acpId)
      }
      return
    }
    if (status === 'pending') {
      if (!record) {
        this.trip(
          `${acpId} is waiting for approval although ClaudeUI's permission gate never saw it`
        )
      }
      return
    }
    if (status !== 'completed' && status !== 'failed') return
    this.clearTimer(acpId)
    this.extended.delete(acpId)
    // trip-r1/r4: agy never started this queued call, so no hook could have run. Do not
    // mark it ended: a later completion for the same id would disprove this explanation.
    if (
      !record &&
      firstFrame &&
      this.rejectedInPrompt &&
      event.sessionUpdate === 'tool_call' &&
      status === 'failed' &&
      !Object.hasOwn(event, 'rawOutput') &&
      !Object.hasOwn(event, 'content')
    )
      return
    if (this.ended.has(acpId)) return
    this.ended.add(acpId)
    const excused = status === 'failed' && (otherHookStopped(event) || this.stopping)
    if (!record) {
      if (!excused) {
        // On MCP the denial text itself is untrusted. Stop without claiming the call ran.
        const reportedHookFailure =
          status === 'failed' &&
          typeof event.rawOutput === 'string' &&
          event.rawOutput.startsWith(`${HOOK_DENIED} ${AGY_GATE_UNAVAILABLE}`)
        this.trip(
          reportedHookFailure
            ? `${acpId} reported that ClaudeUI's permission gate hook could not run; the gate never saw the call`
            : `${acpId} ran although ClaudeUI's permission gate never saw it`
        )
      }
      return
    }
    if (record.decision === 'deny' && status === 'completed') {
      this.trip(`${acpId} completed although ClaudeUI's permission gate denied it`)
      return
    }
    if (record.decision === 'force_ask' && !record.asked && !excused) {
      this.trip(`${acpId} ran without the approval ClaudeUI's permission gate required`)
    }
  }

  /** Stop the timers; nothing trips afterwards. */
  dispose(): void {
    this.tripped = true
    this.clearTimers()
  }

  private armGrace(acpId: string, waitMs = this.graceMs): void {
    const timer = setTimeout(() => {
      this.timers.delete(acpId)
      if (this.tripped || this.calls.has(acpId) || this.ended.has(acpId) || this.stopping) return
      if (this.opts.cardsOpen?.()) {
        this.armGrace(acpId, waitMs)
        return
      }
      if (!this.extended.has(acpId)) {
        const problem = this.opts.verify?.()
        if (problem !== undefined) {
          this.trip(problem)
          return
        }
        // The file is sound: a slow hook ahead of ours may still be running.
        this.extended.add(acpId)
        this.armGrace(acpId, this.extendedGraceMs - this.graceMs)
        return
      }
      this.trip(
        `${acpId} started ${Math.round(this.extendedGraceMs / 1000)} s ago and ClaudeUI's permission gate has not seen it`
      )
    }, waitMs)
    timer.unref?.()
    this.timers.set(acpId, timer)
  }

  private clearTimer(acpId: string): void {
    const timer = this.timers.get(acpId)
    if (timer) clearTimeout(timer)
    this.timers.delete(acpId)
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private trip(reason: string): void {
    if (this.tripped) return
    this.tripped = true
    this.clearTimers()
    this.opts.onTrip(reason)
  }
}
