/**
 * Settings › Antigravity's channels (S7 Part B1), declared ONCE and served by both transports.
 *
 * ## Capabilities
 *
 * Both `config`, in the base remote grant set: the status reads what ClaudeUI already knows about
 * agy (no credential: agy keeps its own sign-in in the system keyring), and the re-check only asks
 * agy again, as opening the model picker or the sidebar may. Neither writes a file.
 *
 * - `antigravity:status` (`query`) NEVER starts agy: peeks only. A page open on every client must
 *   not cost an agy process each.
 * - `antigravity:recheck` (`command`): `recheckAgyModels()` forgets a believed sign-out and every
 *   back-off, then the sign-in probe, the catalog and the conversation list ask agy; one
 *   auxiliary agy serves all three (S6's FIFO host). Answers the new status.
 *
 * Sign-in is not here: it runs agy's own `agy acp --login` in the background (owner ruling
 * 2026-12-04) and lands with its own channels.
 *
 * Results carry no `ok` key (`unwrapEnvelope`).
 */
import type { AntigravityStatus } from '../../shared/types/api/antigravity'
import type { AuthStatus } from '../../shared/types'
import { agyAuthStatus } from '../auth/AntigravityAuthProvider'
import { peekAgyAccount, probeAgyAccount, type AgyProbeResult } from '../antigravity/agy-probe'
import {
  discoverAgyModels,
  peekAgyTier,
  recheckAgyModels,
  type AgyTier
} from '../antigravity/model-discovery'
import { agyDataDirs } from '../antigravity/agy-data-dirs'
import { agyHooksPath } from '../antigravity/agy-hooks-file'
import { agySessionListProblem, refreshAgySessionList } from '../services/antigravity-session-list'
import { logger } from '../services/logger'
import type { CommandRegistration } from './command-registry'

const LOG = 'AntigravityCommands'

/** The channels declared here; `registerSessionIpc` unbinds them before re-registering. */
export const ANTIGRAVITY_CHANNELS = ['antigravity:status', 'antigravity:recheck'] as const

/** What the commands read and start; tests inject fakes, the app's modules otherwise. */
export interface AntigravityCommandDeps {
  /** Never spawn. */
  peekAccount: () => AgyProbeResult | null
  peekTier: () => AgyTier | null
  listProblem: () => string | null
  hooksFile: () => string | null
  /** The re-check: each may start agy. */
  recheck: () => void
  probeAccount: () => Promise<unknown>
  discoverModels: () => Promise<unknown>
  refreshList: () => Promise<unknown>
}

function defaultHooksFile(): string | null {
  try {
    return agyHooksPath(agyDataDirs().geminiDir)
  } catch {
    // A relative CLAUDEUI_AGY_GEMINI_DIR: every agy start refuses it and says why.
    return null
  }
}

const DEFAULT_DEPS: AntigravityCommandDeps = {
  peekAccount: peekAgyAccount,
  peekTier: peekAgyTier,
  listProblem: agySessionListProblem,
  hooksFile: defaultHooksFile,
  recheck: recheckAgyModels,
  probeAccount: probeAgyAccount,
  discoverModels: discoverAgyModels,
  refreshList: () => refreshAgySessionList('explicit')
}

const NOTHING_KNOWN: AuthStatus = { authState: 'unknown', billingType: 'unknown' }

/** The page's status from what is known now (never spawns). */
export function antigravityStatus(deps: AntigravityCommandDeps = DEFAULT_DEPS): AntigravityStatus {
  const account = deps.peekAccount()
  return {
    signIn: account ? agyAuthStatus(account, deps.peekTier()) : NOTHING_KNOWN,
    listProblem: deps.listProblem(),
    hooksFile: deps.hooksFile()
  }
}

/** "Check again": ask agy afresh, then answer the status. A failed step shows in the status. */
export async function antigravityRecheck(
  deps: AntigravityCommandDeps = DEFAULT_DEPS
): Promise<AntigravityStatus> {
  deps.recheck()
  // The sign-in first: signed out, the catalog read spawns nothing more.
  const steps: Array<[string, () => Promise<unknown>]> = [
    ['sign-in probe', deps.probeAccount],
    ['model catalog', deps.discoverModels],
    ['conversation list', deps.refreshList]
  ]
  for (const [label, step] of steps) {
    try {
      await step()
    } catch (err) {
      logger.debug(LOG, `re-check: ${label} failed: ${(err as Error).message}`)
    }
  }
  return antigravityStatus(deps)
}

export function antigravityCommands(
  overrides: Partial<AntigravityCommandDeps> = {}
): Array<Omit<CommandRegistration, 'transport'>> {
  const deps: AntigravityCommandDeps = { ...DEFAULT_DEPS, ...overrides }
  return [
    {
      channel: 'antigravity:status',
      capability: 'config',
      kind: 'query',
      handler: async (): Promise<AntigravityStatus> => antigravityStatus(deps)
    },
    {
      channel: 'antigravity:recheck',
      capability: 'config',
      kind: 'command',
      handler: async (): Promise<AntigravityStatus> => antigravityRecheck(deps)
    }
  ]
}
