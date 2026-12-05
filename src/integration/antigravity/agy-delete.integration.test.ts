/**
 * Antigravity's delete against the REAL agy (ADR-025; S6 Part C, Critical): one short
 * conversation made by `AntigravitySession` as the app runs it, cold-loaded so ClaudeUI's
 * auxiliary reader holds it (design review Q7), then deleted by `deleteAntigravitySession` exactly
 * as the sidebar does: the real `agy conversations clean` (dry run, then `--yes`) through the
 * private HOME that points it at an ISOLATED data folder (agy's `clean` takes no `--gemini-dir`),
 * the real holder check (`lsof`) and the real brain removal. Never the user's `~/.gemini`: the
 * runs `clean` makes are launched without a HOME of their own, and the delete forces its private
 * one; the conversation id is fresh, so even a mistake could not match a real conversation.
 *
 * Gated: `AGY_INTEGRATION_TESTS=1` and an agy binary (`CLAUDEUI_ANTIGRAVITY_CLI`, else
 * `~/.local/bin/agy` of the real home). The ACP processes sign in from the system keyring, so
 * their `HOME` is the real one. One model turn on the cheapest model (`gemini-4-hydrogen`,
 * thinking `low`), no tool. A run that only skipped has not passed.
 *
 *   AGY_INTEGRATION_TESTS=1 bun run test:integration src/integration/antigravity/agy-delete
 */
// @vitest-environment node

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'

const events = vi.hoisted(() => [] as Array<{ channel: string; payload: any }>)
vi.mock('../../core/services/sync-host', async (original) => ({
  ...(await original<typeof import('../../core/services/sync-host')>()),
  emitEvent: (channel: string, args: unknown[]) => events.push({ channel, payload: args[1] }),
  addExtraSink: () => {},
  removeExtraSink: () => {},
  extraSinks: () => new Set()
}))
// No meta row: the delete's perimeter (m11) has to find the conversation in agy's own listing.
vi.mock('../../core/services/db', async (original) => ({
  ...(await original<typeof import('../../core/services/db')>()),
  getSessionMeta: () => undefined
}))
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
import { agyDataDirs, type AgyDataDirs } from '../../core/antigravity/agy-data-dirs'
import {
  __resetAgySessionListForTests,
  __setAgyAuxHostForTests,
  loadAntigravitySessionHistory
} from '../../core/services/antigravity-session-list'
import { deleteAntigravitySession } from '../../core/services/antigravity-session-delete'

const REAL_HOME = userInfo().homedir
const AGY_BIN = process.env.CLAUDEUI_ANTIGRAVITY_CLI || path.join(REAL_HOME, '.local', 'bin', 'agy')
const SKIP = process.env.AGY_INTEGRATION_TESTS !== '1' || !existsSync(AGY_BIN)
const MODEL = 'google/gemini-4-hydrogen'
const TURN_MS = 240_000
const WORD = 'persimmon'

let base: string
let ws: string
let geminiDir: string
let dirs: AgyDataDirs
let host: AgyAuxHost | null = null
const sessions: AntigravitySession[] = []

/** The ACP processes (live and auxiliary) sign in from the keyring: the real HOME. */
const signedInLaunch = () => ({
  launch: { command: AGY_BIN, args: [], env: { HOME: REAL_HOME } },
  version: null
})

beforeAll(() => {
  if (SKIP) return
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-delete-int-')))
  ws = path.join(base, 'ws')
  geminiDir = path.join(base, 'gemini')
  mkdirSync(ws, { recursive: true })
  mkdirSync(geminiDir, { recursive: true })
  mkdirSync(path.join(base, 'neutral'), { recursive: true })
  dirs = agyDataDirs(geminiDir)
  host = new AgyAuxHost({
    locate: signedInLaunch,
    dataDirs: () => dirs,
    cwd: path.join(base, 'neutral')
  })
  __resetAgySessionListForTests()
  __setAgyAuxHostForTests(host)
})

afterAll(async () => {
  for (const session of sessions) session.dispose()
  host?.stop()
  __resetAgySessionListForTests()
  await new Promise((resolve) => setTimeout(resolve, 500))
  if (base) rmSync(base, { recursive: true, force: true })
})

const since = (start: number, channel: string) =>
  events
    .slice(start)
    .filter((e) => e.channel === channel)
    .map((e) => e.payload)

/** One prompt to the turn's end; each approval card is answered by `answer` (default deny). */
async function turn(
  session: AntigravitySession,
  prompt: string,
  answer: (card: any) => 'allow' | 'deny' = () => 'deny'
): Promise<void> {
  const start = events.length
  let answered = 0
  const done = new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + TURN_MS
    const timer = setInterval(() => {
      const cards = since(start, 'session:approval-request')
      for (const card of cards.slice(answered))
        session.resolveApproval(card.requestId, answer(card))
      answered = cards.length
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

/** The delete as the sidebar runs it, on the isolated folder. */
const deleteDeps = (homes: string) => ({
  dataDirs: () => dirs,
  // `clean` gets no HOME from its launch: the delete's private one is the only HOME it sees.
  locate: () => ({ launch: { command: AGY_BIN, args: [] }, version: null }),
  homeBase: homes
})

const dbIds = (): Set<string> =>
  new Set(
    readdirSync(dirs.conversationsDir)
      .filter((name) => name.endsWith('.db'))
      .map((name) => name.slice(0, -3))
  )

describe.skipIf(SKIP)('Antigravity delete — real agy', () => {
  it(
    'removes the conversation through agy and its brain link-safely; a link’s target survives',
    async () => {
      const session = new AntigravitySession(
        'agy-int-delete',
        null,
        ws,
        { model: MODEL, effort: 'low', permissionMode: 'default' },
        { geminiDir, locate: signedInLaunch }
      )
      sessions.push(session)
      await turn(
        session,
        `Reply with exactly the single word ${WORD} and nothing else. Use no tools.`
      )
      const id = session.getSessionId()!
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      // The caller (deleteSession) cancels the live session first.
      session.dispose()
      await until(() => agyHolders(id, ['live']).length === 0, 15_000)

      // A cold load: the auxiliary reader now holds the conversation loaded (no close).
      const load = await loadAntigravitySessionHistory(id)
      expect(JSON.stringify(load.messages)).toContain(WORD)
      expect(agyHolders(id, ['aux']).length).toBe(1)

      const db = path.join(dirs.conversationsDir, `${id}.db`)
      const brain = path.join(dirs.brainDir, id)
      expect(existsSync(db)).toBe(true)
      expect(existsSync(brain)).toBe(true)
      // A link the agent could have made in its scratch, to a directory holding a file.
      const outside = path.join(base, 'outside')
      mkdirSync(outside, { recursive: true })
      writeFileSync(path.join(outside, 'keep.txt'), 'precious')
      mkdirSync(path.join(brain, 'scratch'), { recursive: true })
      symlinkSync(outside, path.join(brain, 'scratch', 'to-outside'))
      symlinkSync(path.join(outside, 'keep.txt'), path.join(brain, 'scratch', 'to-keep'))

      const homes = path.join(base, 'homes')
      const deleted = await deleteAntigravitySession(id, deleteDeps(homes))
      expect(deleted).toBe(true)

      expect(existsSync(db)).toBe(false)
      expect(existsSync(brain)).toBe(false)
      expect(existsSync(path.join(dirs.appDir, 'annotations', `${id}.pbtxt`))).toBe(false)
      expect(readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('precious')
      // The reader that held it was ended; the private HOME is gone, the data folder is not.
      expect(agyHolders(id).length).toBe(0)
      expect(readdirSync(homes)).toEqual([])
      expect(existsSync(dirs.conversationsDir)).toBe(true)
      // agy itself no longer lists it (asked directly, past ClaudeUI's tombstone).
      const listed = await host!.run((api) => api.listSessions(), {
        label: 'test list',
        timeoutMs: 60_000
      })
      expect(listed.sessions.map((s) => s.sessionId)).not.toContain(id)
    },
    TURN_MS + 120_000
  )

  it(
    'a conversation with a subagent: agy deletes both, and both brains go with their links’ targets intact',
    async () => {
      const before = dbIds()
      const session = new AntigravitySession(
        'agy-int-delete-sub',
        null,
        ws,
        { model: MODEL, effort: 'low', permissionMode: 'default' },
        { geminiDir, locate: signedInLaunch }
      )
      sessions.push(session)
      // One user turn: the delegation card is allowed, any other card denied.
      await turn(
        session,
        'Use the invoke_subagent tool to delegate this to ONE subagent, and do not answer yourself: ' +
          `the subagent must reply with exactly the single word ${WORD} and use no tools. ` +
          'Wait for it, then report its reply.',
        (card) => (card.toolName === 'invoke_subagent' ? 'allow' : 'deny')
      )
      const id = session.getSessionId()!
      session.dispose()
      await until(() => agyHolders(id, ['live']).length === 0, 15_000)

      const children = [...dbIds()].filter((c) => !before.has(c) && c !== id)
      expect(
        children,
        'agy made no subagent conversation (the model did not delegate)'
      ).toHaveLength(1)
      const child = children[0]
      const childBrain = path.join(dirs.brainDir, child)
      expect(existsSync(childBrain)).toBe(true)
      const outside = path.join(base, 'outside-sub')
      mkdirSync(outside, { recursive: true })
      writeFileSync(path.join(outside, 'keep.txt'), 'precious')
      mkdirSync(path.join(childBrain, 'scratch'), { recursive: true })
      symlinkSync(outside, path.join(childBrain, 'scratch', 'to-outside'))

      const homes = path.join(base, 'homes-sub')
      expect(await deleteAntigravitySession(id, deleteDeps(homes))).toBe(true)

      for (const cid of [id, child]) {
        expect(existsSync(path.join(dirs.conversationsDir, `${cid}.db`))).toBe(false)
        expect(existsSync(path.join(dirs.brainDir, cid))).toBe(false)
      }
      expect(readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('precious')
      expect(readdirSync(homes)).toEqual([])
    },
    TURN_MS + 120_000
  )
})
