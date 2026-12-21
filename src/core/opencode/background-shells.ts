/**
 * opencode background shells as roster tasks (ADR-073 §7): the `local_bash` records Claude's
 * backgrounded Bash commands get, for a `shell` call that runs in the background.
 *
 * Wire (opencode 2.6.5, `core/src/tool/plugin/shell.ts`, live-probed): a call run with
 * `background: true`, or moved there when its foreground timeout passed, SETTLES at once with
 * `metadata: { status: "running", shellID, pid }`. Its end is `shell.exited { id, exit?, status }`
 * (`core/src/shell.ts` `finish()` / `forget()`), published on every end whoever caused it. The
 * `<background-result kind="shell">` notice the model gets is not an end signal: a quiet cancel,
 * a `wait` that took the result and teardown all skip it. `shell.exited` carries no session, so
 * an end is matched here by shell id; ids this session never backgrounded are ignored.
 *
 * Pure bookkeeping: the event mapper registers and ends shells and emits what this returns;
 * `OpencodeSession` reads where a shell lives for its output, Stop and reconnect check.
 */
import type { TaskNotification, TaskStartedData } from '../../shared/types'

export type ShellExitStatus = 'running' | 'exited' | 'timeout' | 'killed'

/** `shell.exited`'s data, or what `GET /api/shell/{id}` says after a feed gap. */
export interface ShellEnd {
  readonly id: string
  readonly status: ShellExitStatus
  readonly exit?: number
}

export interface BackgroundShell {
  readonly shellID: string
  /** The call that ran the command: the roster row's key. */
  readonly toolUseId: string
  readonly command: string
  readonly startedAt: number
  /**
   * The location the shell was started in (the settling event's `location`). Shell routes are
   * location-scoped, and the session may have moved since. Absent when it was read back from rows.
   */
  readonly directory?: string
  ended: boolean
}

/** Ends seen before their shell registered, kept so a late registration still ends. */
const RECENT_END_LIMIT = 64

export class BackgroundShellTracker {
  private readonly byShell = new Map<string, BackgroundShell>()
  private readonly byCall = new Map<string, BackgroundShell>()
  private readonly unclaimedEnds = new Map<string, ShellEnd>()

  /**
   * A shell call settled as backgrounded. Returns its task start, and its end too when
   * `shell.exited` raced ahead of the settle. Null for a shell already registered.
   */
  register(input: Omit<BackgroundShell, 'ended'>): {
    started: TaskStartedData
    ended?: TaskNotification
  } | null {
    if (this.byShell.has(input.shellID) || this.byCall.has(input.toolUseId)) return null
    const shell: BackgroundShell = { ...input, ended: false }
    this.byShell.set(shell.shellID, shell)
    this.byCall.set(shell.toolUseId, shell)
    const started = startedData(shell)
    const early = this.unclaimedEnds.get(shell.shellID)
    if (!early) return { started }
    this.unclaimedEnds.delete(shell.shellID)
    const ended = this.end(early)
    return ended ? { started, ended } : { started }
  }

  /** A shell ended: its terminal notification, once. Null for an unknown, ended or running one. */
  end(end: ShellEnd): TaskNotification | null {
    if (end.status === 'running') return null
    const shell = this.byShell.get(end.id)
    if (!shell) {
      this.unclaimedEnds.delete(end.id)
      this.unclaimedEnds.set(end.id, end)
      if (this.unclaimedEnds.size > RECENT_END_LIMIT)
        this.unclaimedEnds.delete(this.unclaimedEnds.keys().next().value as string)
      return null
    }
    if (shell.ended) return null
    shell.ended = true
    const status = terminalStatus(end)
    return {
      taskId: shell.shellID,
      toolUseId: shell.toolUseId,
      status,
      outputFile: '',
      summary: shellSummary(shell.command, end),
      runIndex: 1,
      isBackgrounded: true
    }
  }

  /** The task start again, for a shell still running after a gap (a disconnect cleared the record). */
  restart(shellID: string): TaskStartedData | null {
    const shell = this.byShell.get(shellID)
    return shell && !shell.ended ? startedData(shell) : null
  }

  /** The shell `toolUseId` backgrounded, running or ended. */
  ofCall(toolUseId: string): BackgroundShell | undefined {
    return this.byCall.get(toolUseId)
  }

  live(): BackgroundShell[] {
    return [...this.byShell.values()].filter((shell) => !shell.ended)
  }

  hasLive(): boolean {
    for (const shell of this.byShell.values()) if (!shell.ended) return true
    return false
  }
}

function startedData(shell: BackgroundShell): TaskStartedData {
  return {
    toolUseId: shell.toolUseId,
    taskId: shell.shellID,
    taskType: 'local_bash',
    runIndex: 1,
    startedAt: shell.startedAt,
    isBackgrounded: true,
    // Its end queues the model a `<background-result>` that starts a turn.
    wakesParent: true,
    ...(shell.command ? { description: shell.command } : {})
  }
}

export function terminalStatus(end: ShellEnd): TaskNotification['status'] {
  if (end.status === 'killed') return 'stopped'
  return end.status === 'exited' && end.exit === 0 ? 'completed' : 'failed'
}

/** Claude's wording for a background command's end (`task-notification-xml.ts`). */
export function shellSummary(command: string, end: ShellEnd): string {
  const subject = `Background command "${command}"`
  if (end.status === 'killed') return `${subject} was stopped`
  if (end.status === 'timeout') return `${subject} was stopped at its timeout`
  if (end.exit === 0) return `${subject} completed (exit code 0)`
  return end.exit === undefined
    ? `${subject} failed`
    : `${subject} failed with exit code ${end.exit}`
}
