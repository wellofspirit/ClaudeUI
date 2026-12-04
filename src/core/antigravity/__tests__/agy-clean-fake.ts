/**
 * A fake `agy conversations clean` that does to a real temp data folder what agy 1.5.22 does
 * (P-D2, P-D3, P-D6): the dry run prints the table for a conversation whose `.db` exists, `--yes`
 * removes the root's and its subagents' `.db` and never enters `brain/`, and an id with no `.db` is
 * "not found". It answers with the probes' own output where the ids match. Not a spec: shared by
 * the delete specs.
 */
import { vi } from 'vitest'
import * as fs from 'node:fs'
import path from 'node:path'
import type { AgyCleanMode, AgyCleanTarget, BoundedRun } from '../agy-conversations-cli'
import {
  CHILD,
  DELETED_ROOT_WITH_CHILD,
  DELETED_SEED,
  DRY_RUN_ROOT_WITH_CHILD,
  DRY_RUN_SEED,
  ROOT,
  SEED,
  notFoundStderr,
  rootTable
} from './agy-clean-fixtures'

export function cleanResult(over: Partial<BoundedRun>): BoundedRun {
  return {
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    truncated: false,
    timedOut: false,
    closed: true,
    done: Promise.resolve(),
    ...over
  }
}

/** A conversation as agy keeps it: its database, and its brain with a transcript and scratch. */
export function seedAgyConversation(
  dirs: { conversationsDir: string; brainDir: string },
  id: string
): void {
  const write = (p: string, content: string): void => {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, content)
  }
  write(path.join(dirs.conversationsDir, `${id}.db`), 'sqlite')
  write(path.join(dirs.brainDir, id, '.system_generated', 'logs', 'transcript.jsonl'), '{"t":1}\n')
  write(path.join(dirs.brainDir, id, 'scratch', 'notes.md'), 'n')
}

export interface CleanCall {
  mode: AgyCleanMode
  id: string
  target: AgyCleanTarget
  /** Where the private HOME's `.gemini` resolved during the call. */
  resolved?: string
}

type Override = (
  mode: AgyCleanMode,
  id: string
) => Partial<BoundedRun> | undefined | Promise<Partial<BoundedRun> | undefined>

export function fakeCleanAgy(
  dirs: { conversationsDir: string },
  children: Record<string, string[]> = { [ROOT]: [CHILD] }
) {
  const calls: CleanCall[] = []
  let override: Override | undefined
  let during: ((mode: AgyCleanMode, id: string) => void | Promise<void>) | undefined
  const db = (id: string): string => path.join(dirs.conversationsDir, `${id}.db`)
  const table = (id: string, mode: AgyCleanMode): string => {
    if (id === ROOT && (children[ROOT] ?? []).join() === CHILD)
      return mode === 'dry-run' ? DRY_RUN_ROOT_WITH_CHILD : DELETED_ROOT_WITH_CHILD
    if (id === SEED && !(children[SEED] ?? []).length)
      return mode === 'dry-run' ? DRY_RUN_SEED : DELETED_SEED
    return rootTable(id, children[id] ?? [], { mode })
  }
  const runClean = vi.fn(
    async (_launch: unknown, id: string, mode: AgyCleanMode, target: AgyCleanTarget) => {
      calls.push({
        mode,
        id,
        target,
        ...(target.home ? { resolved: fs.realpathSync(path.join(target.home, '.gemini')) } : {})
      })
      await during?.(mode, id)
      const custom = await override?.(mode, id)
      if (custom) return cleanResult(custom)
      if (!fs.existsSync(db(id))) return cleanResult({ code: 1, stderr: notFoundStderr(id) })
      if (mode === 'dry-run') return cleanResult({ stdout: table(id, mode) })
      for (const c of [id, ...(children[id] ?? [])]) fs.rmSync(db(c), { force: true })
      return cleanResult({ stdout: table(id, mode) })
    }
  )
  return {
    runClean,
    calls,
    /** Answer some calls differently (undefined: agy's own behaviour). */
    respond(fn: Override | undefined) {
      override = fn
    },
    /** Run something at the start of every call (to observe the state agy runs in). */
    whileRunning(fn: typeof during) {
      during = fn
    }
  }
}
