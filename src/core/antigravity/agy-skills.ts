/** Shared skills reach agy as typed prompt text or a listing appended at session/new only.
 * Never install files in agy's skill/agent registry. ACP does not list its native skills. */
import type { SkillInfo, SlashCommandInfo } from '../../shared/types'
import { skillListingDescription, type ClaudeSkillCatalog } from '../services/claude-skill-catalog'
import {
  claudeSkillEntryToInfo,
  claudeSkillSlashCommands,
  mergeSlashCommandLists
} from '../services/claude-skill-info'
import {
  expandClaudeSkillInvocation,
  parseSkillInvocation,
  type SkillExpansionContext
} from '../services/claude-skill-invoke'

/** Upper bound on the whole appended text (including escaped paths and descriptions). */
export const AGY_SKILL_LISTING_MAX_CHARS = 16_384

function offered(
  catalog: ClaudeSkillCatalog,
  commands: readonly SlashCommandInfo[]
): ClaudeSkillCatalog {
  const own = new Set(commands.map((c) => c.name.replace(/^\//, '')))
  return {
    ...catalog,
    entries: catalog.entries.filter((e) => !own.has(e.name) && !e.aliases?.some((a) => own.has(a)))
  }
}

export function agySkillCommands(
  catalog: ClaudeSkillCatalog,
  commands: readonly SlashCommandInfo[]
): SlashCommandInfo[] {
  return mergeSlashCommandLists(
    commands,
    claudeSkillSlashCommands(offered(catalog, commands).entries)
  )
}

export function agySkillInfos(
  catalog: ClaudeSkillCatalog,
  commands: readonly SlashCommandInfo[] = []
): SkillInfo[] {
  return offered(catalog, commands).entries.map((e) =>
    claudeSkillEntryToInfo(e, { includeClaudeOnly: true })
  )
}

export function expandAgyTypedSkill(
  prompt: string,
  catalog: ClaudeSkillCatalog,
  commands: readonly SlashCommandInfo[],
  context: SkillExpansionContext
): string {
  const invocation = parseSkillInvocation(prompt, offered(catalog, commands))
  return invocation ? expandClaudeSkillInvocation(invocation, context) : prompt
}

/** List complete descriptors in precedence order; never append a skill body or a partial path. */
export function agySkillListing(
  catalog: ClaudeSkillCatalog,
  commands: readonly SlashCommandInfo[] = []
): string {
  const head =
    'The following skills provide specialized instructions for specific tasks. Use read_file to load a skill’s file when the task matches its description. Resolve relative paths against the skill’s directory.\n<available_skills>'
  const end = '\n</available_skills>'
  const xml = (v: string): string =>
    v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  let listing = head
  for (const entry of offered(catalog, commands).entries) {
    if (!entry.modelInvocable) continue
    const row = `\n  <skill><name>${xml(entry.name)}</name><description>${xml(skillListingDescription(entry))}</description><location>${xml(entry.file)}</location></skill>`
    if (listing.length + row.length + end.length > AGY_SKILL_LISTING_MAX_CHARS) continue
    listing += row
  }
  return listing === head ? '' : listing + end
}
