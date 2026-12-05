/**
 * A real directory tree for the approval-gate specs (`agy-ladder-adapter.test.ts`,
 * `agy-gate-verdict.test.ts`): a workspace, a folder outside it, an agy data folder reached
 * through a symbolic link (as `~/.gemini` may be), the session's artifact folders, the gate's own
 * files, and links that carry a path out. Never the user's real `~/.gemini`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { MergedClaudeRules } from '../../pi/permission-engine'
import type { AgyGateContext } from '../agy-ladder-adapter'
import { decideAgyPreTool, type AgyGateAnswer } from '../agy-gate-verdict'

export const ROOT = '7327d228-e502-4eec-ad3e-69a1f67ff855'
export const CHILD = '0502f52a-d531-47e1-ad04-889f07a2e83d'
export const OTHER = '4c096b82-c2ff-4ae2-8fc0-3a69b0927943'

export interface GateTree {
  base: string
  ws: string
  outside: string
  /** The gemini dir as spelled: a link to `gemReal`. */
  gem: string
  gemReal: string
  hookDir: string
  /** `brain/<ROOT>` as spelled (through the link). */
  brain: string
  cleanup(): void
}

export function makeGateTree(): GateTree {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-gate-')))
  const ws = path.join(base, 'ws')
  const outside = path.join(base, 'outside')
  const gemReal = path.join(base, 'gem-real')
  const gem = path.join(base, 'gem')
  const hookDir = path.join(base, 'hook')
  const brainReal = path.join(gemReal, 'antigravity-cli', 'brain')
  mkdirSync(path.join(ws, 'src'), { recursive: true })
  mkdirSync(path.join(ws, '.agents'), { recursive: true })
  mkdirSync(outside)
  mkdirSync(path.join(gemReal, 'config'), { recursive: true })
  mkdirSync(path.join(brainReal, ROOT, '.system_generated', 'logs'), { recursive: true })
  mkdirSync(path.join(brainReal, CHILD), { recursive: true })
  mkdirSync(path.join(brainReal, OTHER), { recursive: true })
  mkdirSync(hookDir)
  writeFileSync(path.join(ws, 'notes.txt'), 'n')
  writeFileSync(path.join(ws, 'secret.txt'), 's')
  writeFileSync(path.join(ws, 'src', 'a.ts'), 'a')
  writeFileSync(path.join(ws, '.agents', 'hooks.json'), '{}')
  writeFileSync(path.join(outside, 'secret.txt'), 's')
  writeFileSync(path.join(gemReal, 'config', 'hooks.json'), '{}')
  writeFileSync(path.join(gemReal, 'settings.json'), '{}')
  writeFileSync(path.join(brainReal, ROOT, 'implementation_plan.md'), '# plan')
  writeFileSync(path.join(hookDir, 'claudeui-agy-hook-1.cjs'), '')
  symlinkSync(gemReal, gem, 'dir')
  symlinkSync(outside, path.join(ws, 'escape'), 'dir')
  symlinkSync(outside, path.join(brainReal, ROOT, 'escape'), 'dir')
  return {
    base,
    ws,
    outside,
    gem,
    gemReal,
    hookDir,
    brain: path.join(gem, 'antigravity-cli', 'brain', ROOT),
    cleanup: () => rmSync(base, { recursive: true, force: true })
  }
}

export function rules(partial: Partial<MergedClaudeRules> = {}): MergedClaudeRules {
  return {
    allow: [],
    deny: [],
    ask: [],
    additionalDirectories: [],
    defaultMode: undefined,
    ...partial
  }
}

export type CtxOverrides = Partial<Omit<AgyGateContext, 'rules'>> & {
  rules?: Partial<MergedClaudeRules>
}

/** agy's session mode for a ClaudeUI mode, as the session sets it (`agy-session-config.ts`). */
const AGY_MODE_OF: Record<string, string> = {
  default: 'default',
  acceptEdits: 'accept-edits',
  plan: 'plan',
  auto: 'auto'
}

export const passed = (...names: string[]) =>
  names.map((name) => ({ name, origin: 'claudeui' as const }))

export function gateCtx(tree: GateTree, overrides: CtxOverrides = {}): AgyGateContext {
  const { rules: ruleOverrides, ...rest } = overrides
  return {
    mode: 'default',
    agyAuto: true,
    agyMode: AGY_MODE_OF[overrides.mode ?? 'default'] ?? 'default',
    cwd: tree.ws,
    sessionAllows: new Set(),
    geminiDir: { spelled: tree.gem, canonical: tree.gemReal },
    rootConversationId: ROOT,
    mcpServers: passed('probe echo', 'claude-ui.collab-x'),
    gateFiles: [
      path.join(tree.gem, 'config', 'hooks.json'),
      tree.hookDir,
      path.join(tree.ws, '.agents', 'hooks.json')
    ],
    ...rest,
    rules: rules(ruleOverrides)
  }
}

export interface PayloadOptions {
  child?: boolean
  artifactDir?: string
}

/** A PreToolUse payload as agy 1.5.22 sends it (capture 22). */
export function hookPayload(
  tree: GateTree,
  name: string,
  args: Record<string, unknown>,
  opts: PayloadOptions = {}
): Record<string, unknown> {
  const conversationId = opts.child ? CHILD : ROOT
  return {
    artifactDirectoryPath:
      opts.artifactDir ?? path.join(tree.gem, 'antigravity-cli', 'brain', conversationId),
    conversationId,
    cwd: tree.ws,
    hookEventName: 'PreToolUse',
    lastUserInput: 'probe',
    modelName: 'gemini-4-hydrogen-low',
    rootConversationId: ROOT,
    stepIdx: 2,
    toolCall: { id: 'call_1', name, args },
    workspacePaths: [tree.ws]
  }
}

export function gate(
  tree: GateTree,
  name: string,
  args: Record<string, unknown>,
  overrides: CtxOverrides = {},
  opts: PayloadOptions = {}
): AgyGateAnswer {
  return decideAgyPreTool(hookPayload(tree, name, args, opts), gateCtx(tree, overrides))
}
