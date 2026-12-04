/**
 * Antigravity's session list and cold load against the REAL `agy acp` (S6 Parts A and B): one
 * short conversation made by `AntigravitySession` as the app runs it, then listed and loaded
 * through the auxiliary agy host (`agy-aux.ts`: the real deny-all gate, the neutral cwd), all on
 * an ISOLATED agy data folder (`--gemini-dir` in a temp dir, removed afterwards; never the user's
 * `~/.gemini`).
 *
 * Gated: `AGY_INTEGRATION_TESTS=1` and an agy binary (`CLAUDEUI_ANTIGRAVITY_CLI`, else
 * `~/.local/bin/agy` of the real home). agy signs in from the system keyring, so its `HOME` is the
 * real one. One model turn on the cheapest model (`gemini-4-hydrogen`, thinking `low`), no tool.
 * A run that only skipped has not passed.
 *
 *   AGY_INTEGRATION_TESTS=1 bun run test:integration src/integration/antigravity
 */
// @vitest-environment node

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'

const events = vi.hoisted(() => [] as Array<{ channel: string; payload: any }>)
vi.mock('../../core/services/sync-host', () => ({
  syncCore: { getCanonicalState: () => ({ sessions: {} }) },
  emitEvent: (channel: string, args: unknown[]) => events.push({ channel, payload: args[1] }),
  addExtraSink: () => {},
  removeExtraSink: () => {},
  extraSinks: () => new Set()
}))
vi.mock('../../core/services/db', () => ({ dispatchedCostsByRouting: () => [] }))
// The list asks "is agy installed?" of the harness resolver; here agy is the binary under test.
vi.mock('../../core/antigravity/agy-locate', async () => {
  const { userInfo: who } = await import('node:os')
  const { join } = await import('node:path')
  const home = who().homedir
  const command = process.env.CLAUDEUI_ANTIGRAVITY_CLI || join(home, '.local', 'bin', 'agy')
  return {
    agyBinaryAvailable: () => true,
    locateAgy: () => ({ launch: { command, args: [], env: { HOME: home } }, version: null })
  }
})

import { AntigravitySession } from '../../core/antigravity/AntigravitySession'
import { AgyAuxHost } from '../../core/antigravity/agy-aux'
import { agyHolders } from '../../core/antigravity/agy-activity'
import { agyDataDirs } from '../../core/antigravity/agy-data-dirs'
import {
  __resetAgySessionListForTests,
  __setAgyAuxHostForTests,
  loadAntigravitySessionHistory,
  refreshAgySessionList
} from '../../core/services/antigravity-session-list'

const REAL_HOME = userInfo().homedir
const AGY_BIN = process.env.CLAUDEUI_ANTIGRAVITY_CLI || path.join(REAL_HOME, '.local', 'bin', 'agy')
const SKIP = !process.env.AGY_INTEGRATION_TESTS || !existsSync(AGY_BIN)
const MODEL = 'google/gemini-4-hydrogen'
const TURN_MS = 240_000
const WORD = 'kumquat'

let base: string
let ws: string
let geminiDir: string
let host: AgyAuxHost | null = null
const sessions: AntigravitySession[] = []

beforeAll(() => {
  if (SKIP) return
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-history-int-')))
  ws = path.join(base, 'ws')
  geminiDir = path.join(base, 'gemini')
  mkdirSync(ws, { recursive: true })
  mkdirSync(geminiDir, { recursive: true })
  host = new AgyAuxHost({
    locate: () => ({
      launch: { command: AGY_BIN, args: [], env: { HOME: REAL_HOME } },
      version: null
    }),
    dataDirs: () => agyDataDirs(geminiDir),
    // The neutral cwd: ClaudeUI's own folder in production; a temp one here.
    cwd: path.join(base, 'neutral')
  })
  mkdirSync(path.join(base, 'neutral'), { recursive: true })
  __resetAgySessionListForTests()
  __setAgyAuxHostForTests(host)
})

afterAll(async () => {
  for (const session of sessions) session.dispose()
  host?.stop()
  __resetAgySessionListForTests()
  // Let the reader's EOF exit land before its data folder goes.
  await new Promise((resolve) => setTimeout(resolve, 500))
  if (base) rmSync(base, { recursive: true, force: true })
})

const since = (start: number, channel: string) =>
  events
    .slice(start)
    .filter((e) => e.channel === channel)
    .map((e) => e.payload)

/** One prompt to the turn's end (no tool is asked for; a card would be denied). */
async function turn(session: AntigravitySession, prompt: string): Promise<void> {
  const start = events.length
  const done = new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + TURN_MS
    const timer = setInterval(() => {
      for (const card of since(start, 'session:approval-request')) {
        session.resolveApproval(card.requestId, 'deny')
      }
      if (since(start, 'session:result').length > 0 || since(start, 'session:error').length > 0) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() > deadline) {
        clearInterval(timer)
        reject(new Error('the turn did not end in time'))
      }
    }, 100)
  })
  await session.run(prompt)
  await done
}

async function until(check: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

describe.skipIf(SKIP)('Antigravity session list and cold load — real agy', () => {
  it(
    'a conversation made live is listed under its cwd and loads back with its words',
    async () => {
      const session = new AntigravitySession(
        'agy-int-history',
        null,
        ws,
        { model: MODEL, effort: 'low', permissionMode: 'default' },
        {
          geminiDir,
          locate: () => ({
            launch: { command: AGY_BIN, args: [], env: { HOME: REAL_HOME } },
            version: null
          })
        }
      )
      sessions.push(session)
      const prompt = `Reply with exactly the single word ${WORD} and nothing else. Use no tools.`
      await turn(session, prompt)
      const id = session.getSessionId()
      expect(id).toMatch(/^[0-9a-f-]{36}$/)
      // The live process holds the conversation until it really exits; a cold load waits for that.
      session.dispose()
      await until(() => agyHolders(id!, ['live']).length === 0, 15_000)

      const rows = await refreshAgySessionList('explicit')
      const row = rows?.find((r) => r.sessionId === id)
      expect(row).toMatchObject({ sessionId: id, cwd: ws, engineId: 'antigravity' })
      expect(row!.title.length).toBeGreaterThan(0)
      // The reader's own folder is never listed.
      expect(rows!.every((r) => r.cwd !== path.join(base, 'neutral'))).toBe(true)

      const load = await loadAntigravitySessionHistory(id!)
      const roles = load.messages.map((m) => m.role)
      expect(roles[0]).toBe('user')
      expect(JSON.stringify(load.messages[0].content)).toContain(WORD)
      const answer = load.messages
        .filter((m) => m.role === 'assistant')
        .flatMap((m) => m.content)
        .filter((b) => b.type === 'text')
        .map((b) => (b as { text: string }).text)
        .join('')
      expect(answer.toLowerCase()).toContain(WORD)
      // The trailing usage_update: the context meter rides along (no close was sent to lose it).
      expect(load.statusLine?.contextWindow.used ?? 0).toBeGreaterThan(0)
      expect(load.lastModel).toBeNull()
    },
    TURN_MS + 90_000
  )

  it('an id agy does not have loads as an empty transcript (-32002)', async () => {
    await expect(
      loadAntigravitySessionHistory('11111111-1111-4111-8111-111111111111')
    ).resolves.toEqual({ messages: [], statusLine: null })
  }, 60_000)
})
