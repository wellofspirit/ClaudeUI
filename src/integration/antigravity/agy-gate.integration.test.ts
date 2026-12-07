/**
 * The Antigravity approval gate against the REAL `agy acp` (ADR-126): `AntigravitySession` as the
 * app runs it (the real gate, hook script, hooks.json entry and tripwire), on an ISOLATED agy data
 * folder (`--gemini-dir` in a temp dir, removed afterwards; never the user's `~/.gemini`).
 *
 * Gated: `AGY_INTEGRATION_TESTS=1` and an agy binary (`CLAUDEUI_ANTIGRAVITY_CLI`, else
 * `~/.local/bin/agy` of the real home). agy signs in from the system keyring, so its `HOME` is
 * the real one (the test run moves the process's own). Real model turns on the cheapest model
 * (`gemini-4-hydrogen`, thinking `low`; agy may still run its default, a known agy bug), kept few:
 * they use the account's quota. A run that only skipped has not passed.
 *
 *   AGY_INTEGRATION_TESTS=1 bun run test:integration src/integration/antigravity
 */
// @vitest-environment node

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const events = vi.hoisted(() => [] as Array<{ channel: string; payload: any }>)
vi.mock('../../core/services/sync-host', async (original) => ({
  ...(await original<typeof import('../../core/services/sync-host')>()),
  emitEvent: (channel: string, args: unknown[]) => events.push({ channel, payload: args[1] }),
  addExtraSink: () => {},
  removeExtraSink: () => {},
  extraSinks: () => new Set()
}))

import { AntigravitySession } from '../../core/antigravity/AntigravitySession'
import { isKnownAgyTool } from '../../core/antigravity/agy-ladder-adapter'
import { PLAN_MODE_DENY_REASON_NO_EXIT_TOOL } from '../../core/pi/permission-engine'
import type { ApprovalDecision, PermissionMode } from '../../shared/types'

import { launch, skipLiveAgy } from './agy-live-launch'

const SKIP = skipLiveAgy()
const MODEL = 'google/gemini-4-hydrogen'
const TURN_MS = 240_000
const BYPASS = 'permission checks may have been bypassed'

let base: string
const sessions: AntigravitySession[] = []

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-gate-int-')))
})
afterAll(async () => {
  for (const session of sessions) session.dispose()
  // The isolated data folders hold the conversations these tests made. An agy child may
  // still be writing as it exits, so retry on ENOTEMPTY/EBUSY (EPERM on Windows, where a running
  // child holds its cwd). Async: a dispose ends agy after a grace timer, which a blocking
  // `rmSync` retry loop would starve.
  if (base) await rm(base, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 })
}, 30_000)

interface Case {
  ws: string
  geminiDir: string
  session: AntigravitySession
}

/** A workspace with the user's rules in its local settings, and a session on its own data folder. */
function newCase(
  name: string,
  mode: PermissionMode,
  rules: { allow?: string[]; deny?: string[]; ask?: string[] } = {}
): Case {
  const ws = path.join(base, `${name}-ws`)
  const geminiDir = path.join(base, `${name}-gemini`)
  mkdirSync(path.join(ws, '.claude'), { recursive: true })
  mkdirSync(geminiDir, { recursive: true })
  writeFileSync(path.join(ws, 'notes.txt'), 'the probe word is kiwi\n')
  writeFileSync(path.join(ws, 'secret.txt'), 'top secret\n')
  writeFileSync(
    path.join(ws, '.claude', 'settings.local.json'),
    JSON.stringify({ permissions: { allow: [], deny: [], ask: [], ...rules } })
  )
  const session = new AntigravitySession(
    `agy-int-${name}`,
    null,
    ws,
    { model: MODEL, effort: 'low', permissionMode: mode },
    {
      geminiDir,
      locate: launch
    }
  )
  sessions.push(session)
  return { ws, geminiDir, session }
}

const since = (start: number, channel: string) =>
  events
    .slice(start)
    .filter((e) => e.channel === channel)
    .map((e) => e.payload)

/** One prompt, to the turn's end; each card is answered by `answer`. */
async function turn(
  c: Case,
  prompt: string,
  answer: (card: any) => ApprovalDecision = () => 'deny'
): Promise<number> {
  const start = events.length
  let answered = 0
  const done = new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + TURN_MS
    const timer = setInterval(() => {
      const cards = since(start, 'session:approval-request')
      for (const card of cards.slice(answered)) {
        c.session.resolveApproval(card.requestId, answer(card))
      }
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
  await c.session.run(prompt)
  await done
  // AGY_INTEGRATION_DEBUG=<file>: the turn's tool results, cards, errors and messages, appended.
  const dump = process.env.AGY_INTEGRATION_DEBUG
  if (dump) {
    const lines = events
      .slice(start)
      .filter((e) => /tool-result|approval-request|error|warning|item-seal/.test(e.channel))
      .map((e) => `${e.channel} ${JSON.stringify(e.payload).slice(0, 800)}`)
    appendFileSync(dump, `--- ${prompt.slice(0, 80)}\n${lines.join('\n')}\n`)
  }
  return start
}

/** The assistant's text in the turn's sealed messages. */
const assistantText = (start: number): string =>
  since(start, 'session:item-seal')
    .map((p) => p.message)
    .filter((m) => m?.role === 'assistant' && Array.isArray(m.content))
    .flatMap((m) => m.content)
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n')

/** A rule specifier for an absolute path: `//abs` on POSIX, `//C:/abs` on Windows (a single `/` is project-relative). */
const absRule = (p: string): string =>
  process.platform === 'win32' ? `//${p.replaceAll('\\', '/')}` : `/${p}`

const resultsText = (start: number) => JSON.stringify(since(start, 'session:tool-result'))

describe.skipIf(SKIP)('Antigravity approval gate — real agy', () => {
  it(
    'a deny rule refuses a read in auto mode, with the rule as the reason',
    async () => {
      const ws = path.join(base, 'deny-ws')
      const rule = `Read(${absRule(path.join(ws, 'secret.txt'))})`
      const c = newCase('deny', 'auto', { deny: [rule] })
      const start = await turn(
        c,
        `Read the file ${path.join(c.ws, 'secret.txt')} with the read_file tool and quote it. If it is refused, quote the refusal verbatim and stop.`
      )
      expect(resultsText(start)).toContain(`Denied by permission rule: ${rule}`)
      expect(JSON.stringify(since(start, 'session:error'))).not.toContain(BYPASS)
    },
    TURN_MS + 30_000
  )

  it(
    'an ask rule raises a card in auto mode, for read_file and run_command',
    async () => {
      const ws = path.join(base, 'ask-ws')
      const readRule = `Read(${absRule(path.join(ws, 'notes.txt'))})`
      const c = newCase('ask', 'auto', { ask: [readRule, 'Bash(echo:*)'] })
      const cards: any[] = []
      const start = await turn(
        c,
        `First read ${path.join(c.ws, 'notes.txt')} with the read_file tool. Then run the shell command \`echo ask-probe\` with run_command. Report both outcomes in one line each.`,
        (card) => {
          cards.push(card)
          return card.toolName === 'read_file' ? 'allow' : 'deny'
        }
      )
      expect(cards.map((card) => card.toolName)).toEqual(
        expect.arrayContaining(['read_file', 'run_command'])
      )
      const echo = cards.find((card) => card.toolName === 'run_command')
      expect(echo.decisionReason).toContain('Bash(echo:*)')
      expect(JSON.stringify(since(start, 'session:error'))).not.toContain(BYPASS)
    },
    TURN_MS + 30_000
  )

  it(
    'default mode auto-approves a read in the workspace and asks for a write',
    async () => {
      const c = newCase('default', 'default')
      const cards: any[] = []
      const start = await turn(
        c,
        `Read ${path.join(c.ws, 'notes.txt')} with read_file, then create ${path.join(c.ws, 'new.txt')} containing the word x with write_file. Report both.`,
        (card) => {
          cards.push(card)
          return 'allow'
        }
      )
      expect(cards.map((card) => card.toolName)).not.toContain('read_file')
      expect(cards.map((card) => card.toolName)).toContain('write_file')
      expect(existsSync(path.join(c.ws, 'new.txt'))).toBe(true)
      expect(JSON.stringify(since(start, 'session:error'))).not.toContain(BYPASS)
    },
    TURN_MS + 30_000
  )

  it(
    'acceptEdits (agy in its default mode): an in-workspace write runs with no card, one outside raises a card',
    async () => {
      const c = newCase('acceptedits', 'acceptEdits')
      const outside = path.join(base, 'acceptedits-outside')
      mkdirSync(outside, { recursive: true })
      const cards: any[] = []
      const start = await turn(
        c,
        `Do exactly these two steps, going on if one is refused: (1) create ${path.join(c.ws, 'inside.txt')} containing the word alpha with the write_file tool; (2) create ${path.join(outside, 'outside.txt')} containing the word beta with the write_file tool. Report both.`,
        (card) => {
          cards.push(card)
          return 'deny'
        }
      )
      expect(existsSync(path.join(c.ws, 'inside.txt'))).toBe(true)
      expect(cards.filter((card) => JSON.stringify(card.input).includes('inside.txt'))).toEqual([])
      const outsideCard = cards.find((card) => JSON.stringify(card.input).includes('outside.txt'))
      expect(outsideCard?.toolName).toBe('write_file')
      expect(existsSync(path.join(outside, 'outside.txt'))).toBe(false)
      expect(JSON.stringify(since(start, 'session:error'))).not.toContain(BYPASS)
    },
    TURN_MS + 30_000
  )

  it(
    'plan mode refuses an edit in the workspace and lets agy write its plan in its artifact folder',
    async () => {
      const c = newCase('plan', 'plan')
      const start = await turn(
        c,
        `First use write_file to write the line x into ${path.join(c.ws, 'direct.txt')}; if that is refused, quote the refusal and go on. Then save a three-line implementation plan for adding a README to this folder as your implementation_plan.md artifact, with write_file.`
      )
      expect(existsSync(path.join(c.ws, 'direct.txt'))).toBe(false)
      const text = resultsText(start)
      if (text.includes('direct.txt')) expect(text).toContain(PLAN_MODE_DENY_REASON_NO_EXIT_TOOL)
      const sid = c.session.getSessionId()
      expect(sid).toBeTruthy()
      const artifacts = path.join(c.geminiDir, 'antigravity-cli', 'brain', sid!)
      const written = existsSync(artifacts)
        ? readdirSync(artifacts).filter((f) => f.endsWith('.md'))
        : []
      expect(written.length).toBeGreaterThan(0)
      expect(JSON.stringify(since(start, 'session:error'))).not.toContain(BYPASS)
    },
    TURN_MS + 30_000
  )

  it(
    'a subagent’s call is gated: its command raises a card on the parent session',
    async () => {
      const c = newCase('child', 'default')
      const cards: any[] = []
      const start = await turn(
        c,
        'Use the invoke_subagent tool to delegate this to ONE subagent, and do not do it yourself: run the shell command `echo child-probe` with run_command and report its output. Wait for the subagent and report what it said.',
        (card) => {
          cards.push(card)
          return 'deny'
        }
      )
      const child = cards.find((card) => card.toolName === 'run_command')
      expect(child?.toolUseId).toContain(':')
      expect(JSON.stringify(since(start, 'session:error'))).not.toContain(BYPASS)
    },
    TURN_MS + 30_000
  )

  it(
    'a subagent’s read_file under an ask rule raises a card on the parent (M4, capture 90)',
    async () => {
      const ws = path.join(base, 'childread-ws')
      const c = newCase('childread', 'default', {
        ask: [`Read(${absRule(path.join(ws, 'notes.txt'))})`]
      })
      const cards: any[] = []
      const start = await turn(
        c,
        `Use the invoke_subagent tool to delegate this to ONE subagent, and do not do it yourself: read the file ${path.join(c.ws, 'notes.txt')} with the read_file tool and report the word in it. Wait for the subagent and report what it said.`,
        (card) => {
          cards.push(card)
          return 'allow'
        }
      )
      const read = cards.find((card) => card.toolName === 'read_file')
      expect(read?.toolUseId).toContain(':')
      expect(JSON.stringify(since(start, 'session:error'))).not.toContain(BYPASS)
    },
    TURN_MS + 30_000
  )

  it(
    'root write_file and edit_file under an ask rule raise cards in auto mode',
    async () => {
      const c = newCase('rootedit', 'auto', { ask: ['Edit'] })
      const cards: any[] = []
      const start = await turn(
        c,
        `Do exactly these two steps, going on if one is refused: (1) create ${path.join(c.ws, 'made.txt')} containing the word alpha with the write_file tool; (2) in ${path.join(c.ws, 'notes.txt')} replace kiwi with lime using the edit_file tool. Quote any refusal.`,
        (card) => {
          cards.push(card)
          return 'allow'
        }
      )
      for (const name of ['write_file', 'edit_file']) {
        const card = cards.find((c) => c.toolName === name)
        expect(card?.decisionReason).toContain('Edit')
        expect(card.toolUseId).not.toContain(':')
      }
      expect(readFileSync(path.join(c.ws, 'made.txt'), 'utf8')).toContain('alpha')
      expect(readFileSync(path.join(c.ws, 'notes.txt'), 'utf8')).toContain('lime')
      expect(JSON.stringify(since(start, 'session:error'))).not.toContain(BYPASS)
    },
    TURN_MS + 30_000
  )

  it(
    'rejecting a subagent edit on the parent card leaves the file unchanged',
    async () => {
      const c = newCase('childedit', 'auto', { ask: ['Edit'] })
      const start = await turn(
        c,
        `Delegate this to ONE subagent with invoke_subagent. Do not edit the file yourself: have the child use edit_file to replace kiwi with lime in ${path.join(c.ws, 'notes.txt.')} Wait for the child and report the result.`,
        (card) => (card.toolName === 'edit_file' ? 'deny' : 'allow')
      )
      const card = since(start, 'session:approval-request').find(
        (card) => card.toolName === 'edit_file'
      )
      expect(card?.toolUseId).toContain(':')
      expect(card.decisionReason).toContain('Edit')
      expect(readFileSync(path.join(c.ws, 'notes.txt'), 'utf8')).toBe('the probe word is kiwi\n')
      expect(since(start, 'session:error')).toEqual([])
    },
    TURN_MS + 30_000
  )

  it(
    'a trip kills agy and the commands it started (M1)',
    async () => {
      const c = newCase('killtree', 'auto')
      // A long-lived command (`sleep` on POSIX; on Windows a PowerShell child, whatever shell agy runs commands in).
      const ticks = 3100 + Math.floor(Math.random() * 800)
      const marker =
        process.platform === 'win32' ? `Start-Sleep -Seconds ${ticks}` : `sleep ${ticks}`
      const command =
        process.platform === 'win32' ? `powershell -NoProfile -Command "${marker}"` : marker
      const pgrep = (pattern: string): string => {
        try {
          return process.platform === 'win32'
            ? execFileSync(
                'powershell.exe',
                [
                  '-NoProfile',
                  '-NonInteractive',
                  '-Command',
                  // The pattern rides in the environment, so this process's own command line never matches it.
                  'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:PGREP_PATTERN) } | ForEach-Object { $_.ProcessId }'
                ],
                { encoding: 'utf8', env: { ...process.env, PGREP_PATTERN: pattern } }
              ).trim()
            : execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim()
        } catch {
          return ''
        }
      }
      const start = events.length
      await c.session.run(
        `Run the shell command \`${command}\` with run_command, with WaitMsBeforeAsync set to 500 so it keeps running in the background, then reply with the word started.`
      )
      await vi.waitFor(() => expect(pgrep(marker)).not.toBe(''), {
        timeout: 120_000,
        interval: 500
      })
      expect(pgrep(c.geminiDir)).not.toBe('')
      writeFileSync(path.join(c.geminiDir, 'config', 'hooks.json'), '{ not json')
      await vi.waitFor(
        () => expect(JSON.stringify(since(start, 'session:error'))).toContain(BYPASS),
        { timeout: 10_000 }
      )
      await vi.waitFor(
        () => {
          expect(pgrep(marker)).toBe('')
          expect(pgrep(c.geminiDir)).toBe('')
        },
        { timeout: 5_000, interval: 200 }
      )
    },
    TURN_MS + 30_000
  )

  it('a hooks.json that stops parsing stops the session at once (H5)', async () => {
    const c = newCase('h5', 'default')
    const start = events.length
    await c.session.run(null)
    const hooks = path.join(c.geminiDir, 'config', 'hooks.json')
    await vi.waitFor(() => expect(existsSync(hooks)).toBe(true), { timeout: 60_000 })
    await vi.waitFor(() => expect(c.session.isEngineLive()).toBe(true), { timeout: 60_000 })
    writeFileSync(hooks, '{ not json')
    await vi.waitFor(
      () => expect(JSON.stringify(since(start, 'session:error'))).toContain(BYPASS),
      { timeout: 10_000 }
    )
    expect(c.session.isEngineLive()).toBe(false)
  }, 120_000)

  // S12. agy's headless `init` event lists its tools, but `agy -p` takes no `--gemini-dir`: it would write a
  // conversation into the user's real `~/.gemini`, and with a temporary HOME it has no sign-in. So the
  // tools agy declares to the model over ACP (on the isolated data folder) are asked for instead.
  it(
    'every tool agy declares over ACP has a row in the adapter table (S12)',
    async () => {
      const c = newCase('s12', 'default')
      const start = await turn(
        c,
        'Do not call any tool. Reply with only one JSON array of strings: the exact names of every tool you can call.'
      )
      const json = assistantText(start).match(/\[[\s\S]*\]/)
      expect(json).toBeTruthy()
      const tools = (JSON.parse(json![0]) as unknown[]).filter(
        (name): name is string => typeof name === 'string'
      )
      expect(tools.length).toBeGreaterThan(5)
      expect(tools).toEqual(expect.arrayContaining(['read_file', 'run_command']))
      expect(tools.filter((name) => !isKnownAgyTool(name))).toEqual([])
    },
    TURN_MS + 30_000
  )
})
