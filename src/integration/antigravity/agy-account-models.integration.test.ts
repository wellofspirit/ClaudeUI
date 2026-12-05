/**
 * Antigravity's sign-in probe and model catalog (S6 Parts D and E) against the REAL `agy acp`, on
 * an ISOLATED agy data folder (`--gemini-dir` in a temp dir, removed afterwards; never the user's
 * `~/.gemini`). No model turn: the probe is one `session/list`, the catalog comes from a live
 * session's `session/new` (a warm-up start, no prompt) and from one auxiliary `session/new`.
 *
 * Gated: `AGY_INTEGRATION_TESTS=1` and an agy binary (`CLAUDEUI_ANTIGRAVITY_CLI`, else
 * `~/.local/bin/agy` of the real home). agy signs in from the system keyring, so its `HOME` is the
 * real one (the test run moves the process's own; the catalog file lands in the test home). A run
 * that only skipped has not passed.
 *
 *   AGY_INTEGRATION_TESTS=1 bun run test:integration src/integration/antigravity/agy-account-models
 */
// @vitest-environment node

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'

const holder = vi.hoisted(() => ({
  host: null as null | { run: (...args: any[]) => Promise<unknown> },
  launch: null as null | { command: string; args: string[]; env: Record<string, string> }
}))
vi.mock('../../core/services/sync-host', async (original) => ({
  ...(await original<typeof import('../../core/services/sync-host')>()),
  emitEvent: () => {},
  addExtraSink: () => {},
  removeExtraSink: () => {},
  extraSinks: () => new Set()
}))
// The real agy, with the real home for its keyring sign-in (as agy-gate.integration.test.ts).
vi.mock('../../core/antigravity/agy-locate', () => ({
  agyBinaryAvailable: () => holder.launch !== null,
  locateAgy: () => (holder.launch ? { launch: holder.launch, version: null } : null)
}))
// ClaudeUI's one auxiliary host, on the isolated data folder.
vi.mock('../../core/antigravity/agy-aux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/antigravity/agy-aux')>()),
  agyAuxHost: { run: (job: unknown, opts: unknown) => holder.host!.run(job, opts) }
}))

import { AntigravitySession } from '../../core/antigravity/AntigravitySession'
import { AgyAuxHost } from '../../core/antigravity/agy-aux'
import { agyDataDirs } from '../../core/antigravity/agy-data-dirs'
import { agyHolders } from '../../core/antigravity/agy-activity'
import { peekAgyAccount, probeAgyAccount } from '../../core/antigravity/agy-probe'
import {
  agyEffortLevels,
  agyModelCachePath,
  discoverAgyModels,
  invalidateAgyModelCache,
  peekAgyModels,
  peekAgyTier
} from '../../core/antigravity/model-discovery'
import { agyModelId, agyModelValue } from '../../core/antigravity/agy-session-config'
import { antigravityAuthProvider } from '../../core/auth/AntigravityAuthProvider'
import { EFFORT_LEVELS } from '../../shared/model-capabilities'

const REAL_HOME = userInfo().homedir
const AGY = process.env.CLAUDEUI_ANTIGRAVITY_CLI || path.join(REAL_HOME, '.local', 'bin', 'agy')
const SKIP = process.env.AGY_INTEGRATION_TESTS !== '1' || !existsSync(AGY)
const STEP_MS = 120_000

let base: string
let geminiDir: string
let host: AgyAuxHost | null = null
let session: AntigravitySession | null = null

beforeAll(() => {
  if (SKIP) return
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-acct-int-')))
  geminiDir = path.join(base, 'gemini')
  mkdirSync(geminiDir, { recursive: true })
  mkdirSync(path.join(base, 'ws'), { recursive: true })
  holder.launch = { command: AGY, args: [], env: { HOME: REAL_HOME } }
  host = new AgyAuxHost({
    locate: () => ({ launch: holder.launch!, version: null }),
    dataDirs: () => agyDataDirs(geminiDir)
  })
  holder.host = host
})

afterAll(async () => {
  const conversation = session?.getSessionId()
  session?.dispose()
  host?.stop()
  await host?.dispose()
  // agy writes into its data folder while it shuts down: wait for the live process to really exit
  // (its claim drops on exit) before the folder goes.
  if (conversation) {
    await vi.waitFor(() => expect(agyHolders(conversation)).toEqual([]), {
      timeout: 15_000,
      interval: 100
    })
  }
  if (base) rmSync(base, { recursive: true, force: true })
})

const modelValues = (groups: { models: { value: string }[] }[]): string[] =>
  groups.flatMap((g) => g.models.map((m) => m.value))

describe.skipIf(SKIP)(
  'Antigravity sign-in probe and model catalog (real agy, isolated data)',
  () => {
    it(
      'the probe (one session/list) reads agy signed in',
      async () => {
        await expect(probeAgyAccount()).resolves.toEqual({ kind: 'ok' })
        const status = (await antigravityAuthProvider.probe()).google
        expect(status.authState).toBe('authenticated')
      },
      STEP_MS
    )

    it(
      'a live session’s session/new fills the catalog: every value round-trips, levels are agy’s',
      async () => {
        session = new AntigravitySession(
          'agy-acct-int',
          null,
          path.join(base, 'ws'),
          { permissionMode: 'default' },
          { geminiDir, locate: () => ({ launch: holder.launch!, version: null }) }
        )
        // Warm-up only: spawn and handshake, no prompt (no quota).
        await session.run(null)
        await vi.waitFor(() => expect(session!.isEngineLive()).toBe(true), {
          timeout: 60_000,
          interval: 250
        })
        const groups = peekAgyModels()
        expect(groups).not.toBeNull()
        const values = modelValues(groups!)
        expect(values.length).toBeGreaterThan(0)
        for (const group of groups!) {
          expect(group.engineId).toBe('antigravity')
          expect(['google', 'anthropic']).toContain(group.vendorId)
        }
        for (const value of values) {
          expect(agyModelValue(agyModelId(value))).toBe(value)
          const levels = agyEffortLevels(agyModelId(value))
          if (levels) for (const level of levels) expect(EFFORT_LEVELS).toContain(level)
        }
        expect(values.some((v) => (agyEffortLevels(agyModelId(v)) ?? []).length > 0)).toBe(true)
        // Persisted in ClaudeUI's own data folder (the test home), never under agy's.
        expect(agyModelCachePath().startsWith(path.join(geminiDir))).toBe(false)
        expect(JSON.parse(readFileSync(agyModelCachePath(), 'utf8')).models.length).toBe(
          values.length
        )
        // The live session's answer also proved the sign-in, and named the plan when there is one.
        expect(peekAgyAccount()).toEqual({ kind: 'ok' })
        const tier = peekAgyTier()
        const status = (await antigravityAuthProvider.probe()).google
        expect(status).toMatchObject(
          tier ? { authState: 'authenticated', label: tier.name } : { authState: 'authenticated' }
        )
        // The running model's own levels drive the session's effort control.
        const running = session.status.model?.modelId
        const levels = running ? agyEffortLevels(running) : null
        if (levels) {
          expect(session.capabilities.reasoning).toEqual(
            levels.length > 0 ? { effort: { levels } } : {}
          )
        }
      },
      STEP_MS
    )

    it(
      'a re-check asks agy again through the auxiliary session/new, and agrees with the live answer',
      async () => {
        const live = modelValues(peekAgyModels()!)
        invalidateAgyModelCache()
        const probed = modelValues(await discoverAgyModels())
        expect(probed.sort()).toEqual([...live].sort())
      },
      STEP_MS
    )
  }
)
