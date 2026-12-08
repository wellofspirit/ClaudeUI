import { afterAll, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import { AgyRunner } from '../../core/antigravity/agy-runner'
import {
  CrossEngineDispatcher,
  crossEngineDispatcher
} from '../../core/services/cross-engine-dispatcher'
import type { DispatchContext } from '../../core/services/dispatch-target-types'
import type { UsageTurnEvent } from '../../core/services/usage-recorder'
import { LiveCase, launch, model, skipAgy, turnMs } from './agy-live-fixture'

// The source's pi target is synthetic. Never autodetect or run an unrelated engine here.
vi.mock('../../core/harness/resolve', async (original) => ({
  ...(await original<typeof import('../../core/harness/resolve')>()),
  harnessAvailable: (engine: string) => engine === 'pi' || engine === 'antigravity'
}))

// grep -q over regular files only, including binary DB/sidecars. Never deserialize a credential
// or return matching text (even on assertion failure). Refuse linked files rather than following them.
function assertNoOAuth(dir: string) {
  let count = 0
  function scan(d: string) {
    for (const item of readdirSync(d, { withFileTypes: true })) {
      const file = join(d, item.name)
      if (item.isDirectory()) {
        scan(file)
        continue
      }
      if (!item.isFile() || lstatSync(file).nlink !== 1)
        throw new Error('Unexpected linked or special target file')
      if (
        /(?:credential|oauth[-_]?token|access[-_]?token|refresh[-_]?token).*\.json$/i.test(
          item.name
        )
      )
        throw new Error('Credential filename in target directory')
      const matched = spawnSync(
        'grep',
        [
          '-aiEq',
          'refresh_token|access_token|ya29[.]|client_secret|"(refreshToken|accessToken|id_token|idToken)"[[:space:]]*:',
          file
        ],
        { stdio: 'ignore' }
      ).status
      if (matched !== 1)
        throw new Error(
          matched === 0
            ? 'OAuth marker in target directory'
            : 'Target credential check could not complete'
        )
      count++
    }
  }
  scan(dir)
  expect(count).toBeGreaterThan(0)
}

describe.skipIf(skipAgy)('dispatch — real agy', () => {
  let target: LiveCase, autoTarget: LiveCase, source: LiveCase
  let stop: (() => void) | undefined
  const runners: AgyRunner[] = []
  afterAll(async () => {
    stop?.()
    for (const r of runners) r.dispose()
    await Promise.all(runners.map((r) => r.exited))
    await target?.close()
    await autoTarget?.close()
    await source?.close()
    vi.restoreAllMocks()
  })
  it(
    'forwards a target approval, hands back without asking, resumes the same id, then stops and removes only its target folder',
    async () => {
      const c = (target = new LiveCase('dispatch-target'))
      const ids: string[] = []
      const dirs: string[] = []
      const cards: string[] = []
      const usage: UsageTurnEvent[] = []
      let continuing = false,
        stopped = false
      const file = join(c.cwd, 'probe.txt')
      // The card's input is JSON (backslashes doubled) and agy may spell the path with slashes.
      const slashed = (s: string): string => s.replace(/\\\\|\\/g, '/').toLowerCase()
      const d = new CrossEngineDispatcher({
        serverManager: {
          acquire: async () => {
            throw Error('Unexpected engine')
          },
          releaseIfCurrent: vi.fn(),
          subscribeExit: () => () => {}
        },
        makeClient: () => {
          throw Error('Unexpected engine')
        },
        loadEngineConfig: () => ({ dispatch: { defaultModel: model, allowedModels: [model] } }),
        requireHandBack: true,
        recordUsageEvent: (e) => void usage.push(e),
        agyTargetHome: c.base,
        makeAgyRunner: (opts) => {
          const dir = opts.geminiDir!
          if (!opts.passGeminiDir || !dir.startsWith(c.base + sep))
            throw Error('Expected isolated target directory')
          dirs.push(dir)
          const runner = new AgyRunner(
            {
              ...opts,
              effort: () => 'low',
              onConversationOpened(id) {
                opts.onConversationOpened?.(id)
                ids.push(id)
                if (ids.length === 1) assertNoOAuth(dir)
              }
            },
            { locate: launch }
          )
          runners.push(runner)
          return runner
        }
      })
      const parent = 'integration-parent'
      stop = () => {
        d.stopDispatch('outer', parent)
        d.disposeFor(parent)
      }
      const ctx: DispatchContext = {
        fromEngine: 'pi',
        fromRoutingId: parent,
        cwd: c.cwd,
        getAutonomyMode: () => 'default',
        getMessages: () => [],
        toolUseId: 'outer',
        addDispatchedCost: () => {},
        emit: (channel, data) => {
          if (channel !== 'session:approval-request') return
          const card = data as import('../../shared/types').PendingApproval
          cards.push(
            `${card.requestId.startsWith('xeng:')}:${card.agent?.subagentType}:${card.toolName}`
          )
          queueMicrotask(() => {
            if (continuing) {
              stopped = d.stopDispatch('outer', parent)
              return
            }
            d.resolveApproval(
              card.requestId,
              card.toolName === 'write_file' &&
                slashed(JSON.stringify(card.input)).includes(slashed(file))
                ? 'allow'
                : 'deny'
            )
          })
        }
      }
      const result = await d.dispatch(
        {
          engine: 'antigravity',
          prompt: `Use write_file to create ${file} containing kiwi. Then call mcp_claudeui_hand_back with report kiwi.`,
          description: 'Write a probe'
        },
        ctx
      )
      expect(
        result.isError,
        'expected successful hand_back (fresh-folder credential check runs before prompt)'
      ).not.toBe(true)
      expect(result.text).toContain('kiwi')
      expect(readFileSync(file, 'utf8').trim()).toBe('kiwi')
      expect(cards).toEqual(['true:dispatch:antigravity:write_file'])
      // A hand-back run's prompt answer is its only usage carrier; it must be metered.
      expect(
        usage.map((u) => u.engineId),
        'expected a usage row for the hand-back run'
      ).toEqual(['antigravity'])
      expect(usage[0].tokens.output).toBeGreaterThan(0)
      expect(ids).toEqual([result.sessionId])
      expect(basename(dirs[0])).toBe(result.agentRef)
      assertNoOAuth(dirs[0])
      continuing = true
      await d.dispatch(
        {
          engine: 'antigravity',
          sessionId: result.sessionId,
          prompt: `Use write_file to create ${join(c.cwd, 'second.txt')} containing plum.`,
          description: 'Continue probe'
        },
        ctx
      )
      expect(ids).toEqual([result.sessionId, result.sessionId])
      expect(dirs[1]).toBe(dirs[0])
      expect(stopped).toBe(true)
      await vi.waitFor(() => expect(existsSync(dirs[0])).toBe(false), { timeout: 20_000 })
      expect(existsSync(file)).toBe(true)
    },
    turnMs * 2 + 30_000
  )
  it(
    'inherits auto mode on an Antigravity target and runs a reversible shell command without prompting',
    async () => {
      const c = (autoTarget = new LiveCase('dispatch-target-auto'))
      const targetFile = join(c.cwd, 'needle.txt')
      writeFileSync(targetFile, 'pub fn decode_mango() {}\n')
      const cards: string[] = []
      let liveAutoAvailable: boolean | undefined
      let liveMode: string | undefined
      const d = new CrossEngineDispatcher({
        serverManager: {
          acquire: async () => {
            throw Error('Unexpected engine')
          },
          releaseIfCurrent: vi.fn(),
          subscribeExit: () => () => {}
        },
        makeClient: () => {
          throw Error('Unexpected engine')
        },
        loadEngineConfig: () => ({ dispatch: { defaultModel: model, allowedModels: [model] } }),
        requireHandBack: true,
        agyTargetHome: c.base,
        makeAgyRunner: (opts) => {
          const runner = new AgyRunner(
            {
              ...opts,
              effort: () => 'low',
              onReady() {
                opts.onReady?.()
                liveAutoAvailable = runner.autoAvailable
                liveMode = runner.currentMode
              }
            },
            { locate: launch }
          )
          runners.push(runner)
          return runner
        }
      })
      const parent = 'integration-parent-auto'
      const ctx: DispatchContext = {
        fromEngine: 'claude',
        fromRoutingId: parent,
        cwd: c.cwd,
        getAutonomyMode: () => 'auto',
        getMessages: () => [],
        toolUseId: 'outer-auto',
        addDispatchedCost: () => {},
        emit: (channel, data) => {
          if (channel !== 'session:approval-request') return
          const card = data as import('../../shared/types').PendingApproval
          cards.push(`${card.toolName}:${JSON.stringify(card.input)}`)
          queueMicrotask(() => d.resolveApproval(card.requestId, 'deny'))
        }
      }
      try {
        const result = await d.dispatch(
          {
            engine: 'antigravity',
            prompt:
              'Use run_command to execute `grep -n "pub fn decode" needle.txt` in the workspace, then call mcp_claudeui_hand_back with the matching function name.',
            description: 'Search in auto mode'
          },
          ctx
        )
        expect(liveAutoAvailable).toBe(true)
        expect(liveMode).toBe('auto')
        expect(cards).toEqual([])
        expect(result.isError, `dispatch failed: ${result.text}`).not.toBe(true)
        expect(result.text).toContain('decode_mango')
      } finally {
        d.stopDispatch('outer-auto', parent)
        d.disposeFor(parent)
      }
    },
    turnMs + 30_000
  )
  it(
    'source forces foreground requests to background, remembers a session grant in auto, and displays the fake target result as a note',
    async () => {
      const c = (source = new LiveCase('dispatch-source'))
      const fake = vi.spyOn(crossEngineDispatcher, 'dispatch').mockImplementation(async () => ({
        text: 'Launched in background',
        sessionId: 'synthetic-target'
      }))
      const s = c.open()
      const prompt =
        'Call mcp_claudeui_dispatch_agent exactly once, engine pi, prompt "reply OK", description "Probe", explicitly run_in_background false. No other tools; finish after acknowledgement.'
      const first = await c.turn(s, prompt, (card) =>
        card.toolName === 'mcp_claudeui_dispatch_agent' && card.ours ? 'allowForSession' : 'deny'
      )
      const cards = c.data('session:approval-request', first)
      expect(cards).toHaveLength(1)
      expect(cards[0]).toMatchObject({
        ours: true,
        toolName: 'mcp_claudeui_dispatch_agent',
        input: { run_in_background: false }
      })
      expect(fake.mock.calls[0]?.[0]).toMatchObject({ engine: 'pi', runInBackground: true })
      expect(fake.mock.calls[0]?.[1].toolUseId).toBe(cards[0].toolUseId)
      await s.applyConfig({ permissionMode: 'auto' })
      const second = await c.turn(s, prompt)
      expect(c.data('session:approval-request', second)).toHaveLength(0)
      expect(fake).toHaveBeenCalledTimes(2)
      expect(fake.mock.calls[1][0].runInBackground).toBe(true)
      const mark = c.at()
      expect(
        await s.deliverNonUser({
          origin: 'dispatch-result',
          from: { key: 'synthetic-target', title: 'Probe' },
          text: 'Target returned kiwi. Acknowledge only.',
          wake: true
        })
      ).toBe('started')
      await vi.waitFor(() => expect(c.data('session:result', mark).length).toBe(1), {
        timeout: turnMs,
        interval: 100
      })
      expect(
        c
          .data('session:message', mark)
          .some(
            (m) =>
              m.role === 'system' &&
              m.content.some((b) => b.type === 'context_note' && JSON.stringify(b).includes('kiwi'))
          )
      ).toBe(true)
    },
    turnMs * 3 + 30_000
  )
})
