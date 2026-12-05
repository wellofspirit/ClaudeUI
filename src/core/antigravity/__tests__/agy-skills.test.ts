/** @vitest-environment node */
import { expect, it } from 'vitest'
import type { ClaudeSkillEntry } from '../../services/claude-skill-catalog'
import {
  AGY_SKILL_LISTING_MAX_CHARS,
  agySkillListing,
  agySkillCommands,
  agySkillInfos,
  expandAgyTypedSkill
} from '../agy-skills'
import { convertAgyReplay } from '../history'

const skill = (name: string, patch: Partial<ClaudeSkillEntry> = {}): ClaudeSkillEntry => ({
  name,
  kind: 'skill',
  source: 'user',
  file: `/skills/${name}/SKILL.md`,
  description: 'draw <it>',
  whenToUse: 'sketch',
  argumentNames: [],
  body: 'Do $ARGUMENTS',
  modelInvocable: true,
  userInvocable: true,
  claudeOnly: [],
  ...patch
})

it('appends only complete escaped model-invocable skill descriptors, capped in total', () => {
  const entries = [
    skill('hidden', { modelInvocable: false }),
    ...Array.from({ length: 100 }, (_, i) => skill(`skill${i}`, { description: '<'.repeat(300) }))
  ]
  const listing = agySkillListing({ entries, skipped: [] })
  expect(listing.length).toBeLessThanOrEqual(AGY_SKILL_LISTING_MAX_CHARS)
  expect(listing).toContain('/skills/skill0/SKILL.md</location></skill>')
  expect(listing).toContain('&lt;')
  expect(listing).not.toContain('hidden')
  expect(listing).not.toContain('skill99')
  expect(listing.endsWith('</available_skills>')).toBe(true)
  expect(listing).not.toContain('Do $ARGUMENTS')
  expect(
    agySkillListing({ entries: [skill('hidden', { modelInvocable: false })], skipped: [] })
  ).toBe('')
})

it('preserves engine commands on a name or alias clash and expands only eligible typed skills', () => {
  const catalog = {
    entries: [
      skill('sketch'),
      skill('plugin:test', { aliases: ['test'] }),
      skill('run'),
      skill('auto', { userInvocable: false })
    ],
    skipped: []
  }
  const commands = [{ name: '/sketch' }, { name: '/test' }]
  const expand = (prompt: string) =>
    expandAgyTypedSkill(prompt, catalog, commands, { cwd: '/work' })
  expect(agySkillCommands(catalog, commands).map((c) => c.name)).toEqual([
    '/sketch',
    '/test',
    '/run'
  ])
  expect(agySkillInfos(catalog, commands).map((s) => s.name)).toEqual(['run', 'auto'])
  for (const prompt of ['/sketch a', '/test', '/plugin:test x', '/auto', 'not a command'])
    expect(expand(prompt)).toBe(prompt)
  const expanded = expand('/run hello')
  expect(expanded).toContain('Do hello')
  const { messages } = convertAgyReplay(
    [{ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: expanded } }],
    { baseTimestamp: 1 }
  )
  expect(messages[0].content).toEqual([
    { type: 'cli_command', commandName: '/run', commandArgs: 'hello' }
  ])
})
