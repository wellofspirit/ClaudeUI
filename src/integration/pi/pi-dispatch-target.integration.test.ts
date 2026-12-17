/**
 * pi cross-engine dispatch TARGET integration smoke test (ADR-033 M4c).
 *
 * This is the proof that a REAL dispatch INTO pi round-trips end-to-end: the
 * REAL `CrossEngineDispatcher` class (not the module singleton, so the test
 * controls its deps precisely) is constructed with its REAL default
 * `spawnPiTarget` (i.e. NOT injected — `defaultSpawnPiTarget`'s actual
 * PiRpcClient + PiBridgeHost construction runs), dispatching `engine: 'pi'`
 * against the real installed binary and a real model call. Unit-level coverage
 * for guards/model-resolution/gate/streaming/cost-cap/stop already lives in
 * cross-engine-dispatcher.component.test.ts (a FAKE spawnPiTarget) — this file
 * exists solely to prove the REAL wiring (bridge host transport, the
 * `--session-dir`/`--session-id` spawn args, `get_state`/`set_model`/`prompt`/`get_last_assistant_text`/
 * `abort` RPC calls) actually works against the real binary, mirroring
 * pi-hosted-tools.integration.test.ts's identical "unit tests mock the seam,
 * this file proves the seam is real" rationale.
 *
 * The opencode-direction deps (serverManager/makeClient) are stubbed (never
 * touched dispatching engine:'pi') and `recordUsageEvent` is a no-op (avoids
 * depending on Electron's `app` for a userData path in this non-Electron
 * vitest context — the real recorder would only ever no-op-and-log there
 * anyway, per `safeRecordUsage`'s contract, but a no-op keeps this test's
 * failure surface to exactly what it's testing).
 *
 * Gated: PI_INTEGRATION_TESTS=1 AND a real openai-codex credential in
 * ~/.pi/agent/auth.json (read-only — never written here). Same
 * shared-refresh-token caveat as pi-hosted-tools.integration.test.ts. The target's
 * session is persisted but hidden (ADR-105): `--session-dir
 * ~/.claude/ui/dispatch/pi/<ledgerId> --session-id <uuid>`, so no
 * `~/.pi/agent/sessions` entry is created. cwd is an isolated tmpdir, never the
 * real project tree or homedir.
 *
 * Minimal by design (per the M4c kickoff spec): one dispatch, one short
 * prompt, generously timed. The bidirectional real-app drive (an actual
 * Claude/opencode SESSION dispatching into pi through the renderer) is the
 * orchestrator's job post-review, not this file's.
 *
 * Run manually:
 *   PI_INTEGRATION_TESTS=1 bunx vitest run --project integration -t pi
 */

// @vitest-environment node

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { locatePiBinary } from '../../core/pi/pi-locate'
import { CrossEngineDispatcher } from '../../core/services/cross-engine-dispatcher'
import type { DispatchContext } from '../../core/services/cross-engine-dispatcher'
import { makeFakeDispatchLedger } from '../../test/helpers/fake-dispatch-ledger'
import { makeFakeDispatchReports } from '../../test/helpers/fake-dispatch-reports'
import { withDefaultDescription } from '../../test/helpers/default-dispatch-description'
import { defaultSpawnPiChild } from '../../core/pi/pi-child-runner'
import type { PiRpcClient } from '../../core/pi/PiRpcClient'

const SKIP = !process.env.PI_INTEGRATION_TESTS
const ROUTING_ID = 'routing-pi-dispatch-target-integration'

/** Read-only check for a real openai-codex credential — never writes to auth.json. */
function hasChatgptCredentials(): boolean {
  try {
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent')
    const raw = readFileSync(join(agentDir, 'auth.json'), 'utf-8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return Boolean(parsed['openai-codex'])
  } catch {
    return false
  }
}

// Evaluated once at collection time so describe.skipIf can gate on it even
// when PI_INTEGRATION_TESTS=1 is set — "skip gracefully", not a hard failure.
const BINARY_MISSING = !locatePiBinary()
const CREDENTIALS_MISSING = !hasChatgptCredentials()

describe.skipIf(SKIP || BINARY_MISSING || CREDENTIALS_MISSING)(
  'pi dispatch TARGET integration (ADR-033 M4c)',
  () => {
    let dispatcher: CrossEngineDispatcher
    let tmpDir: string

    beforeAll(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'pi-dispatch-target-integration-'))
      dispatcher = withDefaultDescription(
        new CrossEngineDispatcher({
          // opencode-direction deps are structurally required by DispatcherDeps
          // but never invoked dispatching engine:'pi' — throwing stubs make that
          // guarantee loud if it's ever violated by a future change.
          serverManager: {
            acquire: async () => {
              throw new Error(
                'serverManager.acquire should never be called dispatching engine: "pi"'
              )
            },
            releaseIfCurrent: () => {
              throw new Error(
                'serverManager.releaseIfCurrent should never be called dispatching engine: "pi"'
              )
            },
            subscribeExit: () => {
              throw new Error(
                'serverManager.subscribeExit should never be called dispatching engine: "pi"'
              )
            }
          },
          makeClient: () => {
            throw new Error('makeClient should never be called dispatching engine: "pi"')
          },
          // `turnTimeoutMs` configured deliberately: ADR-033's 2026-09-18
          // amendment removed the built-in cap, so without one a wedged real
          // binary would hang this suite instead of failing it.
          loadEngineConfig: () => ({
            dispatch: { defaultModel: 'openai-codex/gpt-5.6-luna', turnTimeoutMs: 60_000 }
          }),
          recordUsageEvent: () => {},
          // The X-Agent ledger (ADR-105) in memory: this test does not exercise the DB.
          ledger: makeFakeDispatchLedger()
          // spawnPiTarget intentionally OMITTED — exercises the REAL
          // defaultSpawnPiTarget (real PiRpcClient + PiBridgeHost).
        })
      )
    })

    afterAll(async () => {
      dispatcher.disposeFor(ROUTING_ID)
      // Windows holds the cwd handle briefly after the child process exits —
      // wait, with a bounded fallback, before touching the tmp dir (mirrors
      // pi-hosted-tools.integration.test.ts's identical precedent).
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    })

    it('a real dispatch into pi spawns the real binary and returns a real one-word answer', async () => {
      const ctx: DispatchContext = {
        fromEngine: 'claude',
        fromRoutingId: ROUTING_ID,
        cwd: tmpDir,
        getAutonomyMode: () => 'default',
        getMessages: () => [],
        emit: () => {}
      }

      const result = await dispatcher.dispatch(
        {
          engine: 'pi',
          prompt: "Reply with exactly one word: 'hello'. No other text, no punctuation."
        },
        ctx
      )

      expect(result.isError, `dispatch failed: ${result.text}`).toBeFalsy()
      expect(result.text.trim().toLowerCase()).toContain('hello')
      expect(result.sessionId).toBeTruthy()
    }, 90_000)

    it('effort: an asked-for level reaches the real pi as its thinking level (ADR-116)', async () => {
      // The real spawn, reading pi's own state right after the dispatcher's set_thinking_level
      // (a failed turn tears the target down, so it cannot be read after the run).
      const applied: (string | undefined)[] = []
      const effortDispatcher = withDefaultDescription(
        new CrossEngineDispatcher({
          serverManager: {
            acquire: async () => {
              throw new Error(
                'serverManager.acquire should never be called dispatching engine: "pi"'
              )
            },
            releaseIfCurrent: () => {},
            subscribeExit: () => () => {}
          },
          makeClient: () => {
            throw new Error('makeClient should never be called dispatching engine: "pi"')
          },
          loadEngineConfig: () => ({
            dispatch: { defaultModel: 'openai-codex/gpt-5.6-luna', turnTimeoutMs: 60_000 }
          }),
          recordUsageEvent: () => {},
          ledger: makeFakeDispatchLedger(),
          spawnPiTarget: async (opts) => {
            const primitives = await defaultSpawnPiChild(opts)
            const client = primitives.client
            const request = client.request.bind(client) as PiRpcClient['request']
            client.request = (async (cmd: Parameters<PiRpcClient['request']>[0]) => {
              const response = await request(cmd)
              if (cmd.type === 'set_thinking_level') {
                const state = await request<{ thinkingLevel?: string }>({ type: 'get_state' })
                applied.push(state.data?.thinkingLevel)
              }
              return response
            }) as PiRpcClient['request']
            return primitives
          }
        })
      )
      const routingId = `${ROUTING_ID}-effort`
      const ctx: DispatchContext = {
        fromEngine: 'claude',
        fromRoutingId: routingId,
        cwd: tmpDir,
        getAutonomyMode: () => 'default',
        getMessages: () => [],
        emit: () => {}
      }
      try {
        const result = await effortDispatcher.dispatch(
          { engine: 'pi', prompt: "Reply with exactly one word: 'ok'.", effort: 'xhigh' },
          ctx
        )
        // Checked first: the level is applied when the target spawns, before the model call.
        expect(applied).toEqual(['xhigh'])
        expect(result.isError, `dispatch failed: ${result.text}`).toBeFalsy()
      } finally {
        effortDispatcher.disposeFor(routingId)
      }
    }, 90_000)

    it('hand_back: the real bridge extension registers the tool for a target, and its report ends the run', async () => {
      const reporter = withDefaultDescription(
        new CrossEngineDispatcher({
          serverManager: {
            acquire: async () => {
              throw new Error(
                'serverManager.acquire should never be called dispatching engine: "pi"'
              )
            },
            releaseIfCurrent: () => {},
            subscribeExit: () => () => {}
          },
          makeClient: () => {
            throw new Error('makeClient should never be called dispatching engine: "pi"')
          },
          loadEngineConfig: () => ({
            dispatch: { defaultModel: 'openai-codex/gpt-5.6-luna', turnTimeoutMs: 60_000 }
          }),
          recordUsageEvent: () => {},
          ledger: makeFakeDispatchLedger(),
          reports: makeFakeDispatchReports(),
          requireHandBack: true
        })
      )
      const ctx: DispatchContext = {
        fromEngine: 'claude',
        fromRoutingId: ROUTING_ID,
        cwd: tmpDir,
        getAutonomyMode: () => 'default',
        getMessages: () => [],
        emit: () => {}
      }
      try {
        const result = await reporter.dispatch(
          {
            engine: 'pi',
            prompt: "Call the hand_back tool once with the report 'pi-report-ok'. Do nothing else."
          },
          ctx
        )
        expect(result.isError, `dispatch failed: ${result.text}`).toBeFalsy()
        expect(result.text).toContain('[X-Agent report]')
        expect(result.text).toContain('pi-report-ok')
      } finally {
        reporter.disposeFor(ROUTING_ID)
      }
    }, 90_000)
  }
)
