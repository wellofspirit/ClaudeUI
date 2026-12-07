/**
 * Tool-kind taxonomy — the semantic classification for renderer dispatch.
 *
 * Each engine maps its tool names onto these kinds via EngineToolMap. Renderers
 * are keyed on kind, so Claude's Bash and opencode's bash both render through
 * the 'command' kind renderer. The per-engine name→kind tables live in
 * renderer/src/components/chat/tool-registry/{Claude,Opencode}EngineToolMap.ts and,
 * for pi, in pi-tool-kinds.ts (the permission ladder reads that one too).
 * ClaudeUI's own hosted tools are one table for every engine: hosted-tools.ts.
 */

import { DISPATCH_LABEL, hostedToolKind } from './hosted-tools'
import type { AskUserQuestion, ContentBlock, FileDiff } from './types'

type ToolResultBlock = Extract<ContentBlock, { type: 'tool_result' }>

export type ToolKind =
  | 'command' //   shell/exec     — Claude Bash · opencode bash
  | 'fileEdit' //  modify a file  — Claude Edit/MultiEdit · opencode edit/patch
  | 'fileWrite' // create a file  — Claude Write · opencode write
  | 'fileRead' //  read a file    — Claude Read · opencode read
  | 'search' //    glob/grep/list — Claude Glob/Grep · opencode glob/grep/list
  | 'web' //       fetch/search   — Claude WebFetch/WebSearch · opencode webfetch
  | 'media' //     image / video  — ClaudeUI's hosted generate_image / generate_video
  | 'todo' //      checklist      — Claude TodoWrite  (lifted — routes to TodoToolBlock)
  | 'task' //      subagent       — Claude Task/Agent · opencode task
  | 'plan' //      plan approval  — Claude ExitPlanMode (lifted — routes to ExitPlanModeCard)
  | 'question' //  ask-user       — Claude AskUserQuestion (lifted — routes to AskUserQuestionBlock)
  | 'diagram' //   hosted MCP     — mcp__claude-ui__render_mermaid
  | 'mockup' //    hosted MCP     — mcp__claude-ui-mockup__*
  | 'mcp' //       other MCP      — generic render
  | 'detail' //    a field list   — Claude Skill/Cron*/worktree/… (see claude-tool-specs)
  | 'findings' //  review rows    — Claude ReportFindings
  | 'note' //      one-line row   — Claude ToolSearch/TaskStop/… (lifted — routes to ToolNoteRow)
  | 'unknown' //   fallback       — anything not mapped

// ---------------------------------------------------------------------------
// Neutral view shapes per kind
// ---------------------------------------------------------------------------

export type ToolView =
  | { kind: 'command'; command: string; output?: string; exitCode?: number }
  // `before`/`after` are empty when the engine emits a multi-edit shape that has
  // no single old/new pair (e.g. Claude MultiEdit). The body falls back to the
  // generic JSON view (dumping block.toolInput) in that case — preserving today's
  // behavior where MultiEdit hit no special branch.
  // `files` is set when the engine's tool result carries real per-file unified
  // diffs (opencode apply_patch/edit — see FileDiff). When present, the body
  // renders one diff card per file instead of the single before/after pair.
  | {
      kind: 'fileEdit'
      path: string
      before: string
      after: string
      language?: string
      files?: FileDiff[]
    }
  | { kind: 'fileWrite'; path: string; content: string; language?: string }
  | { kind: 'fileRead'; path: string; content: string; language?: string; truncated?: boolean }
  // search/web render through the generic body (JSON dump of block.toolInput +
  // result). The semantic fields (query/target) are kept for future coverage
  // polish (§9) but unused by the current generic renderer.
  | { kind: 'search'; query: string }
  // `action` and `results` are present only when the engine's wire carries them
  // (Claude's `Links:` trailer). The body
  // falls back to the result text when they are absent, so an engine that
  // reports neither renders exactly as it did before.
  | {
      kind: 'web'
      target: string
      action?: 'search' | 'fetch' | 'find' | 'other'
      results?: { title: string; url: string; snippet?: string }[]
    }
  | {
      kind: 'task'
      description: string
      prompt: string
      /**
       * What to CALL this agent in a list: the name the spawning call gave it
       * (Claude's `name`, pi's `agent`), falling back
       * to its type. Distinct from `subagent`, which is the card's badge and
       * carries dispatch's "<engine> · <model>" instead. Without it a fan-out
       * reads "Explore, Explore, Explore" and nothing can tie a
       * `SendMessage{to}` back to the agent it addressed (ADR-073).
       */
      name?: string
      /**
       * The agent TYPE the spawning call named: Claude's `subagent_type`,
       * opencode's, pi's, never a model and never a path. Absent on a
       * cross-engine dispatch (see `dispatch`).
       */
      subagent?: string
      model?: string
      background?: boolean
      /**
       * Present exactly when this task is a cross-engine dispatch (ADR-033),
       * on every engine's tool map. The tile and the roster read this rather
       * than parse the card's label.
       */
      dispatch?: { engine: string; model?: string }
    }
  | { kind: 'todo'; items: { status: string; text: string; activeForm?: string }[] }
  | { kind: 'plan'; plan: string }
  | { kind: 'question'; questions: AskUserQuestion[] }
  | { kind: 'diagram'; source: string; title?: string }
  | { kind: 'mockup'; directory?: string; title?: string }
  // `server`/`tool` are the two halves of `mcp__<server>__<tool>`; `readOnly`
  // is the server's own `readOnlyHint`. All three are optional: an engine whose
  // MCP names are not splittable (opencode's `server_tool`) supplies none.
  | { kind: 'mcp'; input: unknown; server?: string; tool?: string; readOnly?: boolean }
  /**
   * A hosted media-generation call (`generate_image` / `generate_video`, built by
   * `media-tool-view.ts`): what the call SAID. `model` is the ref the agent named (usually
   * none: the setting decides), `images` the local paths it passed (source images, frames).
   */
  | {
      kind: 'media'
      media: 'image' | 'video'
      prompt?: string
      model?: string
      path?: string
      images?: string[]
    }
  /**
   * A tool whose call is a handful of named facts — a schedule, a worktree, a
   * wake-up, a message and its recipient. `fields` is what the call SAID (its
   * input, named and ordered by the engine's spec); `text` is what came back,
   * rendered as output rather than as another field.
   */
  | {
      kind: 'detail'
      fields: { label: string; value: string }[]
      /** Rendered through the output view when the result is worth showing whole. */
      text?: string
    }
  /**
   * Structured review findings — Claude's `ReportFindings`, and any engine that
   * later reports a review the same way. `verdict` and `severity` are optional
   * because a harness may report neither.
   */
  | {
      kind: 'findings'
      findings: {
        file?: string
        line?: number
        summary: string
        detail?: string
        category?: string
        verdict?: string
        outcome?: string
      }[]
      level?: string
    }
  /**
   * A call whose whole meaning is one sentence. Rendered as a row, not a card:
   * a header, a chevron and an empty body would be chrome around nothing.
   */
  | { kind: 'note'; icon?: string; text: string }
  | { kind: 'unknown'; input: unknown }

// ---------------------------------------------------------------------------
// EngineToolMap interface
// ---------------------------------------------------------------------------

/**
 * Per-engine mapping from tool names → ToolKind + neutral ToolView normalization.
 *
 * - `kindOf(toolName)`: classify a tool name. Unknown names return 'unknown'.
 * - `normalize(kind, input, result?)`: map engine-specific field names to the
 *   engine-neutral ToolView for the given kind.
 * - `displayName(toolName)`: human-readable display name for the card header.
 *   For Claude this is a passthrough (names are already display-ready). For
 *   opencode this prettifies lowercase/underscore names (bash→Bash, etc.).
 * - `hidden`: names that should be suppressed entirely (no rendering).
 */
export interface EngineToolMap {
  kindOf(toolName: string): ToolKind
  /**
   * `toolName` is OPTIONAL: the MCP body
   * needs the server and tool, and `mcp__<server>__<tool>` is the only place
   * they exist. Callers that do not have the name (a synthetic view) may omit
   * it and get today's answer.
   */
  normalize(
    kind: ToolKind,
    input: Record<string, unknown> | undefined,
    result?: ToolResultBlock,
    toolName?: string
  ): ToolView
  displayName(toolName: string): string
  hidden: ReadonlySet<string>
}

/**
 * A pending edit's view with the file changes its ask carried (`PendingApproval.fileDiffs`):
 * before the call runs there is no result to draw a multi-hunk edit from. A view that already
 * has a before/after pair or files is left as it is, as is every other kind.
 */
export function withAskDiffs(view: ToolView, fileDiffs: FileDiff[] | undefined): ToolView {
  if (view.kind !== 'fileEdit' || !fileDiffs || fileDiffs.length === 0) return view
  if (view.before || view.after || (view.files && view.files.length > 0)) return view
  return { ...view, files: fileDiffs }
}

// ---------------------------------------------------------------------------
// dispatchTaskView — the one 'task' view of a cross-engine dispatch
// ---------------------------------------------------------------------------

/**
 * A cross-engine dispatch (ADR-033) as a 'task' view. Every engine tool map
 * builds it the same way from `dispatch_agent`'s `{ engine, prompt, model?, name?,
 * description? }` input, so the structured `dispatch` field (what the type tile and
 * the roster read, ADR-094) is set in one place.
 *
 * `name` and `description` are the optional handle and short summary the caller
 * gave (as Claude Code's Agent tool takes them): a named dispatch is listed under
 * its name, and the card shows the description, else "Dispatch: <engine>". With no
 * `name` there is no agent identity, and no `subagent` either (that field is an
 * agent TYPE, and a dispatch has none): the card's chip and the roster's label are
 * {@link dispatchLabel} of `dispatch`.
 */
export function dispatchTaskView(input: {
  engine: string
  prompt?: unknown
  model?: unknown
  name?: unknown
  description?: unknown
  /** `run_in_background` (ADR-105): the card reads a background X-Agent like a background agent. */
  runInBackground?: unknown
}): Extract<ToolView, { kind: 'task' }> {
  const model = input.model != null ? String(input.model) : undefined
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const description = typeof input.description === 'string' ? input.description.trim() : ''
  return {
    kind: 'task',
    description: description || dispatchPlaceholderDescription(input.engine),
    prompt: input.prompt != null ? String(input.prompt) : '',
    ...(name ? { name } : {}),
    ...(input.runInBackground === true ? { background: true } : {}),
    dispatch: { engine: input.engine, ...(model ? { model } : {}) }
  }
}

/**
 * The description {@link dispatchTaskView} fills in when the caller gave none. The
 * roster tells it from a description the caller wrote, so it never shows as a label.
 */
export function dispatchPlaceholderDescription(engine: string): string {
  return `Dispatch: ${engine}`
}

/**
 * The word in a task card's header: a dispatch is the product's "X-Agent"
 * (matching the X engine tile), a native subagent "Task".
 */
export function taskHeaderLabel(view: { dispatch?: unknown }): string {
  return view.dispatch ? DISPATCH_LABEL : 'Task'
}

/** "<engine> · <model>", or the bare engine: how a dispatch is named in a list and on its card. */
export function dispatchLabel(dispatch: { engine: string; model?: string }): string {
  return dispatch.model ? `${dispatch.engine} · ${dispatch.model}` : dispatch.engine
}

// ---------------------------------------------------------------------------
// hostedMcpKind — engine-independent MCP tool name classification
// ---------------------------------------------------------------------------

/**
 * Classify an MCP-spelled tool name (`mcp__<server>__<tool>`): one of ClaudeUI's
 * own tools takes the kind of its row in `hosted-tools.ts`, any other is `mcp`.
 * Asked before each engine's `kindOf`, and by `piToolKind`, which the permission
 * ladder reads.
 *
 * Returns `null` for a name that is not MCP-spelled (the engine's kindOf decides).
 */
export function hostedMcpKind(toolName: string): ToolKind | null {
  return hostedToolKind(toolName, 'mcp') ?? (toolName.startsWith('mcp__') ? 'mcp' : null)
}
