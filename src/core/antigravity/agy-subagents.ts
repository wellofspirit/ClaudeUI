/** A single live turn's subagents (ADR-040/073). Only a successful root ACP invoke creates a
 * task. The hook sees the child even when auto mode sends no child tool calls over ACP; the
 * identity in its first inbox file links the two independent streams (cap 181). No gate access. */
import type { PendingApproval, TaskStartedData } from '../../shared/types'
import type { SessionEventData } from '../shared/sync/events'
import { isAgyConversationId } from './agy-ids'

type TaskChannel = 'session:task-started' | 'session:task-progress' | 'session:task-notification'
type Payload = Readonly<Record<string, unknown>>
interface TrackerOptions {
  rootConversationId: string
  readInvokeId: (child: string) => Promise<string | null>
  emit: <C extends TaskChannel>(channel: C, data: SessionEventData<C>) => void
  log: (message: string) => void
}
type Task = { start: TaskStartedData; done: boolean; summary: string; toolUses: number }
type Child = {
  id: string
  task?: Task
  observed: boolean
  invokeId?: string
  parent?: unknown
  expired?: boolean
  deadline?: ReturnType<typeof setTimeout>
  retry?: ReturnType<typeof setTimeout>
  pending: ((task: Task) => void)[]
  idle?: boolean
}
const isObject = (v: unknown): v is Payload => !!v && typeof v === 'object' && !Array.isArray(v)
const MAX_CHILDREN = 256
const MAX_PENDING = 256

export class AgySubagentTracker {
  private readonly tasks = new Map<string, Task>()
  private readonly children = new Map<string, Child>()
  private ended = false

  constructor(private readonly opts: TrackerOptions) {}

  /** Call only for invoke_subagent's successful root ACP terminal result, not its pending frame. */
  spawn(toolUseId: string, input: Payload = {}): void {
    if (this.ended || !toolUseId || toolUseId.includes(':') || this.tasks.has(toolUseId)) return
    const start: TaskStartedData = {
      toolUseId,
      taskId: toolUseId,
      taskType: typeof input.TypeName === 'string' && input.TypeName ? input.TypeName : 'subagent',
      ...(typeof input.Role === 'string' && input.Role ? { description: input.Role } : {}),
      startedAt: Date.now(),
      wakesParent: false
    }
    this.tasks.set(toolUseId, { start, done: false, summary: '', toolUses: 0 })
    this.opts.emit('session:task-started', start)
    // The inbox file can precede the terminal frame for this invoke.
    this.linkReady()
  }

  onConversationSeen(id: string, payload: Payload): void {
    if (
      payload.rootConversationId !== this.opts.rootConversationId ||
      payload.conversationId !== id
    )
      return
    const call = payload.toolCall
    if (!isObject(call) || typeof call.name !== 'string' || !call.name) return
    const child = this.child(id)
    if (!child || child.idle) return
    this.observe(child)
    const name = call.name
    const args = call.args
    const report =
      name === 'send_message' &&
      isObject(args) &&
      args.Recipient === this.opts.rootConversationId &&
      typeof args.Message === 'string'
        ? args.Message
        : undefined
    this.whenLinked(child, (task) => {
      if (report !== undefined) task.summary = report
      const durationMs = Math.max(0, Date.now() - task.start.startedAt!)
      this.opts.emit('session:task-progress', {
        toolUseId: task.start.toolUseId,
        lastToolName: name,
        elapsedTimeSeconds: Math.floor(durationMs / 1000),
        usage: { totalTokens: 0, toolUses: ++task.toolUses, durationMs }
      })
    })
  }

  onRecord(event: 'PostToolUse' | 'Stop', payload: Payload): void {
    if (
      event !== 'Stop' ||
      payload.fullyIdle !== true ||
      payload.rootConversationId !== this.opts.rootConversationId ||
      !isAgyConversationId(payload.conversationId)
    )
      return
    const child = this.child(payload.conversationId)
    if (!child || child.idle) return
    this.observe(child)
    child.idle = true
    if (child.task) this.finish(child.task, 'completed')
  }

  /** An MCP record's parent hint is not a call id. It can rule out the root's FIFO, never
   * choose between two invokes. Metadata alone neither spawns nor observes a child. */
  onMcpMeta(meta: Payload): void {
    const id = meta['antigravity.google/conversation_id']
    if (
      !isAgyConversationId(id) ||
      typeof meta['antigravity.google/parent_conversation_id'] !== 'string'
    )
      return
    const child = this.child(id)
    if (child) child.parent = meta['antigravity.google/parent_conversation_id']
  }

  /** Route only the child ACP message/result's presentation. Its approval still uses its wire id. */
  routeChild(id: string, deliver: (invokeId: string) => void): void {
    const child = this.child(id)
    if (child?.task) deliver(child.task.start.toolUseId)
    else if (child) this.whenLinked(child, (task) => deliver(task.start.toolUseId))
  }

  agentFor(id: string): PendingApproval['agent'] {
    const start = this.children.get(id)?.task?.start
    return start
      ? { agentId: id, label: start.description || start.taskType, subagentType: start.taskType }
      : undefined
  }

  /** For a rejected child call there is neither a Stop nor a report. agy holds the root
   * prompt open until the children exit, so close any remaining tasks when the TURN ends. */
  endTurn(): void {
    this.close('completed')
  }
  /** Interrupt/cancel/crash/restart: this tracker is permanently inert, including late I/O. */
  stop(): void {
    this.close('stopped')
  }

  private close(status: 'completed' | 'stopped'): void {
    this.ended = true
    for (const child of this.children.values()) {
      clearTimeout(child.retry)
      clearTimeout(child.deadline)
    }
    for (const task of this.tasks.values()) this.finish(task, status)
    this.children.clear()
    this.tasks.clear()
  }

  private finish(task: Task, status: 'completed' | 'stopped'): void {
    if (task.done) return
    task.done = true
    this.opts.emit('session:task-notification', {
      taskId: task.start.taskId,
      toolUseId: task.start.toolUseId,
      status,
      summary: status === 'completed' ? task.summary : '',
      outputFile: ''
    })
  }

  private child(id: string): Child | undefined {
    if (this.ended || !isAgyConversationId(id) || id === this.opts.rootConversationId)
      return undefined
    let child = this.children.get(id)
    if (!child && this.children.size < MAX_CHILDREN) {
      child = { id, observed: false, pending: [] }
      this.children.set(id, child)
    }
    return child
  }

  private whenLinked(child: Child, apply: (task: Task) => void): void {
    if (child.task) {
      if (!child.task.done) apply(child.task)
    } else if (child.pending.length < MAX_PENDING) child.pending.push(apply)
  }

  private observe(child: Child): void {
    if (child.observed) return
    child.observed = true
    child.deadline = setTimeout(() => {
      clearTimeout(child.retry)
      child.expired = true
      this.linkReady()
    }, 1000)
    child.deadline.unref?.()
    void this.readLink(child)
  }

  private async readLink(child: Child): Promise<void> {
    let id: string | null = null
    try {
      id = await this.opts.readInvokeId(child.id)
    } catch {
      /* unreadable is no evidence */
    }
    if (this.ended || child.expired) return
    if (!id) {
      child.retry = setTimeout(() => void this.readLink(child), 50)
      child.retry.unref?.()
      return
    }
    clearTimeout(child.deadline)
    child.invokeId = id
    this.linkReady()
  }

  private linkReady(): void {
    // Don't let a missing inbox steal another parallel child's exact match just because
    // its I/O completed first. Resolve proven links first, then guess in insertion order.
    const pending = [...this.children.values()].filter((c) => c.observed && !c.task)
    for (const child of pending) if (child.invokeId) this.tryLink(child)
    if (pending.some((c) => !c.invokeId && !c.expired)) return
    for (const child of pending) if (child.expired) this.tryLink(child)
  }

  private tryLink(child: Child): void {
    if (child.task || !child.observed) return
    let task: Task | undefined
    if (child.invokeId) task = this.tasks.get(child.invokeId)
    else if (
      child.expired &&
      (child.parent === undefined || child.parent === this.opts.rootConversationId)
    ) {
      task = [...this.tasks.values()].find((t) => t.start.taskId === t.start.toolUseId && !t.done)
      if (task)
        this.opts.log(
          `Antigravity: guessing child ${child.id} belongs to ${task.start.toolUseId} by FIFO (no spawn inbox file)`
        )
    }
    if (!task || task.done || task.start.taskId !== task.start.toolUseId) return
    child.task = task
    task.start = { ...task.start, taskId: child.id }
    this.opts.emit('session:task-started', task.start)
    for (const apply of child.pending.splice(0)) apply(task)
    if (child.idle) this.finish(task, 'completed')
  }
}
