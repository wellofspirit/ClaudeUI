/**
 * A scripted ACP agent over in-memory streams, for the spawn-free AcpConnection/AcpClient specs:
 * the test writes the agent's stdout/stderr and reads what the client sent to its stdin.
 */
import { EventEmitter } from 'node:events'
import { PassThrough, type Writable } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { AcpConnection } from '../AcpConnection'

/** Lets queued stream events run (PassThrough delivers asynchronously). */
export const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export class FakeAgent {
  /** Agent → client. */
  readonly stdout = new PassThrough()
  /** Client → agent. */
  readonly stdin = new PassThrough()
  readonly stderr = new PassThrough()
  /** Every frame the client wrote, parsed, in order. */
  readonly received: Array<Record<string, any>> = []
  stdinEnded = false
  private cursor = 0
  private buffer = ''
  /** Everyone awaiting next(): woken together on each chunk, each re-checks for its frame. */
  private waiters: Array<() => void> = []

  constructor() {
    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk: string) => {
      this.buffer += chunk
      let newline = this.buffer.indexOf('\n')
      while (newline !== -1) {
        this.received.push(JSON.parse(this.buffer.slice(0, newline)))
        this.buffer = this.buffer.slice(newline + 1)
        newline = this.buffer.indexOf('\n')
      }
      for (const wake of this.waiters.splice(0)) wake()
    })
    this.stdin.on('end', () => {
      this.stdinEnded = true
    })
  }

  /** Write one frame to the client. */
  send(message: object): void {
    this.stdout.write(JSON.stringify(message) + '\n')
  }

  /** Write raw text to the client (framing tests). */
  raw(text: string): void {
    this.stdout.write(text)
  }

  /**
   * The next frame the client sent that no next() has taken yet. Concurrent callers each get a
   * distinct frame, in call order.
   */
  async next(): Promise<Record<string, any>> {
    while (this.received.length <= this.cursor) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    return this.received[this.cursor++]
  }

  /** Close the agent's output streams (what a dying process does). */
  end(): void {
    this.stdout.end()
    this.stderr.end()
  }
}

/**
 * A pid no OS can hand out (Linux caps pids at 2^22, macOS below 100 000): `AcpConnection` reads
 * the real process table for its agent's tree on dispose and kill, so a fake agent's pid must
 * never be a real process.
 */
export const FAKE_PID_BASE = 2 ** 22 + 1_000

/** Stands in for the agent's ChildProcess: only what AcpConnection reads (pid, events). */
export class FakeChild extends EventEmitter {
  pid: number | undefined = FAKE_PID_BASE

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal)
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess
  }
}

/** `writable` replaces the agent's stdin (e.g. one that fails every write). */
export function connect(
  child?: FakeChild,
  writable?: Writable,
  platform?: NodeJS.Platform
): { agent: FakeAgent; conn: AcpConnection } {
  const agent = new FakeAgent()
  const conn = new AcpConnection(
    { readable: agent.stdout, writable: writable ?? agent.stdin, stderr: agent.stderr },
    child?.asChildProcess() ?? null,
    platform
  )
  return { agent, conn }
}
