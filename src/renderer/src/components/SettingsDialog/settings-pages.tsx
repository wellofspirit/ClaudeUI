/**
 * The settings PAGE model (ADR-065).
 *
 * The dialog used to be organised by which FILE a setting is written to —
 * "Common" was ClaudeUI's settings.json, "Engine" was `engines/*.json`,
 * "Configuration" was the engine's own config, "Vendor" was `vendors/*.json`.
 * That put one concept in several places (the auto-mode judge under both
 * opencode and pi, dispatch twice, model defaults in four sections) and left
 * ~20 of the 43 sections with three rows or fewer.
 *
 * Here, settings are organised by TASK: pages in rail groups, each page an
 * ordered list of GROUPS, each group a card of rows. Storage location becomes a
 * tag on the group header — information, never navigation.
 *
 * The item bodies are NOT re-implemented: every group points at the very same
 * `SettingItem` objects `SECTIONS` already exports, so a setting has exactly one
 * render path and one home. `itemsOf()` throws at module load on a typo'd key,
 * so a dropped setting fails the test run rather than vanishing from the UI.
 *
 * Import direction is one-way: this file imports FROM `settings-sections.tsx`
 * and never the reverse (that file imports the pane components, so the reverse
 * edge would be a cycle). Anything both sides need lives in `settings-target.ts`.
 */
import type { EngineId } from '../../../../shared/types'
import type { AppSettings } from '../../../../shared/app-settings'
import type { EngineCapabilities } from '../../../../shared/model-capabilities'
import { engineMeta } from '../../../../shared/engine-meta'
import { DEFAULT_SETTINGS, sessionToolsEnabled } from '../../../../shared/app-settings'
import {
  DispatchIntoSection,
  DispatchLimitsSection,
  SECTIONS,
  appDefault,
  type Section,
  type SettingItem
} from './settings-sections'
import {
  SettingRow,
  SettingsToggle,
  NumberField,
  ActionRow,
  ClaudeDisableAutoModeSetting,
  type AppliesOn
} from './settings-controls'
import type { SettingsPageId, SettingsTarget } from './settings-target'
import { notInstalledTitle, type EngineRuns } from './harness-view'
import { UsageHubSettings } from './UsageHubSettings'
import { HarnessesInstalled, HarnessesPageActions } from './HarnessesInstalled'
import { HarnessUpdateSettings } from './HarnessUpdateSettings'
import {
  AntigravityConversations,
  AntigravityHarness,
  AntigravityHook,
  AntigravityModels,
  AntigravitySignIn
} from './AntigravitySettings'
import { UpdatesSettings } from './UpdatesSettings'
import { AgentColoursSection, DispatchTileColourSection } from './AgentColours'
import { ContextPressureSettings } from './ContextPressureSettings'
import {
  MediaEnginesSettings,
  MediaJobsSettings,
  MediaModelsSettings,
  MediaOutputSettings
} from './MediaGenerationSettings'

export type { SettingsPageId, SettingsTarget } from './settings-target'

export type RailGroupId = 'app' | 'features' | 'engines'

export interface SettingsGroup {
  /** Unique within its page; used in deep links and as the rail sub-entry id. */
  id: string
  label: string
  /**
   * Header tag naming the file this group writes. Omit for ClaudeUI's own
   * settings.json. A function when the file depends on the selected engine —
   * and one that may return `undefined` for the engine whose values DO live in
   * ClaudeUI's own settings (Claude's effort defaults).
   */
  storage?: string | ((engine: EngineId) => string | undefined)
  /** Header badge text (e.g. 'All engines'). */
  badge?: string
  /**
   * The group header's ONE optional action (`board-RowVocabulary.png` § group
   * chrome) — a tinted button at the right of the header, after the badge and
   * the storage tag.
   *
   * It carries an EVENT NAME rather than a callback because a group definition
   * is a static, module-level object while the state the action drives lives in
   * the pane the group renders (the provider list owns its Manage/Add sheet).
   * The header dispatches `new CustomEvent(event)` on `window` and the pane
   * listens — the same one-way, closure-free channel the settings deep link
   * (`open-settings`) already uses between panes and the shell, and the only
   * shape that keeps BOTH views' header a single button with no plumbing.
   *
   * `disabled` + `title` are for an action whose destination has not landed
   * yet: the header layout is real, the button says why it does nothing.
   */
  action?: {
    label: string
    testid: string
    /** `window` CustomEvent name dispatched on click. Unique per action. */
    event: string
    disabled?: boolean
    title?: string
  }
  /** Capability gate, evaluated against the page's engine (sandbox/proxy). */
  requires?: 'sandbox' | 'proxy'
  /**
   * The harnesses this group serves, when it serves nothing else: hidden (and
   * out of search) while none of them runs (ADR-082 §8, `visibleGroups`).
   */
  harnesses?: readonly EngineId[]
  /**
   * A `byEngine` group whose segment picks a dispatch TARGET (ADR-082 §8): a
   * target that cannot run is greyed and unselectable rather than hidden, and
   * Claude counts as runnable only while a harness that can call it runs. Every
   * other `byEngine` group hides the segments of a harness that does not run.
   */
  dispatchTargets?: boolean
  /**
   * One line under the card, with the "applies later" badge when the whole
   * group takes effect at a later moment (ADR-065's three-value vocabulary).
   * Replaces the per-pane prose footers.
   *
   * Both may be functions of the selected engine, resolved like `storage`:
   * "Default models" applies on the next opencode SERVER start but the next
   * Claude SESSION, so one static string would be wrong for two engines out of
   * three. Returning `undefined` means the group says nothing for that engine.
   */
  note?: string | ((engine: EngineId) => string | undefined)
  appliesOn?: AppliesOn | ((engine: EngineId) => AppliesOn | undefined)
  /** Exactly one of `items` / `byEngine`. byEngine draws an engine segment. */
  items?: SettingItem[]
  byEngine?: Partial<Record<EngineId, SettingItem[]>>
  /**
   * A `byEngine` group that FOLLOWS another group's segment instead of drawing
   * its own: names a sibling group id on the same page, whose current selection
   * picks this group's item list. The dispatch page's Limits card is the same
   * target as the Dispatch-into card above it, so two segments on one page
   * would let the user put them out of step (ADR-065 amendment, board
   * `board2-Dispatch.png`).
   */
  engineFrom?: string
}

export interface SettingsPage {
  id: SettingsPageId
  label: string
  rail: RailGroupId
  /** 14px, stroke 1.8 — the rail's icon size (the boards). */
  icon: React.JSX.Element
  /** One line under the title. */
  description: string
  /**
   * Page-level controls drawn at the right of the title (under the description
   * on a phone): actions and status that belong to the whole page rather than
   * to one group — the Installed page's Detect again and install progress.
   */
  accessory?: React.ComponentType
  /** A per-harness page's engine (drives the gating). */
  engine?: EngineId
  groups: SettingsGroup[]
}

export const RAIL_GROUPS: ReadonlyArray<{ id: RailGroupId; label: string }> = [
  { id: 'app', label: 'App' },
  { id: 'features', label: 'Features' },
  // The id predates ADR-082's rename; only the label is user-facing.
  { id: 'engines', label: 'Harnesses' }
]

// ── Item lookup ──────────────────────────────────────────────────────

function sectionOf(sectionId: string): Section {
  const section = SECTIONS.find((s) => s.id === sectionId)
  if (!section) throw new Error(`settings-pages: no section "${sectionId}"`)
  return section
}

/**
 * The items of a section — all of them, or the named keys in the given order.
 * Throws at MODULE LOAD on an unknown id/key, so a typo fails every test that
 * imports this file instead of silently dropping a setting from the UI.
 */
function itemsOf(sectionId: string, keys?: string[]): SettingItem[] {
  const section = sectionOf(sectionId)
  if (!keys) return section.items
  return keys.map((key) => {
    const item = section.items.find((i) => i.key === key)
    if (!item) throw new Error(`settings-pages: section "${sectionId}" has no item "${key}"`)
    return item
  })
}

// ── Rows defined here, not in a legacy section ───────────────────────

/**
 * The Sessions page cross-links to the Claude sandbox rather than repeating its
 * master toggle: a setting has exactly one home (ADR-065).
 */
const SANDBOX_CROSS_LINK: SettingItem = {
  key: 'sandboxCrossLink',
  label: 'Command sandbox',
  keywords: 'sandbox isolation network filesystem claude seatbelt bubblewrap',
  render: (_s, _u, _e, _ue, _v, _uv, ctx) => (
    <ActionRow
      testid="SandboxCrossLinkRow"
      label="Command sandbox"
      description="Isolation, network and filesystem rules live on the Claude Code page."
      engine="claude"
      action="Configure"
      onAction={() => ctx?.navigate({ page: 'claude', group: 'sandbox' })}
    />
  )
}

/**
 * A group where two of three engines would show nothing gets ONE dimmed
 * explanatory row, never an empty segment (ADR-065).
 */
const OTHER_ENGINE_PERMISSIONS: SettingItem = {
  key: 'otherEnginePermissions',
  label: 'opencode and pi',
  // About those two alone, so it goes while neither runs (ADR-082 §8).
  harnesses: ['opencode', 'pi'],
  keywords: 'opencode pi permission rules autonomy mapping',
  render: () => (
    <SettingRow
      testid="OtherEnginePermissionsRow"
      dimmed
      label="opencode and pi"
      description="Map the autonomy mode above onto their own permission rulesets. Nothing to configure."
    />
  )
}

/** The About page. The version footer the redesign removed lives here now. */
const VERSIONS: SettingItem = {
  key: 'versions',
  label: 'Versions',
  keywords: 'version about build claudeui cli release',
  render: (_s, _u, _e, _ue, _v, _uv, ctx) => {
    const app = ctx?.versionInfo?.appVersion
    const cli = ctx?.versionInfo?.cliVersion
    return (
      <div data-testid="AboutVersionsRows" className="divide-y divide-border/55">
        <SettingRow testid="AboutVersionsRows.row" dataId="app" label="ClaudeUI">
          <span className="text-[12px] text-text-secondary tabular-nums">
            {app ? (/^\d/.test(app) ? `v${app}` : app) : '…'}
          </span>
        </SettingRow>
        <SettingRow testid="AboutVersionsRows.row" dataId="cli" label="Claude Code CLI">
          <span className="text-[12px] text-text-secondary tabular-nums">{cli ?? '…'}</span>
        </SettingRow>
      </div>
    )
  }
}

/** Item keys defined in THIS file rather than pulled from `SECTIONS`. */
/**
 * The usage hub (ADR-072). Page-local rather than a `SECTIONS` item because
 * none of it is a ClaudeUI setting: the whole group writes `usage_hub_config`
 * in the operational database through its own channels, the way the remote
 * server config does.
 */
const USAGE_HUB: SettingItem = {
  key: 'usageHub',
  label: 'Usage hub',
  keywords:
    'usage hub sync metering device token cloudflare access service token machines resync forget combined spend',
  render: () => <UsageHubSettings />
}

/**
 * The Installed page's rows (ADR-082 §2). Page-local: the harness selection is
 * main's own file (`harnesses.json`, written only through `harness:*`), never a
 * ClaudeUI setting.
 */
const HARNESSES_INSTALLED: SettingItem = {
  key: 'harnessesInstalled',
  label: 'Installed harnesses',
  keywords:
    'harness harnesses installed install download update version tested latest system bundled managed claude code opencode pi detect path',
  render: () => <HarnessesInstalled />
}

/**
 * The Installed page's update rows (ADR-082 §6): Install updates and Check
 * now. Page-local for the same reason: `updates` in `harnesses.json`, written
 * only through `harness:set-update-mode`.
 */
const HARNESS_UPDATES: SettingItem = {
  key: 'harnessUpdates',
  label: 'Install updates',
  keywords:
    'harness harnesses update updates install automatically ask me check now new version latest tested upstream',
  render: () => <HarnessUpdateSettings />
}
/**
 * Settings › Updates (auto-update design §8): ClaudeUI's own updates. Page-local:
 * channel, mode and the rebuild source are host-owned app settings that save
 * through the update service's admin commands, never the generic settings save,
 * and the rows around them (the build, Check now, the skipped version) are the
 * service's own.
 */
const APP_UPDATES: SettingItem = {
  key: 'appUpdates',
  label: 'ClaudeUI updates',
  keywords:
    'update updates upgrade release version build channel stable pre-release prerelease download automatically ask me off check now skip skipped undo rebuild source checkout local build relaunch restart',
  render: (s) => <UpdatesSettings settings={s} />
}

/**
 * ADR-094: one engine's agent types and their tile colours. Page-local, one item
 * per engine page: the types come from the host (`config:list-agent-types`), the
 * overrides are ClaudeUI's own `agentTypeColors` setting.
 */
function agentColoursItem(engine: EngineId): SettingItem {
  return {
    key: `${engine}AgentColours`,
    label: 'Agent colours',
    keywords:
      'agent colours colors tile letter palette subagent type roster card swatch override auto',
    render: (s, u) => <AgentColoursSection engine={engine} settings={s} update={u} />
  }
}
const CLAUDE_AGENT_COLOURS = agentColoursItem('claude')
const OPENCODE_AGENT_COLOURS = agentColoursItem('opencode')
const PI_AGENT_COLOURS = agentColoursItem('pi')

/**
 * ADR-094: the cross-engine dispatch tile's one colour. It belongs to no engine
 * (it marks work handed to ANOTHER harness), so it lives on the dispatch page,
 * beside the other app-level dispatch setting.
 */
const DISPATCH_TILE_COLOUR: SettingItem = {
  key: 'dispatchTileColour',
  label: 'Cross-engine dispatch (X)',
  keywords: 'dispatch tile colour color x agent palette cross engine',
  render: (s, u) => <DispatchTileColourSection settings={s} update={u} />
}

/**
 * Session tools, slice 4: when a long session should hand off (mode + thresholds), with
 * where each open model compacts. App-level, in ClaudeUI's own settings.json.
 */
const CONTEXT_PRESSURE: SettingItem = {
  key: 'contextPressure',
  label: 'Context pressure',
  keywords:
    'context pressure window full threshold percent hand off handoff new session continue compact auto ask banner',
  render: (s, u) => <ContextPressureSettings settings={s} update={u} />
}

/**
 * Session tools, host-wide switch: the `session_*` tools and their prompt guidance on every
 * engine. On by default; read at spawn, so off applies to sessions started afterwards.
 */
const SESSION_TOOLS: SettingItem = {
  key: 'sessionTools',
  label: 'Session tools',
  keywords:
    'session tools agents start hand off message sessions other sessions session_start session_list propose proposal disable off',
  render: (s, u) => (
    <SettingsToggle
      testid="SettingsSessionTools"
      label="Session tools"
      description="Lets agents list, read, message, start and hand off to your other sessions (and see the tools' guidance in their prompt). Turn off to remove them from every engine. Applies to sessions started after the change; an open session's tools answer that they are off."
      appliesOn="next-session"
      modified={!sessionToolsEnabled(s)}
      onReset={() => u({ sessionTools: undefined })}
      checked={sessionToolsEnabled(s)}
      onChange={(v) => u({ sessionTools: v ? undefined : false })}
    />
  )
}

/**
 * The start gate's two rules (ADR-104 §6), each with an off switch for unattended runs. Read at
 * every check, so a change binds open sessions.
 */
const SESSION_TAINT_GATE: SettingItem = {
  key: 'sessionToolsTaintGate',
  label: 'Block starts after messages from other sessions',
  keywords:
    'session tools taint gate message other session agent start hand off handoff proposal card overnight unattended',
  render: (s, u) => (
    <SettingsToggle
      testid="SettingsSessionTaintGate"
      label="Block starts after messages from other sessions"
      description="A turn that has read a message from another session or an agent cannot start or hand off a session; the call becomes a card you start. Off lets it: text another session wrote can then become the first prompt of a new session at this session's permission mode, and auto mode treats that prompt as your instruction."
      {...appDefault(s, u, 'sessionToolsTaintGate')}
      checked={s.sessionToolsTaintGate}
      onChange={(v) => u({ sessionToolsTaintGate: v })}
    />
  )
}

const SESSION_AGENT_START_GATE: SettingItem = {
  key: 'sessionToolsAgentStartGate',
  label: 'Block starts from agent-started sessions',
  keywords:
    'session tools agent started created start hand off handoff chain proposal card overnight unattended',
  render: (s, u) => (
    <SettingsToggle
      testid="SettingsSessionAgentStartGate"
      label="Block starts from agent-started sessions"
      description="A session another session started cannot start or hand off a session until you type into it. Off lets a chain of hand-offs continue without you."
      {...appDefault(s, u, 'sessionToolsAgentStartGate')}
      checked={s.sessionToolsAgentStartGate}
      onChange={(v) => u({ sessionToolsAgentStartGate: v })}
    />
  )
}

/** A turn cap: a whole number, 0 = unlimited. An empty field resets to the default. */
function turnCapRow(
  key: 'sessionToolsAgentTurnBudget' | 'sessionToolsDispatchWakeCap',
  testid: string,
  label: string,
  description: string
): SettingItem['render'] {
  function TurnCapRow(s: AppSettings, u: (p: Partial<AppSettings>) => void): React.JSX.Element {
    return (
      <SettingRow
        testid={testid}
        label={label}
        description={description}
        {...appDefault(s, u, key)}
      >
        <NumberField
          testid={`${testid}.input`}
          value={s[key]}
          min={0}
          unit={s[key] === 0 ? 'unlimited' : 'turns'}
          onChange={(v) =>
            u({
              [key]: v === undefined ? DEFAULT_SETTINGS[key] : Math.max(0, Math.round(v))
            } as Partial<AppSettings>)
          }
        />
      </SettingRow>
    )
  }
  return TurnCapRow
}

const SESSION_AGENT_TURN_BUDGET: SettingItem = {
  key: 'sessionToolsAgentTurnBudget',
  label: 'Turns other sessions may start',
  keywords: 'session tools agent turn budget limit wake message other session held inbox unlimited',
  render: turnCapRow(
    'sessionToolsAgentTurnBudget',
    'SettingsSessionAgentTurnBudget',
    'Turns other sessions may start',
    "How many turns other sessions' messages may start in an idle session since you last spoke; past it they wait for your next message. 0 is unlimited: two sessions can keep replying to each other with nobody watching."
  )
}

const SESSION_DISPATCH_WAKE_CAP: SettingItem = {
  key: 'sessionToolsDispatchWakeCap',
  label: 'Turns X-Agent results may start',
  keywords: 'session tools dispatch x-agent result wake cap limit held inbox unlimited',
  render: turnCapRow(
    'sessionToolsDispatchWakeCap',
    'SettingsSessionDispatchWakeCap',
    'Turns X-Agent results may start',
    'How many turns X-Agent results may start in an idle session since you last spoke; past it they wait for your next message. 0 is unlimited.'
  )
}

/**
 * Claude Code's `disableAutoMode`, edited in ~/.claude/settings.json (ADR-050). Self-contained:
 * the control owns its IPC and reads the replicated store value (ADR-009).
 */
const CLAUDE_DISABLE_AUTO_MODE: SettingItem = {
  key: 'claudeDisableAutoMode',
  label: 'Disable auto mode',
  keywords: 'auto mode disable disableAutoMode judge classifier claude permission',
  render: () => <ClaudeDisableAutoModeSetting />
}

/**
 * "Start new sessions in a worktree": the one global default. A project can differ through its
 * sidebar menu (`worktreeByProject`); read when a new session is created.
 */
const START_IN_WORKTREE: SettingItem = {
  key: 'startInWorktree',
  label: 'Start new sessions in a worktree',
  keywords:
    'worktree worktrees start new sessions own branch git isolate always default remote project',
  render: (s, u) => (
    <SettingsToggle
      testid="SettingsStartInWorktree"
      label="Start new sessions in a worktree"
      description="In a git repository, each new session gets its own worktree under .claude/worktrees/, branched from the remote's default branch when you send the first message. Right-click a project to set it differently there."
      appliesOn="next-session"
      modified={s.startInWorktree !== undefined}
      onReset={() => u({ startInWorktree: undefined })}
      checked={s.startInWorktree === true}
      onChange={(v) => u({ startInWorktree: v ? true : undefined })}
    />
  )
}

/**
 * Media generation (ClaudeUI's hosted generate_image / generate_video): one app setting,
 * `mediaGeneration`, edited by four page-local bodies (`MediaGenerationSettings.tsx`).
 */
const MEDIA_ENGINES: SettingItem = {
  key: 'mediaEngines',
  label: 'Offer the tools to',
  keywords: 'media image video generate generation tools engines claude pi opencode enable',
  render: (s, u) => <MediaEnginesSettings settings={s} update={u} />
}
const MEDIA_MODELS: SettingItem = {
  key: 'mediaModels',
  label: 'Image and video models',
  keywords:
    'media image video model quality low medium high chatgpt plan openai openrouter automatic off generate picture clip',
  render: (s, u) => <MediaModelsSettings settings={s} update={u} />
}
const MEDIA_JOBS: SettingItem = {
  key: 'mediaJobs',
  label: 'Background jobs',
  keywords: 'media image video jobs concurrency queue timeout give up plan usage limit',
  render: (s, u) => <MediaJobsSettings settings={s} update={u} />
}
const MEDIA_OUTPUT: SettingItem = {
  key: 'mediaOutput',
  label: 'Save generated files to',
  keywords: 'media image video output save folder directory generated workspace path',
  render: (s, u) => <MediaOutputSettings settings={s} update={u} />
}

const HIDE_TASK_NOTIFICATIONS: SettingItem = {
  key: 'hideTaskNotifications',
  label: 'Hide task notifications',
  keywords:
    'hide task notifications notes agent finished background command completed x-agent report chat rows',
  render: (s, u) => (
    <SettingsToggle
      testid="SettingsHideTaskNotifications"
      label="Hide task notifications"
      description="Leave out the notes a finished agent, background command or X-Agent adds to the chat. The model still receives them; a note with a security warning always shows."
      modified={s.hideTaskNotifications !== DEFAULT_SETTINGS.hideTaskNotifications}
      onReset={() => u({ hideTaskNotifications: DEFAULT_SETTINGS.hideTaskNotifications })}
      checked={s.hideTaskNotifications}
      onChange={(v) => u({ hideTaskNotifications: v })}
    />
  )
}

const HIDE_SESSION_MESSAGES: SettingItem = {
  key: 'hideSessionMessages',
  label: 'Hide session messages',
  keywords: 'hide session messages notes another session sent peer delivery chat rows',
  render: (s, u) => (
    <SettingsToggle
      testid="SettingsHideSessionMessages"
      label="Hide session messages"
      description="Leave out messages another session sent into this one. The model still receives them; a message Claude Code held always shows."
      modified={s.hideSessionMessages !== DEFAULT_SETTINGS.hideSessionMessages}
      onReset={() => u({ hideSessionMessages: DEFAULT_SETTINGS.hideSessionMessages })}
      checked={s.hideSessionMessages}
      onChange={(v) => u({ hideSessionMessages: v })}
    />
  )
}

/**
 * Settings › Antigravity (S7 Part C). Page-local: none of it is a ClaudeUI setting. agy keeps its
 * own sign-in and catalog; the page reads them through `antigravity:status` and the model read,
 * and the harness through `harness:state`.
 */
const ANTIGRAVITY_HARNESS: SettingItem = {
  key: 'antigravityHarness',
  label: 'Antigravity CLI',
  keywords: 'antigravity agy version installed install source managed system path harness',
  render: (_s, _u, _e, _ue, _v, _uv, ctx) => <AntigravityHarness ctx={ctx} />
}
const ANTIGRAVITY_SIGN_IN: SettingItem = {
  key: 'antigravitySignIn',
  label: 'Sign-in',
  keywords: 'antigravity agy sign in signed out login account google plan tier check again',
  render: (_s, _u, _e, _ue, _v, _uv, ctx) => <AntigravitySignIn ctx={ctx} />
}
const ANTIGRAVITY_MODELS: SettingItem = {
  key: 'antigravityModels',
  label: 'Models',
  keywords: 'antigravity agy models gemini catalog refresh list',
  render: () => <AntigravityModels />
}
const ANTIGRAVITY_CONVERSATIONS: SettingItem = {
  key: 'antigravityConversations',
  label: 'Conversation list',
  keywords: 'antigravity agy conversations sessions sidebar list problem',
  render: () => <AntigravityConversations />
}
const ANTIGRAVITY_HOOK: SettingItem = {
  key: 'antigravityHook',
  label: 'Approval hook',
  keywords: 'antigravity agy hook hooks.json approval permission gate inert entry gemini',
  render: () => <AntigravityHook />
}

const ANTIGRAVITY_DISPATCH: SettingItem = {
  key: 'antigravityDispatch',
  label: 'Cross-engine dispatch',
  keywords:
    'antigravity agy dispatch cross engine agent delegate model allowlist default target incoming',
  render: () => (
    <DispatchIntoSection
      engineId="antigravity"
      testid="AntigravityDispatchSection"
      noModelsMessage="No Antigravity models detected."
    />
  )
}
const ANTIGRAVITY_DISPATCH_LIMITS: SettingItem = {
  key: 'antigravityDispatchLimits',
  label: 'Dispatch limits',
  keywords: 'antigravity agy dispatch cost cap budget usd timeout limit',
  render: () => <DispatchLimitsSection engineId="antigravity" testid="AntigravityDispatchSection" />
}

export const PAGE_LOCAL_ITEMS: readonly SettingItem[] = [
  SANDBOX_CROSS_LINK,
  OTHER_ENGINE_PERMISSIONS,
  VERSIONS,
  USAGE_HUB,
  HARNESSES_INSTALLED,
  HARNESS_UPDATES,
  APP_UPDATES,
  CLAUDE_AGENT_COLOURS,
  OPENCODE_AGENT_COLOURS,
  PI_AGENT_COLOURS,
  DISPATCH_TILE_COLOUR,
  CONTEXT_PRESSURE,
  SESSION_TOOLS,
  SESSION_TAINT_GATE,
  SESSION_AGENT_START_GATE,
  SESSION_AGENT_TURN_BUDGET,
  SESSION_DISPATCH_WAKE_CAP,
  START_IN_WORKTREE,
  CLAUDE_DISABLE_AUTO_MODE,
  MEDIA_ENGINES,
  MEDIA_MODELS,
  MEDIA_JOBS,
  MEDIA_OUTPUT,
  HIDE_TASK_NOTIFICATIONS,
  HIDE_SESSION_MESSAGES,
  ANTIGRAVITY_HARNESS,
  ANTIGRAVITY_SIGN_IN,
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_CONVERSATIONS,
  ANTIGRAVITY_HOOK,
  ANTIGRAVITY_DISPATCH,
  ANTIGRAVITY_DISPATCH_LIMITS
]

// ── Icons (14px, stroke 1.8 — the rail size on the boards) ───────────

function icon(children: React.ReactNode): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  )
}

const ICON_APPEARANCE = icon(
  <>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5" />
  </>
)
const ICON_CHAT = icon(<path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />)
const ICON_SESSIONS = icon(
  <>
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    <path d="M9 12l2 2 4-4" />
  </>
)
const ICON_ADVANCED = icon(
  <>
    <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3" />
    <path d="M1 14h6M9 8h6M17 16h6" />
  </>
)
const ICON_UPDATES = icon(
  <>
    <path d="M12 4v11m0 0-4-4m4 4 4-4" />
    <path d="M5 20h14" />
  </>
)
const ICON_ABOUT = icon(
  <>
    <circle cx="12" cy="12" r="10" />
    <path d="M12 16v-4M12 8h.01" />
  </>
)
const ICON_MODELS = icon(
  <>
    <polygon points="12 2 2 7 12 12 22 7 12 2" />
    <polyline points="2 17 12 22 22 17" />
    <polyline points="2 12 12 17 22 12" />
  </>
)
const ICON_DISPATCH = icon(
  <>
    <polyline points="17 1 21 5 17 9" />
    <path d="M3 11V9a4 4 0 014-4h14" />
    <polyline points="7 23 3 19 7 15" />
    <path d="M21 13v2a4 4 0 01-4 4H3" />
  </>
)
const ICON_MOCKUPS = icon(
  <>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <line x1="3" y1="9" x2="21" y2="9" />
    <line x1="9" y1="21" x2="9" y2="9" />
  </>
)
const ICON_MEDIA = icon(
  <>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <path d="M21 15l-5-5L5 21" />
  </>
)
const ICON_REMOTE = icon(
  <>
    <path d="M5 12.55a11 11 0 0114.08 0" />
    <path d="M1.42 9a16 16 0 0121.16 0" />
    <path d="M8.53 16.11a6 6 0 016.95 0" />
    <circle cx="12" cy="20" r="1" />
  </>
)
const ICON_INSTALLED = icon(
  <>
    <path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z" />
    <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
    <line x1="12" y1="22.08" x2="12" y2="12" />
  </>
)
const ICON_CLAUDE = icon(<path d="M12 3l2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z" />)
const ICON_OPENCODE = icon(
  <>
    <polyline points="16 18 22 12 16 6" />
    <polyline points="8 6 2 12 8 18" />
  </>
)
const ICON_PI = icon(
  <>
    <line x1="4" y1="7" x2="20" y2="7" />
    <line x1="8" y1="7" x2="8" y2="19" />
    <line x1="16" y1="7" x2="16" y2="19" />
  </>
)
const ICON_ANTIGRAVITY = icon(
  <>
    <path d="M12 19V5" />
    <path d="M6 11l6-6 6 6" />
    <path d="M5 21h14" />
  </>
)

/** `engines/<engine>.json` — the storage tag of a per-engine group. */
const engineFile = (engine: EngineId): string => `engines/${engine}.json`

/**
 * Who can dispatch INTO each engine — the other TWO, named in the Limits note.
 * Every engine both hosts `dispatch_agent` and is an accepted target
 * (`crossEngineDispatchAvailable` / the target switch in
 * `cross-engine-dispatcher.ts`), so each row is the full complement minus
 * itself: the dispatcher refuses same-engine work outright.
 */
/**
 * The note under every Agent colours card. No applies-later badge and no storage
 * tag: the colours are ClaudeUI's own settings, and a tile re-reads them on the
 * spot.
 */
const AGENT_COLOURS_NOTE =
  'One palette for every harness. Auto follows the agent file\u2019s own colour where it has one, else a colour picked from the name.'

/** Each target accepts calls from every other engine, never itself. */
const DISPATCH_CALLERS: Record<EngineId, string> = {
  claude: 'an opencode, pi or Antigravity',
  opencode: 'a Claude, pi or Antigravity',
  pi: 'a Claude, opencode or Antigravity',
  antigravity: 'a Claude, opencode or pi'
}

/**
 * When each engine picks up a change to its default model. Every engine gets a
 * sentence, not just opencode: the badge only renders alongside a note, so a
 * silent `appliesOn` would be computed and then dropped.
 */
const DEFAULT_MODEL_NOTES: Record<EngineId, string> = {
  claude: 'Applies to new Claude sessions.',
  opencode: 'Changes here apply when the opencode server restarts for a working directory.',
  pi: 'Applies to new pi sessions.',
  antigravity: 'Applies to new Antigravity sessions.'
}

// ── The 12 pages ─────────────────────────────────────────────────────

export const PAGES: SettingsPage[] = [
  {
    id: 'appearance',
    label: 'Appearance',
    rail: 'app',
    icon: ICON_APPEARANCE,
    description: 'How ClaudeUI looks.',
    groups: [
      { id: 'theme', label: 'Theme & type', items: itemsOf('appearance') },
      { id: 'layout', label: 'Chat layout', items: itemsOf('chat') },
      { id: 'agents', label: 'Agents', items: itemsOf('agents') },
      { id: 'diff', label: 'Diff viewer', items: itemsOf('diff') },
      { id: 'status-line', label: 'Status line', items: itemsOf('status-line') },
      { id: 'git-panel', label: 'Git panel', items: itemsOf('git', ['gitPanelLayout']) }
    ]
  },
  {
    id: 'chat',
    label: 'Chat',
    rail: 'app',
    icon: ICON_CHAT,
    description: 'How the conversation renders and what you can do from it.',
    groups: [
      {
        id: 'tool-output',
        label: 'Tool output',
        items: itemsOf('tool-output', [
          'expandToolCalls',
          'expandReadResults',
          'hideToolInput',
          'toolOutputMaxChars'
        ])
      },
      { id: 'thinking', label: 'Thinking', items: itemsOf('tool-output', ['expandThinking']) },
      {
        id: 'notes',
        label: 'Task and session notes',
        items: [HIDE_TASK_NOTIFICATIONS, HIDE_SESSION_MESSAGES]
      },
      { id: 'voice', label: 'Voice input', items: itemsOf('voice') },
      { id: 'git-actions', label: 'Git actions', items: itemsOf('git', ['gitCommitMode']) }
    ]
  },
  {
    id: 'sessions',
    label: 'Sessions & autonomy',
    rail: 'app',
    icon: ICON_SESSIONS,
    description:
      'How new sessions start, what the agent may do on its own, and how long chats are kept.',
    groups: [
      { id: 'worktrees', label: 'Worktrees', items: [START_IN_WORKTREE] },
      {
        id: 'autonomy',
        label: 'Autonomy default',
        badge: 'All harnesses',
        items: itemsOf('autonomy')
      },
      {
        id: 'permissions',
        label: 'Permissions',
        storage: '~/.claude/settings.json',
        items: [...itemsOf('permissions'), SANDBOX_CROSS_LINK, OTHER_ENGINE_PERMISSIONS]
      },
      {
        id: 'judge',
        label: 'Auto-mode judge',
        storage: engineFile,
        appliesOn: 'next-session',
        note: 'The judge sees tool calls, not their output. Reopen a session to apply changes. Turning off “Run without judge” restores review on the next gated call.',
        byEngine: {
          opencode: itemsOf('opencode-automode'),
          pi: itemsOf('pi-automode')
        }
      },
      {
        // Its own group, after the judge it feeds: one shared file, derived into
        // whichever engine's judge runs (ADR-065 § Shared trust lists). Claude
        // runs cli.js's own classifier and cannot consume these, which is what
        // the badge says.
        id: 'trust',
        label: 'Trust & protection',
        badge: 'opencode · pi',
        // Only their judges read it (Claude reviews with its own),
        // so it goes while neither runs (ADR-082 §8).
        harnesses: ['opencode', 'pi'],
        storage: 'automode.json',
        items: itemsOf('trust-lists')
      },
      {
        id: 'session-tools',
        label: 'Session tools',
        note: 'The switch is read when a session starts; the rules and limits below at every check.',
        items: [
          SESSION_TOOLS,
          SESSION_TAINT_GATE,
          SESSION_AGENT_START_GATE,
          SESSION_AGENT_TURN_BUDGET,
          SESSION_DISPATCH_WAKE_CAP
        ]
      },
      {
        // The user's threshold for continuing a long session in a new one (session tools,
        // slice 4). Read at every turn end, so a change binds the next one.
        id: 'context-pressure',
        label: 'Context pressure',
        note: 'Acted on at the end of a turn, so a change applies to the next one.',
        items: [CONTEXT_PRESSURE]
      },
      { id: 'retention', label: 'Idle & retention', items: itemsOf('session') }
    ]
  },
  {
    id: 'advanced',
    label: 'Advanced',
    rail: 'app',
    icon: ICON_ADVANCED,
    description: 'Diagnostics and polling.',
    groups: [
      { id: 'logging', label: 'Logging', items: itemsOf('logging') },
      { id: 'usage', label: 'Usage polling', items: itemsOf('usage') }
    ]
  },
  {
    // ClaudeUI's own updates (auto-update design §8). Harness updates stay on
    // Harnesses › Installed.
    id: 'updates',
    label: 'Updates',
    rail: 'app',
    icon: ICON_UPDATES,
    description: 'Which ClaudeUI releases to get, and how they arrive.',
    groups: [{ id: 'claudeui', label: 'ClaudeUI', items: [APP_UPDATES] }]
  },
  {
    // Its own page rather than Advanced's last group, on the owner's request
    // (2026-09-08): versions are what a user opens Settings to READ, and
    // nesting them under Diagnostics made them the least findable thing in the
    // dialog. The GROUP id stays `about`, so the `{ page:'about',
    // group:'about' }` deep link and the `AboutVersionsRows` testids are
    // unchanged.
    id: 'about',
    label: 'About',
    rail: 'app',
    icon: ICON_ABOUT,
    description: 'Versions of ClaudeUI and the harnesses it runs.',
    groups: [{ id: 'about', label: 'Versions', items: [VERSIONS] }]
  },
  {
    id: 'models',
    label: 'Models & providers',
    rail: 'features',
    icon: ICON_MODELS,
    description:
      'Which providers ClaudeUI can reach, and which model each harness starts a session with.',
    groups: [
      {
        // ADR-074 §7: sign-in subscriptions first, each a card with its
        // accounts, the engines it reaches and its options. No header action:
        // the only subscription ClaudeUI can add is ChatGPT, whose card is
        // always here and signs in from its own body, and the Add sheet cannot
        // be filtered to subscriptions — a "+ Add subscription" would open a
        // sheet about API providers.
        id: 'subscriptions',
        label: 'Subscriptions',
        items: itemsOf('subscriptions')
      },
      {
        // ONE list over the three stores (ADR-065 § "Providers: one list"),
        // minus the subscriptions above (ADR-074 §7): every API provider
        // ClaudeUI can reach, whichever store backs it. The header action opens
        // the Add sheet that replaced the three old add flows.
        id: 'providers',
        label: 'API providers',
        note: 'Keys and self-hosted endpoints. Sign-in subscriptions are listed above.',
        // An API provider reaches opencode or pi, nothing else: with neither
        // running, nothing can use one, so the whole group — header, note, rows
        // and its "+ Add provider" — is hidden and out of search (ADR-082 §8).
        harnesses: ['opencode', 'pi'],
        action: {
          label: '+ Add provider',
          testid: 'ProviderList.add',
          // Listened for by `ProviderList`, which owns the Add sheet's state.
          event: 'settings:add-provider'
        },
        items: itemsOf('shared-providers', ['sharedProviders'])
      },
      {
        id: 'defaults',
        label: 'Default models',
        // Three engines, three answers: Claude's effort defaults are ClaudeUI's
        // own settings.json (no tag) and apply to the next SESSION — its default
        // model is `engines/claude.json`, named on that row's key line rather
        // than the card, which would mislabel the effort table; opencode's
        // are its own jsonc, read when the per-cwd SERVER restarts; pi's
        // default model and model list are ClaudeUI's `engines/pi.json` (the
        // rows' key lines say so), read at session start — not pi's own
        // settings.json.
        storage: (engine) =>
          engine === 'opencode'
            ? 'opencode.jsonc'
            : engine === 'pi'
              ? engineFile(engine)
              : undefined,
        appliesOn: (engine) => (engine === 'opencode' ? 'next-server-start' : 'next-session'),
        note: (engine) => DEFAULT_MODEL_NOTES[engine],
        // The engine-neutral "New sessions start on" row (slice 9) heads every
        // segment: one item, reused, so the four cannot drift apart.
        byEngine: {
          claude: [...itemsOf('new-session-model'), ...itemsOf('effortDefaults')],
          opencode: [...itemsOf('new-session-model'), ...itemsOf('opencode-models')],
          pi: [...itemsOf('new-session-model'), ...itemsOf('pi-config-models')]
        }
      }
    ]
  },
  {
    id: 'dispatch',
    label: 'Cross-engine dispatch',
    rail: 'features',
    icon: ICON_DISPATCH,
    description:
      'A session on one harness can hand a task to an agent on another. Configure what each harness accepts when it is the target.',
    groups: [
      {
        // App-level and first: the slot count bounds every direction at once,
        // so it is read before any per-target rule. No storage tag (ClaudeUI's
        // own settings.json) and no engine segment — a cap that counts
        // dispatches into ALL engines cannot belong to one of them. No
        // applies-later badge either: the dispatcher re-reads the setting on
        // every dispatch call, so a change binds the very next one.
        id: 'concurrency',
        label: 'Concurrency',
        items: itemsOf('dispatch-concurrency')
      },
      {
        // App-level too: the X tile on a dispatched agent is one colour, whatever
        // harness it left from or went to (ADR-094). Its own card, like the cap.
        id: 'tile',
        label: 'Dispatch tile',
        note: 'The tile marks an agent handed to another harness. Hover it for where it went.',
        items: [DISPATCH_TILE_COLOUR]
      },
      {
        id: 'into',
        label: 'Dispatch into',
        storage: engineFile,
        dispatchTargets: true,
        byEngine: {
          claude: itemsOf('claude-dispatch', ['claudeDispatch']),
          opencode: itemsOf('opencode-dispatch', ['opencodeDispatch']),
          pi: itemsOf('pi-dispatch', ['piDispatch']),
          antigravity: [ANTIGRAVITY_DISPATCH]
        }
      },
      {
        // The budget the SAME target enforces. Its own card (a divider is a
        // group boundary) but not its own segment: `engineFrom` makes it follow
        // the one above, so the two cards can never describe different engines.
        //
        // No storage tag and no applies-later badge. The tag would repeat the
        // one on the card directly above (`board2-Dispatch.png` shows it on the
        // into card alone), and a badge would be a lie: the dispatcher re-reads
        // `loadEngineConfig(engine).dispatch` on EVERY dispatch call
        // (cross-engine-dispatcher.ts, the three cost-cap gates), so a changed
        // cap or timeout binds the very next one.
        id: 'limits',
        label: 'Limits',
        engineFrom: 'into',
        dispatchTargets: true,
        note: (engine) =>
          `Governs dispatch_agent calls into ${engineMeta(engine).label} from ${DISPATCH_CALLERS[engine]} session. Each target has its own budget.`,
        byEngine: {
          claude: itemsOf('claude-dispatch', ['claudeDispatchLimits']),
          opencode: itemsOf('opencode-dispatch', ['opencodeDispatchLimits']),
          pi: itemsOf('pi-dispatch', ['piDispatchLimits']),
          antigravity: [ANTIGRAVITY_DISPATCH_LIMITS]
        }
      }
    ]
  },
  {
    id: 'mockups',
    label: 'Mockups',
    rail: 'features',
    icon: ICON_MOCKUPS,
    description: 'Sandboxed HTML mockups the agent renders in the app.',
    groups: [{ id: 'network', label: 'Network', items: itemsOf('mockup') }]
  },
  {
    id: 'media',
    label: 'Media generation',
    rail: 'features',
    icon: ICON_MEDIA,
    description:
      "ClaudeUI's generate_image and generate_video tools, for every engine. Each call runs in the background: the agent can start several, keeps working, and is told when each one finishes.",
    groups: [
      { id: 'engines', label: 'Offer the tools to', items: [MEDIA_ENGINES] },
      {
        id: 'models',
        label: 'Models',
        note: "Used when the agent doesn't name one. Only what your connected sign-ins and API keys cover.",
        items: [MEDIA_MODELS]
      },
      { id: 'jobs', label: 'Background jobs', items: [MEDIA_JOBS] },
      {
        id: 'output',
        label: 'Output',
        note: 'Each job asks before it starts, like any tool. Plan mode hides both tools. OpenRouter workspace guardrails can still refuse a listed model.',
        items: [MEDIA_OUTPUT]
      }
    ]
  },
  {
    id: 'remote',
    label: 'Remote access',
    rail: 'features',
    icon: ICON_REMOTE,
    description: "Reach this machine's sessions from a phone or browser.",
    groups: [
      { id: 'follow', label: 'Follow', items: itemsOf('remote', ['remoteFollowActions']) },
      {
        id: 'server',
        label: 'Server',
        storage: 'remote_config',
        appliesOn: 'next-server-start',
        note: 'Applies the next time the server starts.',
        items: itemsOf('remote', ['remoteServerConfig'])
      },
      {
        id: 'access',
        label: 'Remote access',
        storage: 'remote_config',
        note: 'Takes effect on live connections immediately.',
        items: itemsOf('remote', ['remoteAccess'])
      },
      {
        id: 'security',
        label: 'Sign-in & passkeys',
        storage: 'remote_config',
        items: itemsOf('remote', ['remoteSecurity'])
      },
      // BELOW security on purpose: the locked-state copy inside AccessLinks
      // reads "Unlock in Session security above".
      { id: 'links', label: 'Access links', items: itemsOf('remote', ['remoteLinks']) },
      // LAST, and on this page rather than beside the usage dials on Advanced:
      // every other group here configures how this machine talks to the network
      // and holds its credential in the same database, which is the
      // neighbourhood a reader looking for "where does my usage go" searches
      // (ADR-072 §7). No applies-later badge — `usage-hub:configure` re-arms
      // the client on the spot, so every row here binds immediately.
      {
        id: 'usage-hub',
        label: 'Usage hub',
        storage: 'usage_hub_config',
        note: 'Applies as soon as it is saved.',
        items: [USAGE_HUB]
      }
    ]
  },
  {
    // The Harnesses group's first page (ADR-082 §1): which program runs for
    // each engine, and from where. The per-harness pages follow it.
    id: 'harnesses',
    label: 'Installed',
    rail: 'engines',
    icon: ICON_INSTALLED,
    description:
      "Run each harness from ClaudeUI's managed copy, or from what's installed on this computer.",
    accessory: HarnessesPageActions,
    groups: [
      {
        id: 'harnesses',
        // Not "Harnesses": the rail group already says that, and a second one
        // would sit right under it as this page's group entry.
        label: 'Sources',
        appliesOn: 'next-session',
        storage: 'harnesses.json',
        note: 'New and respawned sessions use the selection. Running sessions keep theirs.',
        items: [HARNESSES_INSTALLED]
      },
      {
        // Mockup `04c3853c` tab A: its own card under the harness rows.
        id: 'updates',
        label: 'Updates',
        storage: 'harnesses.json',
        items: [HARNESS_UPDATES]
      }
    ]
  },
  {
    id: 'claude',
    label: 'Claude Code',
    rail: 'engines',
    icon: ICON_CLAUDE,
    engine: 'claude',
    description:
      'Where Claude Code sends requests, and its launch parameters. Permission rules are on Sessions & autonomy.',
    groups: [
      {
        // FIRST, as on the opencode and pi pages: how the harness itself
        // behaves in a session. Two cli.js behaviours ClaudeUI owns a switch
        // for (idle compaction, the built-in email-address privacy check),
        // written to ClaudeUI's own engines/claude.json and delivered per
        // spawn as `--settings` — never to ~/.claude/settings.json.
        id: 'session',
        label: 'Session behaviour',
        appliesOn: 'next-session',
        note: 'Applies to newly started Claude sessions.',
        storage: 'engines/claude.json',
        items: itemsOf('claude-session')
      },
      // Claude Code's own setting, in its own settings.json (ADR-009, ADR-050).
      // No `appliesOn`: new runs and the picker follow it at once, unlike the
      // cards that say "next session". A running session's mode is not touched.
      {
        id: 'auto-mode',
        label: 'Auto mode',
        storage: '~/.claude/settings.json',
        note: 'Applies at once to new Claude runs and the mode picker; a session already in Auto keeps it until its next run. Never reaches opencode or pi.',
        items: [CLAUDE_DISABLE_AUTO_MODE]
      },
      // The Endpoint card is here rather than on Models & providers
      // (ADR-074 §9): `vendors/anthropic.json` only ever reaches cli.js spawns,
      // so the page of the engine it configures is its one home. No `requires`
      // — every Claude build honours ANTHROPIC_BASE_URL and the model env vars.
      {
        id: 'endpoint',
        label: 'Endpoint',
        storage: 'vendors/anthropic.json',
        appliesOn: 'next-session',
        note: 'Applies to new Claude sessions. Never reaches opencode or pi.',
        items: itemsOf('claude-endpoint', ['claudeEndpoint'])
      },
      {
        id: 'model-mapping',
        label: 'Model mapping',
        storage: 'vendors/anthropic.json',
        appliesOn: 'next-session',
        note: 'Applies to new Claude sessions.',
        items: itemsOf('claude-endpoint', ['claudeModelMapping'])
      },
      {
        id: 'sandbox',
        label: 'Sandbox',
        requires: 'sandbox',
        appliesOn: 'next-session',
        note: 'Shared with the claude CLI; applies to Claude sessions started after the change.',
        storage: '~/.claude/settings.json',
        items: itemsOf('sandbox')
      },
      {
        id: 'proxy',
        label: 'Proxy',
        requires: 'proxy',
        appliesOn: 'next-session',
        note: 'Applies to new Claude sessions.',
        storage: 'engines/claude.json',
        items: itemsOf('proxy')
      },
      {
        id: 'agent-colours',
        label: 'Agent colours',
        note: AGENT_COLOURS_NOTE,
        items: [CLAUDE_AGENT_COLOURS]
      }
    ]
  },
  {
    id: 'opencode',
    label: 'opencode',
    rail: 'engines',
    icon: ICON_OPENCODE,
    engine: 'opencode',
    description:
      "opencode's own configuration. Only the field you change is written; comments and other keys are kept.",
    groups: [
      {
        id: 'session',
        label: 'Session behaviour',
        appliesOn: 'next-server-start',
        note: 'Applies when the opencode server next starts for a working directory.',
        storage: 'opencode.jsonc',
        items: itemsOf('opencode-session')
      },
      {
        id: 'tool-output',
        label: 'Tool output limits',
        appliesOn: 'next-server-start',
        note: 'Applies when the opencode server next starts for a working directory.',
        storage: 'opencode.jsonc',
        items: itemsOf('opencode-tool-output')
      },
      {
        id: 'attachments',
        label: 'Image attachments',
        appliesOn: 'next-server-start',
        note: 'Applies when the opencode server next starts for a working directory.',
        storage: 'opencode.jsonc',
        items: itemsOf('opencode-attachments')
      },
      {
        id: 'workspace',
        label: 'Workspace',
        appliesOn: 'next-server-start',
        note: 'Applies when the opencode server next starts for a working directory.',
        storage: 'opencode.jsonc',
        items: itemsOf('opencode-workspace')
      },
      {
        id: 'tools',
        label: 'Tools & integrations',
        appliesOn: 'next-server-start',
        note: 'Applies when the opencode server next starts for a working directory.',
        storage: 'opencode.jsonc',
        items: itemsOf('opencode-tools')
      },
      {
        id: 'diagnostics',
        label: 'Diagnostics',
        appliesOn: 'next-server-start',
        note: 'Applies when the opencode server next starts for a working directory.',
        storage: 'opencode.jsonc',
        items: itemsOf('opencode-diagnostics')
      },
      {
        id: 'managed',
        label: 'Managed',
        storage: 'opencode.jsonc',
        items: itemsOf('opencode-managed')
      },
      {
        id: 'agents',
        label: 'Agents',
        storage: 'agents/*.md',
        items: itemsOf('opencode-agents')
      },
      {
        id: 'agent-colours',
        label: 'Agent colours',
        note: AGENT_COLOURS_NOTE,
        items: [OPENCODE_AGENT_COLOURS]
      },
      {
        id: 'raw',
        label: 'Raw config',
        appliesOn: 'next-server-start',
        note: 'Applies when the opencode server next starts for a working directory.',
        storage: 'opencode.jsonc',
        items: itemsOf('opencode-config')
      }
    ]
  },
  {
    id: 'pi',
    label: 'pi',
    rail: 'engines',
    icon: ICON_PI,
    engine: 'pi',
    description:
      "pi's own configuration. Only the field you change is written; other keys are kept.",
    groups: [
      {
        id: 'session',
        label: 'Session behaviour',
        appliesOn: 'next-session',
        note: 'Applies to newly started pi sessions.',
        storage: 'settings.json',
        items: itemsOf('pi-config-session')
      },
      {
        id: 'retry',
        label: 'Automatic retry',
        appliesOn: 'next-session',
        note: 'Applies to newly started pi sessions.',
        storage: 'settings.json',
        items: itemsOf('pi-config-retry')
      },
      {
        id: 'tools',
        label: 'Tools & shell',
        appliesOn: 'next-session',
        note: 'Applies to newly started pi sessions.',
        storage: 'settings.json',
        items: itemsOf('pi-config-tools')
      },
      {
        id: 'attachments',
        label: 'Image attachments',
        appliesOn: 'next-session',
        note: 'Applies to newly started pi sessions.',
        storage: 'settings.json',
        items: itemsOf('pi-config-images')
      },
      {
        id: 'workspace',
        label: 'Workspace & trust',
        appliesOn: 'next-session',
        note: 'Applies to newly started pi sessions.',
        storage: 'settings.json',
        items: itemsOf('pi-config-workspace')
      },
      {
        id: 'resources',
        label: 'Resources',
        appliesOn: 'next-session',
        note: 'Applies to newly started pi sessions.',
        storage: 'settings.json',
        items: itemsOf('pi-config-resources')
      },
      {
        id: 'network',
        label: 'Network & telemetry',
        appliesOn: 'next-session',
        note: 'Applies to newly started pi sessions.',
        storage: 'settings.json',
        items: itemsOf('pi-config-network')
      },
      {
        id: 'agent-colours',
        label: 'Agent colours',
        note: AGENT_COLOURS_NOTE,
        items: [PI_AGENT_COLOURS]
      },
      {
        id: 'raw',
        label: 'Raw config',
        appliesOn: 'next-session',
        note: 'Applies to newly started pi sessions.',
        storage: 'settings.json',
        items: itemsOf('pi-config-raw')
      }
    ]
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    rail: 'engines',
    icon: ICON_ANTIGRAVITY,
    engine: 'antigravity',
    description:
      "Antigravity's sign-in, models and conversations, as agy reports them. Antigravity keeps its own configuration.",
    groups: [
      { id: 'install', label: 'Installation', items: [ANTIGRAVITY_HARNESS] },
      // agy keeps its sign-in in the system keyring; ClaudeUI only asks agy (S6 Part D).
      { id: 'account', label: 'Sign-in', items: [ANTIGRAVITY_SIGN_IN] },
      { id: 'models', label: 'Models', items: [ANTIGRAVITY_MODELS] },
      { id: 'conversations', label: 'Conversations', items: [ANTIGRAVITY_CONVERSATIONS] },
      {
        // The entry is never removed (owner ruling 2026-12-04): outside ClaudeUI's environment it
        // answers allow, which agy treats as no hook. ADR-126.
        id: 'hook',
        label: 'Approval hook',
        storage: 'config/hooks.json',
        items: [ANTIGRAVITY_HOOK]
      }
    ]
  }
]

// ── Lookups ──────────────────────────────────────────────────────────

const PAGE_BY_ID = new Map<SettingsPageId, SettingsPage>(PAGES.map((p) => [p.id, p]))

export function pageOf(id: SettingsPageId): SettingsPage {
  const page = PAGE_BY_ID.get(id)
  if (!page) throw new Error(`settings-pages: no page "${id}"`)
  return page
}

// ── Harnesses that are not installed (ADR-082 §8) ────────────────────
//
// Owner ruling 2026-09-30: while a harness cannot run, its settings page cannot
// be opened, and its parts on shared pages are hidden — except a dispatch
// target, which is greyed in its segment. Every rule below takes the live
// answer as `runs` (`useEngineRuns`); the default says every harness runs, so
// a caller that does not pass one sees the full model.

const EVERY_ENGINE_RUNS: EngineRuns = () => true

/** The harnesses that can CALL Claude (`DISPATCH_TARGETS` in cross-engine-dispatcher.ts). */
const CLAUDE_DISPATCH_CALLERS: readonly EngineId[] = ['opencode', 'pi', 'antigravity']

/** Whether a page can be opened: a harness page only while its harness runs. */
export function pageOpens(page: SettingsPage, runs: EngineRuns = EVERY_ENGINE_RUNS): boolean {
  return !page.engine || runs(page.engine)
}

/** Where a route onto a page lands: the page itself, or Harnesses › Installed. */
export function openableTarget(
  target: SettingsTarget,
  runs: EngineRuns = EVERY_ENGINE_RUNS
): SettingsTarget {
  return pageOpens(pageOf(target.page), runs) ? target : { page: 'harnesses' }
}

/** One option of a group's engine segment. */
export interface SegmentOption {
  engine: EngineId
  /** False: greyed and not clickable (a dispatch target that cannot run). */
  selectable: boolean
  /** Why it is greyed. */
  title?: string
}

const NO_CLAUDE_CALLER =
  'No harness that can call Claude is installed · install one from Harnesses › Installed'

/**
 * The options a `byEngine` group's segment draws: every engine it offers whose
 * harness runs, and — for a dispatch target group — the others too, greyed.
 */
export function segmentOptions(
  group: SettingsGroup,
  runs: EngineRuns = EVERY_ENGINE_RUNS
): SegmentOption[] {
  const out: SegmentOption[] = []
  for (const engine of enginesOf(group)) {
    if (!group.dispatchTargets) {
      if (runs(engine)) out.push({ engine, selectable: true })
      continue
    }
    const selectable =
      engine === 'claude' ? CLAUDE_DISPATCH_CALLERS.some((caller) => runs(caller)) : runs(engine)
    out.push(
      selectable
        ? { engine, selectable }
        : {
            engine,
            selectable,
            title: engine === 'claude' ? NO_CLAUDE_CALLER : notInstalledTitle(engine)
          }
    )
  }
  return out
}

/**
 * The engine a `byEngine` group shows: the requested one when it can be
 * selected, else the first that can; `undefined` when none can (the group is
 * then not visible).
 */
export function engineFor(
  group: SettingsGroup,
  requested: EngineId | undefined,
  runs: EngineRuns = EVERY_ENGINE_RUNS
): EngineId | undefined {
  const selectable = segmentOptions(group, runs).filter((o) => o.selectable)
  return (selectable.find((o) => o.engine === requested) ?? selectable[0])?.engine
}

/**
 * Engines pages declare an engine, so a group can be gated on one of its
 * capabilities (the Claude sandbox/proxy launch params). Groups bound to
 * harnesses that do not run are left out (see `harnesses`, `segmentOptions`),
 * and so is a group with no row left. Pure — no hooks — so the model tests can
 * call it with a stub.
 */
export function visibleGroups(
  page: SettingsPage,
  caps?: EngineCapabilities | null,
  runs: EngineRuns = EVERY_ENGINE_RUNS
): SettingsGroup[] {
  const resolved =
    caps === undefined ? (page.engine ? engineMeta(page.engine).capabilities : null) : caps
  return page.groups.filter((g) => {
    if (g.requires && resolved && resolved[g.requires] !== true) return false
    if (g.harnesses && !g.harnesses.some((engine) => runs(engine))) return false
    if (g.byEngine) return engineFor(g, undefined, runs) !== undefined
    return itemsFor(g, undefined, runs).length > 0
  })
}

/**
 * The engines a byEngine group offers, in the order the Engines rail lists their
 * pages — claude → opencode → pi → antigravity.
 */
const ENGINE_ORDER: readonly EngineId[] = ['claude', 'opencode', 'pi', 'antigravity']

export function enginesOf(group: SettingsGroup): EngineId[] {
  if (!group.byEngine) return []
  return ENGINE_ORDER.filter((e) => group.byEngine?.[e] !== undefined)
}

/**
 * The items a group renders for the selected engine (or its plain list),
 * without a row about harnesses none of which runs (`SettingItem.harnesses`).
 */
export function itemsFor(
  group: SettingsGroup,
  engine: EngineId | undefined,
  runs: EngineRuns = EVERY_ENGINE_RUNS
): SettingItem[] {
  const shown = (items: SettingItem[]): SettingItem[] =>
    items.filter((item) => !item.harnesses || item.harnesses.some((h) => runs(h)))
  if (group.items) return shown(group.items)
  if (!group.byEngine) return []
  const chosen = engine && group.byEngine[engine] ? engine : enginesOf(group)[0]
  return shown((chosen && group.byEngine[chosen]) || [])
}

/**
 * Which engine a per-engine header field resolves against: the selected one if
 * this group actually offers it, else the group's first.
 */
function resolvedEngine(group: SettingsGroup, engine: EngineId | undefined): EngineId | undefined {
  return engine && group.byEngine?.[engine] ? engine : enginesOf(group)[0]
}

/** The storage tag to show, resolved against the group's selected engine. */
export function storageOf(group: SettingsGroup, engine: EngineId | undefined): string | undefined {
  if (typeof group.storage !== 'function') return group.storage
  const chosen = resolvedEngine(group, engine)
  return chosen ? group.storage(chosen) : undefined
}

/** The group note to show, resolved against the group's selected engine. */
export function noteOf(group: SettingsGroup, engine: EngineId | undefined): string | undefined {
  if (typeof group.note !== 'function') return group.note
  const chosen = resolvedEngine(group, engine)
  return chosen ? group.note(chosen) : undefined
}

/** The applies-later badge to show, resolved against the selected engine. */
export function appliesOnOf(
  group: SettingsGroup,
  engine: EngineId | undefined
): AppliesOn | undefined {
  if (typeof group.appliesOn !== 'function') return group.appliesOn
  const chosen = resolvedEngine(group, engine)
  return chosen ? group.appliesOn(chosen) : undefined
}

// ── Legacy section ↔ target mapping ──────────────────────────────────

/**
 * Where each pre-ADR-065 section now lives. Every id in `SECTIONS` is present
 * (guarded by the model test); a section whose items were split across two
 * groups is filed under the group that owns its FIRST item.
 *
 * Nothing renders from this any more — the mobile adapter that read it went
 * with phase 5. It stays as the COVERAGE map: the model test walks it to prove
 * no pre-arc section lost its home, which is the inventory guard phase 7 keeps
 * exact.
 *
 * One pre-arc section is absent on purpose: `pi-config-fallbacks` (the "pi
 * fallbacks" group) was DELETED on 2026-09-08, not re-homed — its keys
 * (`defaultProvider` / `defaultModel` / `defaultThinkingLevel`) only apply to a
 * pi session started without a `set_model`, which ClaudeUI never does, so they
 * governed standalone pi's TUI alone. They stay reachable from Engines › pi ›
 * Raw config. Its fourth row, `thinkingBudgets`, is not TUI-only and moved to
 * Engines › pi › Session behaviour rather than going with them. The guard is
 * exact both ways, so this is a removal, not an omission.
 */
export const SECTION_TARGET: Readonly<Record<string, { page: SettingsPageId; group: string }>> = {
  appearance: { page: 'appearance', group: 'theme' },
  agents: { page: 'appearance', group: 'agents' },
  chat: { page: 'appearance', group: 'layout' },
  diff: { page: 'appearance', group: 'diff' },
  'status-line': { page: 'appearance', group: 'status-line' },
  git: { page: 'appearance', group: 'git-panel' },

  'tool-output': { page: 'chat', group: 'tool-output' },
  voice: { page: 'chat', group: 'voice' },

  autonomy: { page: 'sessions', group: 'autonomy' },
  permissions: { page: 'sessions', group: 'permissions' },
  'opencode-automode': { page: 'sessions', group: 'judge' },
  'pi-automode': { page: 'sessions', group: 'judge' },
  'trust-lists': { page: 'sessions', group: 'trust' },
  session: { page: 'sessions', group: 'retention' },

  logging: { page: 'advanced', group: 'logging' },
  usage: { page: 'advanced', group: 'usage' },

  'shared-providers': { page: 'models', group: 'providers' },
  'new-session-model': { page: 'models', group: 'defaults' },
  effortDefaults: { page: 'models', group: 'defaults' },
  'opencode-models': { page: 'models', group: 'defaults' },
  'pi-config-models': { page: 'models', group: 'defaults' },
  subscriptions: { page: 'models', group: 'subscriptions' },

  'dispatch-concurrency': { page: 'dispatch', group: 'concurrency' },
  'claude-dispatch': { page: 'dispatch', group: 'into' },
  'opencode-dispatch': { page: 'dispatch', group: 'into' },
  'pi-dispatch': { page: 'dispatch', group: 'into' },

  mockup: { page: 'mockups', group: 'network' },

  remote: { page: 'remote', group: 'server' },

  'claude-session': { page: 'claude', group: 'session' },
  'claude-endpoint': { page: 'claude', group: 'endpoint' },
  sandbox: { page: 'claude', group: 'sandbox' },
  proxy: { page: 'claude', group: 'proxy' },

  'opencode-session': { page: 'opencode', group: 'session' },
  'opencode-tool-output': { page: 'opencode', group: 'tool-output' },
  'opencode-attachments': { page: 'opencode', group: 'attachments' },
  'opencode-workspace': { page: 'opencode', group: 'workspace' },
  'opencode-tools': { page: 'opencode', group: 'tools' },
  'opencode-diagnostics': { page: 'opencode', group: 'diagnostics' },
  'opencode-managed': { page: 'opencode', group: 'managed' },
  'opencode-agents': { page: 'opencode', group: 'agents' },
  'opencode-config': { page: 'opencode', group: 'raw' },

  'pi-config-session': { page: 'pi', group: 'session' },
  'pi-config-retry': { page: 'pi', group: 'retry' },
  'pi-config-resources': { page: 'pi', group: 'resources' },
  'pi-config-tools': { page: 'pi', group: 'tools' },
  'pi-config-images': { page: 'pi', group: 'attachments' },
  'pi-config-workspace': { page: 'pi', group: 'workspace' },
  'pi-config-network': { page: 'pi', group: 'network' },
  'pi-config-raw': { page: 'pi', group: 'raw' }
}

// ── Search ───────────────────────────────────────────────────────────

export interface SettingsSearchHit {
  page: SettingsPage
  group: SettingsGroup
  /** Set when the hit came from a `byEngine` list. */
  engine?: EngineId
  item: SettingItem
}

const lc = (s: string | undefined): string => (s ?? '').toLowerCase()

/**
 * Global across all pages — the scope-local search was one of the defects
 * ADR-065 lists. Matches the page label, the group label, the item label and the
 * item's keywords, so "sandbox" finds the Claude page (through its Sandbox
 * group) without the user having to know it lives there.
 *
 * Descriptions are deliberately NOT matched: a page's one-liner is prose, so
 * "How ClaudeUI looks." would make half a dozen common words select the whole
 * Appearance page.
 */
export function searchSettings(
  query: string,
  runs: EngineRuns = EVERY_ENGINE_RUNS
): SettingsSearchHit[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const hits: SettingsSearchHit[] = []
  for (const page of PAGES) {
    // A page that cannot be opened has no rows to find (ADR-082 §8).
    if (!pageOpens(page, runs)) continue
    const pageHit = lc(page.label).includes(q)
    for (const group of visibleGroups(page, undefined, runs)) {
      const groupHit = pageHit || lc(group.label).includes(q)
      const push = (item: SettingItem, engine?: EngineId): void => {
        if (groupHit || lc(item.label).includes(q) || lc(item.keywords).includes(q)) {
          hits.push({ page, group, engine, item })
        }
      }
      if (group.items) for (const item of itemsFor(group, undefined, runs)) push(item)
      else
        for (const option of segmentOptions(group, runs))
          if (option.selectable)
            for (const item of itemsFor(group, option.engine, runs)) push(item, option.engine)
    }
  }
  return hits
}

/** One block of results: the rows of a query that came from the same card. */
export interface SettingsSearchBucket {
  /** `<pageId>/<groupId>[/<engine>]` — unique, and an ADR-027 `data-id`. */
  id: string
  page: SettingsPage
  group: SettingsGroup
  engine?: EngineId
  items: SettingItem[]
}

/**
 * How many result buckets a view may MOUNT at once. Results are LIVE rows, so
 * every bucket shown mounts its real pane — and several of those (Remote,
 * Providers, Agents, the raw config editors) fetch on mount, while a
 * one-character query matches 47 groups. Beyond this a view says how many more
 * matched instead of mounting them.
 */
export const MAX_RESULT_BUCKETS = 8

/**
 * `searchSettings` grouped into cards, capped.
 *
 * Both presentations render results as page › group blocks and both must hold
 * back the same overflow, so the reducer is here rather than copied into each
 * view. Returns everything it found (`total`) alongside the capped list, since
 * the "N more groups match" line needs the number that was NOT shown.
 *
 * The engine is part of a byEngine bucket's identity, or the same id would
 * appear two or three times (ADR-027).
 */
export function bucketSearchHits(
  query: string,
  cap: number = MAX_RESULT_BUCKETS,
  runs: EngineRuns = EVERY_ENGINE_RUNS
): { buckets: SettingsSearchBucket[]; total: number } {
  const all: SettingsSearchBucket[] = []
  const byId = new Map<string, SettingsSearchBucket>()
  for (const hit of searchSettings(query, runs)) {
    const id = `${hit.page.id}/${hit.group.id}${hit.engine ? `/${hit.engine}` : ''}`
    let bucket = byId.get(id)
    if (!bucket) {
      bucket = { id, page: hit.page, group: hit.group, engine: hit.engine, items: [] }
      byId.set(id, bucket)
      all.push(bucket)
    }
    bucket.items.push(hit.item)
  }
  return { buckets: all.slice(0, cap), total: all.length }
}
