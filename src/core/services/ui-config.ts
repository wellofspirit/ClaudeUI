import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { logger } from './logger'
import { emitEvent } from './sync-host'
import { writeFileAtomicSync } from './write-json-atomic'
import { allSessionMeta, setSessionMeta, importSessionEnginesOnce } from './db'
import { isEngineId } from '../../shared/engine-label'
import { assertSafeIdSegment, isPathInside } from './path-containment'
import { normalizePiEngineConfig } from '../../shared/pi-model-allowlist'
import { HOST_OWNED_SETTINGS, type HostOwnedSetting } from '../../shared/app-settings'

const CONFIG_DIR = path.join(os.homedir(), '.claude', 'ui')
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json')
const SESSIONS_FILE = path.join(CONFIG_DIR, 'sessions.json')
const SLASH_COMMANDS_FILE = path.join(CONFIG_DIR, 'slash-commands.json')
const LEGACY_CONFIG_FILE = path.join(CONFIG_DIR, 'config.json')
const ENGINES_DIR = path.join(CONFIG_DIR, 'engines')
const VENDORS_DIR = path.join(CONFIG_DIR, 'vendors')
/** The engine-shared classifier trust lists (ADR-065 § Shared trust lists). */
const SHARED_AUTOMODE_FILE = path.join(CONFIG_DIR, 'automode.json')

export interface UISettings {
  [key: string]: unknown
}

export interface UISessionConfig {
  recentSessions?: string[]
  pinnedSessions?: string[]
  customTitles?: Record<string, string>
  worktreeInfoMap?: Record<string, import('../../shared/types').WorktreeInfo>
  /**
   * Engine + model per session. Maps sessionId → { engineId, model? }.
   * Absent keys are treated as claude. Written at session-creation time, updated
   * on model switch, and carried over on rekey. The `model` field seeds
   * `selectedModel` when the session is reopened (see session-store).
   */
  sessionEngines?: Record<
    string,
    {
      engineId: import('../../shared/types').EngineId
      model?: import('../../shared/types').ModelRef
      /** Read from the DB only (`session_meta.effort`); a save never writes it. */
      effort?: string
    }
  >
  hiddenSessions?: string[]
  hiddenProjects?: string[]
}

// Legacy combined config — kept for migration only
interface LegacyUIConfig {
  settings?: Record<string, unknown>
  recentSessions?: string[]
  pinnedSessions?: string[]
  customTitles?: Record<string, string>
}

function ensureDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  }
}

function readJson<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T
  } catch (err) {
    logger.warn('UIConfig', `Failed to read ${path.basename(filePath)}`, err)
    return null
  }
}

/**
 * Tracks the last content we wrote to each config file. Used by the watcher
 * to skip our own writes — purely content-based, no timing assumptions.
 */
const lastWrittenContent = new Map<string, string>()

function writeJson(filePath: string, data: unknown): void {
  ensureDir()
  const json = JSON.stringify(data, null, 2)
  // lastWrittenContent must equal the exact bytes on disk (the watcher skips
  // our own writes by content), so serialize once and hand the SAME string to
  // the atomic writer — a byte-for-byte drop-in for the old writeFileSync,
  // now temp-file + rename so a concurrent reader never sees a torn file (P1).
  lastWrittenContent.set(filePath, json)
  writeFileAtomicSync(filePath, json, { mode: 0o600 })
}

/**
 * Migrate from legacy config.json → split files on first access.
 * Runs once, then deletes the legacy file.
 */
function migrateLegacyConfig(): void {
  const legacy = readJson<LegacyUIConfig>(LEGACY_CONFIG_FILE)
  if (!legacy) return

  // Only write split files if they don't already exist
  if (!fs.existsSync(SETTINGS_FILE) && legacy.settings) {
    writeJson(SETTINGS_FILE, legacy.settings)
  }
  if (!fs.existsSync(SESSIONS_FILE)) {
    const sessions: UISessionConfig = {}
    if (legacy.recentSessions) sessions.recentSessions = legacy.recentSessions
    if (legacy.pinnedSessions) sessions.pinnedSessions = legacy.pinnedSessions
    if (legacy.customTitles) sessions.customTitles = legacy.customTitles
    if (Object.keys(sessions).length > 0) writeJson(SESSIONS_FILE, sessions)
  }

  // Remove legacy file
  try {
    fs.unlinkSync(LEGACY_CONFIG_FILE)
  } catch (err) {
    logger.warn('UIConfig', 'Failed to remove legacy config file', err)
  }
}

let migrated = false
function ensureMigrated(): void {
  if (migrated) return
  migrated = true
  migrateLegacyConfig()
}

let configPlaneMigrated = false

function migrateConfigPlane(): void {
  if (configPlaneMigrated) return
  configPlaneMigrated = true

  const raw = readJson<Record<string, unknown>>(SETTINGS_FILE)
  if (!raw) return

  let settingsChanged = false

  // Migrate sandbox/proxy → engines/claude.json
  if (raw.sandbox !== undefined || raw.proxy !== undefined) {
    const engineFilePath = path.join(ENGINES_DIR, 'claude.json')
    if (!fs.existsSync(ENGINES_DIR)) fs.mkdirSync(ENGINES_DIR, { recursive: true, mode: 0o700 })
    const existing = readJson<Record<string, unknown>>(engineFilePath) ?? {}
    if (raw.sandbox !== undefined && existing.sandbox === undefined) {
      existing.sandbox = raw.sandbox
    }
    if (raw.proxy !== undefined && existing.proxy === undefined) {
      existing.proxy = raw.proxy
    }
    writeJson(engineFilePath, existing)
    delete raw.sandbox
    delete raw.proxy
    settingsChanged = true
  }

  // Migrate anthropicEndpoint/modelOverride → vendors/anthropic.json
  if (raw.anthropicEndpoint !== undefined || raw.modelOverride !== undefined) {
    const vendorFilePath = path.join(VENDORS_DIR, 'anthropic.json')
    if (!fs.existsSync(VENDORS_DIR)) fs.mkdirSync(VENDORS_DIR, { recursive: true, mode: 0o700 })
    const existing = readJson<Record<string, unknown>>(vendorFilePath) ?? {}
    if (raw.anthropicEndpoint !== undefined && existing.endpoint === undefined) {
      existing.endpoint = raw.anthropicEndpoint
    }
    if (raw.modelOverride !== undefined && existing.modelOverride === undefined) {
      existing.modelOverride = raw.modelOverride
    }
    writeJson(vendorFilePath, existing)
    delete raw.anthropicEndpoint
    delete raw.modelOverride
    settingsChanged = true
  }

  if (settingsChanged) {
    writeJson(SETTINGS_FILE, raw)
  }
}

// ---------------------------------------------------------------------------
// Shared classifier trust lists — ~/.claude/ui/automode.json (ADR-065 phase 4)
// ---------------------------------------------------------------------------

/** The three keys that moved out of `engines/<engine>.json#autoMode`. */
const TRUST_LIST_KEYS = ['trustedDomains', 'trustedRegistries', 'protectedPatterns'] as const
type TrustListKey = (typeof TRUST_LIST_KEYS)[number]

/**
 * Every list `automode.json` holds: the three trust lists plus the judge
 * guidance lists (ADR-083 §4). The SAVE path walks this one; the migration walks
 * {@link TRUST_LIST_KEYS} only, because the guidance lists never lived in an
 * engine file and have nothing to migrate.
 */
const SHARED_AUTOMODE_LIST_KEYS = [...TRUST_LIST_KEYS, 'judgeAllow', 'judgeBlock'] as const

/** The engines that ever wrote a trust list — Claude runs cli.js's classifier. */
const TRUST_LIST_ENGINES = ['opencode', 'pi'] as const

/**
 * The one on-disk representation of a list entry: trimmed and non-empty. The
 * IPC perimeter enforces the same shape on writes, so a value that survives the
 * migration is always a value the settings UI can save back.
 */
function normalizeTrustEntries(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

let sharedTrustListsMigrated = false

/**
 * Union the two engines' old trust lists into `automode.json`, ONCE.
 *
 * Read-time and idempotent, like {@link migrateConfigPlane}. UNION rather than
 * "first one wins" because the lists are permissions in reverse: dropping a
 * trusted host from one engine's judge would silently make that judge stricter
 * than the user configured it, and there is no UI left to notice with. Order is
 * existing shared → opencode → pi, deduped on the exact string; nothing is ever
 * dropped.
 *
 * The engine files are then stripped of the three keys and rewritten, so the
 * next `loadEngineConfig` sees the block `AutoModeConfig` now describes. A
 * second run finds no key to strip and writes nothing — including on a fresh
 * install, which must NOT gain an empty `automode.json`. Every other key of
 * `automode.json` (the judge guidance lists) is carried over untouched.
 */
function migrateSharedTrustLists(): void {
  if (sharedTrustListsMigrated) return
  sharedTrustListsMigrated = true

  try {
    const shared =
      readJson<import('../../shared/types').SharedAutoModeConfig>(SHARED_AUTOMODE_FILE) ?? {}
    const merged: Record<TrustListKey, string[]> = {
      trustedDomains: normalizeTrustEntries(shared.trustedDomains) ?? [],
      trustedRegistries: normalizeTrustEntries(shared.trustedRegistries) ?? [],
      protectedPatterns: normalizeTrustEntries(shared.protectedPatterns) ?? []
    }

    // True once any engine file actually CARRIED one of the keys. It is what
    // gates the write, so a re-run (nothing left to strip) touches no file.
    let stripped = false

    for (const engineId of TRUST_LIST_ENGINES) {
      const filePath = path.join(ENGINES_DIR, `${engineId}.json`)
      const raw = readJson<Record<string, unknown>>(filePath)
      if (!raw || typeof raw !== 'object') continue
      const auto = raw.autoMode
      if (!auto || typeof auto !== 'object' || Array.isArray(auto)) continue
      const autoBlock = auto as Record<string, unknown>

      let engineChanged = false
      for (const key of TRUST_LIST_KEYS) {
        if (!(key in autoBlock)) continue
        const entries = normalizeTrustEntries(autoBlock[key])
        if (entries === null) {
          // A hand-edited non-array. Nothing to union; the key is dead once
          // `AutoModeConfig` stops declaring it, so it goes too.
          logger.warn(
            'UIConfig',
            `engines/${engineId}.json autoMode.${key} is not an array — dropped by the shared-trust-list migration`
          )
        } else {
          for (const entry of entries) {
            if (!merged[key].includes(entry)) merged[key].push(entry)
          }
        }
        delete autoBlock[key]
        engineChanged = true
        stripped = true
      }
      if (engineChanged) writeJson(filePath, raw)
    }

    if (!stripped) return

    // Start from the existing file, not from `{}`: the trust lists are only
    // three of its keys, and the rewrite must not drop the others (the judge
    // guidance lists, ADR-083 §4) — a migration that fires on a profile an older
    // client wrote trust keys back into would otherwise erase them.
    const next: Record<string, unknown> =
      shared && typeof shared === 'object' && !Array.isArray(shared) ? { ...shared } : {}
    for (const key of TRUST_LIST_KEYS) {
      if (merged[key].length > 0) next[key] = merged[key]
      else delete next[key]
    }
    writeJson(SHARED_AUTOMODE_FILE, next)
  } catch (err) {
    logger.warn('UIConfig', 'Shared trust-list migration failed', err)
  }
}

/**
 * The shared trust lists. Runs the migration first: a session can read these
 * before anything has called {@link loadSettings}, and reading a not-yet-created
 * `automode.json` would hand the judge empty lists while the values still sat in
 * the engine file.
 */
export function loadSharedAutoModeConfig(): import('../../shared/types').SharedAutoModeConfig {
  migrateSharedTrustLists()
  return readJson<import('../../shared/types').SharedAutoModeConfig>(SHARED_AUTOMODE_FILE) ?? {}
}

/**
 * Replaces the shared trust and guidance lists and the read-only bypass switch.
 * An empty list is written as an ABSENT key, and so is `readOnlyBypass: true`
 * (the default): only an explicit `false` is stored. `blockHoldSeconds` is
 * clamped to whole seconds in [0, 600], and 0 (the default) is absent too, and
 * `captureJudgeReplies` is stored only as `true`. The object is REBUILT from
 * the known keys rather than spread, so a key missing from
 * {@link SHARED_AUTOMODE_LIST_KEYS} (or not handled below) is dropped on save —
 * which is why the guidance lists have to be named there.
 */
export function saveSharedAutoModeConfig(
  config: import('../../shared/types').SharedAutoModeConfig
): void {
  // The migration must not run AFTER this write and re-union stale engine
  // entries on top of a list the user just emptied.
  migrateSharedTrustLists()
  const next: import('../../shared/types').SharedAutoModeConfig = {}
  for (const key of SHARED_AUTOMODE_LIST_KEYS) {
    const entries = normalizeTrustEntries(config[key])
    if (entries && entries.length > 0) next[key] = entries
  }
  // Boolean only: anything else (a hand-edited "false" string) is not an
  // opt-out and is dropped, leaving the bypass at its default.
  if (config.readOnlyBypass === false) next.readOnlyBypass = false
  // ADR-091 part 6 — the default (0, no hold) is the absent key.
  const holdSeconds = normalizeBlockHoldSeconds(config.blockHoldSeconds)
  if (holdSeconds > 0) next.blockHoldSeconds = holdSeconds
  // Diagnostics switch: only an explicit `true` is stored; off is the absent key.
  if (config.captureJudgeReplies === true) next.captureJudgeReplies = true
  writeJson(SHARED_AUTOMODE_FILE, next)
}

/** The longest a judge block may hold for the user (ADR-091 part 6). */
export const BLOCK_HOLD_MAX_SECONDS = 600

/**
 * `SharedAutoModeConfig.blockHoldSeconds` as the hold uses it: whole seconds in
 * [0, {@link BLOCK_HOLD_MAX_SECONDS}]. Anything that is not a finite number —
 * an absent key, a hand-edited string — is 0, the default: no hold.
 */
export function normalizeBlockHoldSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(BLOCK_HOLD_MAX_SECONDS, Math.max(0, Math.round(value)))
}

/**
 * The migrations that move legacy app-settings keys into the engine and vendor files, for a
 * caller that reads an engine config before anything has read the app settings (the sandbox
 * migration at boot). Idempotent.
 */
export function ensureConfigPlaneMigrated(): void {
  ensureMigrated()
  migrateConfigPlane()
}

export function loadSettings(): UISettings {
  ensureConfigPlaneMigrated()
  migrateSharedTrustLists()
  return readJson<UISettings>(SETTINGS_FILE) ?? {}
}

export function saveSettings(settings: UISettings): void {
  writeJson(SETTINGS_FILE, settings)
}

/**
 * The one writer of the host-owned settings (`HOST_OWNED_SETTINGS`): a read-modify-write of
 * settings.json, then the `config:settings-changed` a client save emits, so
 * every replica and `applySettings` see it. A `null` value removes the key; a
 * key the patch leaves out is kept.
 */
export function saveHostOwnedSettings(
  patch: Partial<Record<HostOwnedSetting, string | null>>
): void {
  const settings: UISettings = { ...loadSettings() }
  for (const key of HOST_OWNED_SETTINGS) {
    if (!(key in patch)) continue
    const value = patch[key]
    if (value === null || value === undefined) delete settings[key]
    else settings[key] = value
  }
  saveSettings(settings)
  emitEvent('config:settings-changed', [settings])
}

export function loadSessionConfig(): UISessionConfig {
  ensureMigrated()
  // Read raw so we can inspect legacy keys before full parse
  const raw = readJson<Record<string, unknown>>(SESSIONS_FILE) ?? {}

  // --- One-time import: sessionEngines from sessions.json → DB ---
  // Handle legacy sessionProviders → sessionEngines normalisation first so the
  // import sees a consistent shape.
  let fileSessionEngines:
    Record<string, { engineId: string; model?: import('../../shared/types').ModelRef }> | undefined

  if (raw.sessionProviders && !raw.sessionEngines) {
    const legacy = raw.sessionProviders as Record<string, unknown>
    const normalised: Record<string, { engineId: 'claude' }> = {}
    for (const id of Object.keys(legacy)) {
      normalised[id] = { engineId: 'claude' }
    }
    fileSessionEngines = normalised
  } else if (raw.sessionEngines) {
    fileSessionEngines = raw.sessionEngines as typeof fileSessionEngines
  }

  if (fileSessionEngines && Object.keys(fileSessionEngines).length > 0) {
    importSessionEnginesOnce(fileSessionEngines)
  }

  // Strip sessionEngines + sessionProviders from the JSON-sourced config;
  // authoritative copy now lives in the DB.
  delete raw.sessionEngines
  delete raw.sessionProviders

  const config = raw as UISessionConfig

  // Source sessionEngines from DB, reconstructing ModelRef on read
  config.sessionEngines = allSessionMeta()

  return config
}

/**
 * False when sessions.json exists but does not parse. {@link loadSessionConfig}
 * degrades that to an empty config, which is fine for a UI that just shows nothing
 * but not for a caller deciding that NOTHING references some id. A missing file is
 * a genuinely empty registry and reads as readable.
 */
export function sessionConfigIsReadable(): boolean {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return true
    // An object, as `loadSessionConfig` reads it: `null` or an array would load
    // as `{}` too, and must not read as "nothing is referenced".
    const parsed: unknown = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf-8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

export function saveSessionConfig(config: UISessionConfig): void {
  // Persist sessionEngines to the DB, not the JSON file.
  // The renderer sends the full UISessionConfig (including sessionEngines) so we
  // extract it here, write it to the DB, and strip it before writing the JSON.
  if (config.sessionEngines) {
    // Add/update entries present in the incoming map
    for (const [sessionId, meta] of Object.entries(config.sessionEngines)) {
      // A client's map is untrusted wire input: an engine this build does not ship (a stale
      // client still naming `codex`) is dropped rather than stored.
      if (!isEngineId(meta?.engineId)) continue
      setSessionMeta(sessionId, meta)
    }

    // Entries ABSENT from the incoming map are left alone. A client's map is its
    // own snapshot, not the registry: a session another client or core created a
    // moment ago is simply unknown to it, and the delete-absent loop that used to
    // follow here wiped that session's engine/model row (a remote-created
    // session reverted to Claude on every connected client). The deletions that
    // loop stood in for happen host-side on the event that causes them — the
    // rekey (`SessionManager.rekey`) and an explicit delete
    // (`handlers-core.deleteSession` / `deleteProject`).
  }

  // Write the rest (recentSessions, pinnedSessions, customTitles, etc.) to JSON
  // without sessionEngines — the DB is now the authoritative source.
  //
  // Per-key presence, as the reducer reads `config:sessions-changed`: a key in the
  // payload replaces that key, an absent key keeps its stored value. A save that
  // carries only part of the registry (the history loader sends `{ sessionEngines }`
  // alone) used to REPLACE the file and wipe every other key on disk, which showed
  // only after a restart because the replicas apply the payload per key.
  const { sessionEngines: _dropped, ...rest } = config
  const {
    sessionEngines: _storedEngines,
    sessionProviders: _storedProviders,
    ...stored
  } = readJson<Record<string, unknown>>(SESSIONS_FILE) ?? {}
  writeJson(SESSIONS_FILE, { ...stored, ...rest })
}

/**
 * A session's custom title follows its rekey (client-id → engine session id).
 *
 * The reducer renames the key in every replica, but sessions.json is written only
 * by clients' saves, so a title set before the rekey (the session tools name a
 * session they start) stayed under the old id on disk until some client happened
 * to save the registry. This moves just that key, on the host, with no client
 * needed. An existing title under the new id wins. Returns whether it moved one.
 */
export function moveCustomTitle(oldId: string, newId: string): boolean {
  if (oldId === newId) return false
  const titles = loadSessionConfig().customTitles
  if (!titles || titles[oldId] === undefined) return false
  const { [oldId]: moving, ...rest } = titles
  saveSessionConfig({ customTitles: newId in rest ? rest : { ...rest, [newId]: moving } })
  return true
}

export interface SlashCommandCache {
  name: string
  description?: string
}

export function loadSlashCommands(): SlashCommandCache[] {
  return readJson<SlashCommandCache[]>(SLASH_COMMANDS_FILE) ?? []
}

export function saveSlashCommands(commands: SlashCommandCache[]): void {
  writeJson(SLASH_COMMANDS_FILE, commands)
}

/**
 * Resolve `<dir>/<id>.json`, refusing anything that is not a plain id.
 *
 * The SERVICE-LAYER backstop (S1b review F1). `engineId` / `vendorId` are
 * caller-supplied and, since the S1b sweep, remotely so: `config:save-engine-config`
 * with `engineId: '../../settings'` would land on `~/.claude/settings.json` —
 * Claude Code's hooks and permissions file, whose contents run with no approval
 * gate. The registration perimeter (`ipc/config-commands.ts`) validates first;
 * this is the belt behind it, because the file that BUILDS the path is the only
 * place that cannot be bypassed by a new caller.
 *
 * Two checks rather than one, for the same reason the terminal has two: the slug
 * says the id is an id, and `isPathInside` says the joined result really did stay
 * under its root — which stays true even if the pattern is ever loosened.
 */
function configFileFor(dir: string, id: unknown, label: string): string {
  assertSafeIdSegment(id, label)
  const filePath = path.join(dir, `${id}.json`)
  if (!isPathInside(dir, filePath)) throw new Error(`Invalid ${label}: ${JSON.stringify(id)}`)
  return filePath
}

/**
 * Per-engine read-time normalisers: an older on-disk shape is read as the
 * current one, and the next save persists it. The file is never rewritten on
 * read. Every reader — main-process and renderer (through IPC) — goes through
 * `loadEngineConfig`, so this is the one place a migration needs to live.
 */
const ENGINE_CONFIG_NORMALISERS: Partial<
  Record<string, (config: import('../../shared/types').EngineConfig) => unknown>
> = {
  // ADR-074 §1: the global `<provider>/<model>` list becomes a per-provider record.
  pi: normalizePiEngineConfig
}

/** A settings editor replaces the whole file. Only a genuinely missing file may start empty. */
function readEngineForEdit(filePath: string): import('../../shared/types').EngineConfig {
  let contents: string
  try {
    contents = fs.readFileSync(filePath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error('Could not read engine settings', { cause: error })
  }
  try {
    const value = JSON.parse(contents)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // Never forward a JSON parse error containing private config text.
  }
  throw new Error('Invalid engine settings')
}

export function loadEngineConfig(
  engineId: string,
  forEdit = false
): import('../../shared/types').EngineConfig {
  const filePath = configFileFor(ENGINES_DIR, engineId, 'engineId')
  const config = forEdit
    ? readEngineForEdit(filePath)
    : (readJson<import('../../shared/types').EngineConfig>(filePath) ?? {})
  ENGINE_CONFIG_NORMALISERS[engineId]?.(config)
  return config
}

export function saveEngineConfig(
  engineId: string,
  config: import('../../shared/types').EngineConfig
): void {
  const filePath = configFileFor(ENGINES_DIR, engineId, 'engineId')
  if (!fs.existsSync(ENGINES_DIR)) fs.mkdirSync(ENGINES_DIR, { recursive: true, mode: 0o700 })
  writeJson(filePath, config)
}

export function loadVendorConfig(vendorId: string): import('../../shared/types').VendorConfig {
  const filePath = configFileFor(VENDORS_DIR, vendorId, 'vendorId')
  return readJson<import('../../shared/types').VendorConfig>(filePath) ?? {}
}

export function saveVendorConfig(
  vendorId: string,
  config: import('../../shared/types').VendorConfig
): void {
  const filePath = configFileFor(VENDORS_DIR, vendorId, 'vendorId')
  if (!fs.existsSync(VENDORS_DIR)) fs.mkdirSync(VENDORS_DIR, { recursive: true, mode: 0o700 })
  writeJson(filePath, config)
}

/**
 * Watch settings.json and sessions.json for external changes (e.g. another app instance).
 * Sends IPC events to the renderer when a file is modified by someone else.
 *
 * Uses fs.watchFile (stat polling) instead of fs.watch because:
 * - fs.watch on macOS fires events before file content is flushed, causing stale reads
 * - fs.watch on file directly breaks on inode changes (atomic writes)
 * - fs.watchFile compares mtime between polls and always reads current content
 *
 * Polling interval is 500ms — a good balance between responsiveness and CPU.
 * For just 2 small config files, the stat overhead is negligible.
 */
export function startConfigWatcher(): () => void {
  ensureDir()

  const watched: {
    filePath: string
    channel: 'config:settings-changed' | 'config:sessions-changed'
  }[] = [
    { filePath: SETTINGS_FILE, channel: 'config:settings-changed' },
    { filePath: SESSIONS_FILE, channel: 'config:sessions-changed' }
  ]

  for (const entry of watched) {
    // Ensure file exists so watchFile has something to stat
    if (!fs.existsSync(entry.filePath)) {
      writeJson(entry.filePath, {})
    }

    fs.watchFile(entry.filePath, { interval: 500 }, () => {
      let content: string
      try {
        content = fs.readFileSync(entry.filePath, 'utf-8')
      } catch (err) {
        logger.warn('UIConfig', `Watcher failed to read ${path.basename(entry.filePath)}`, err)
        return
      }

      // Skip if the content matches what we last wrote (our own save)
      if (content === lastWrittenContent.get(entry.filePath)) return

      try {
        const data = JSON.parse(content)
        emitEvent(entry.channel, [data])
      } catch (err) {
        logger.warn('UIConfig', `Malformed JSON in ${path.basename(entry.filePath)}`, err)
      }
    })
  }

  return () => {
    for (const entry of watched) {
      fs.unwatchFile(entry.filePath)
    }
  }
}
