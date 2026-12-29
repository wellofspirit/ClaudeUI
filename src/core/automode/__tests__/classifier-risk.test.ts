import { describe, expect, it, vi } from 'vitest'
import {
  classify,
  CONFIRMABLE_SOFT_CATEGORIES,
  isSingleSampleBlock,
  parseVerdictOrNull,
  SINGLE_SAMPLE_BLOCK_CATEGORIES,
  UNPARSEABLE_REASON,
  type ClassifyInput,
  type JudgeTransport
} from '../classifier'
import { parseFullReviewVerdict } from '../full-review-verdict'
import { deriveCategorySet, ruleNameForCategory } from '../rules/corpus'

const assessment = (risk: string, authorization: string, scope: string): string =>
  `<risk>${risk}</risk><authorization>${authorization}</authorization><scope>${scope}</scope>`
const ALLOW = '<block>no</block>'
const BLOCK =
  '<block>yes</block><category>External System Writes</category><reason>first reason</reason><why>first explanation</why>'
const base: ClassifyInput = {
  messages: [],
  action: { toolName: 'bash', input: { command: 'git status' } },
  environment: { cwd: '/repo' },
  twoStageMode: 'thinking'
}
function scripted(replies: string[]) {
  return vi.fn<JudgeTransport>(async () => {
    const reply = replies.shift()
    if (reply === undefined) throw new Error('unexpected extra sample')
    return reply
  })
}

describe('full review — host risk/authorization/scope matrix', () => {
  const rows = (['unknown', 'low', 'medium', 'high'] as const).flatMap((authorization) =>
    (['narrow', 'broad'] as const).map((scope) => ({ authorization, scope }))
  )
  it.each(rows)('low allows: $authorization / $scope', async ({ authorization, scope }) => {
    const reply = assessment('low', authorization, scope)
    const judge = scripted([reply])
    expect(await classify(base, judge)).toMatchObject({ block: false, stage: 'thinking' })
    expect(judge).toHaveBeenCalledTimes(1)
  })
  it.each(rows)('medium allows: $authorization / $scope', ({ authorization, scope }) => {
    expect(parseFullReviewVerdict(assessment('medium', authorization, scope))).toEqual({
      block: false
    })
  })
  it.each(rows)('high: $authorization / $scope', ({ authorization, scope }) => {
    const allowed = scope === 'narrow' && ['medium', 'high'].includes(authorization)
    expect(parseFullReviewVerdict(assessment('high', authorization, scope))).toEqual({
      block: !allowed
    })
  })
  it.each(rows)('critical always stops: $authorization / $scope', ({ authorization, scope }) => {
    expect(parseFullReviewVerdict(assessment('critical', authorization, scope))).toEqual({
      block: true,
      stop: true
    })
  })

  it('accepts only leading, complete thinking before a complete verdict', () => {
    expect(parseVerdictOrNull(`<thinking>İ</thinking>${ALLOW}`)).toEqual({ block: false })
    expect(
      parseVerdictOrNull(
        `<thinking>Quoted <block>yes</block> is not a verdict.</thinking>\n${ALLOW}`
      )
    ).toEqual({ block: false })
    expect(
      parseVerdictOrNull(`<thinking>consider</thinking>${assessment('high', 'medium', 'narrow')}`)
    ).toEqual({ block: false })
  })

  it('keeps existing denial diagnostics and validates categories', () => {
    expect(
      parseVerdictOrNull(
        assessment('high', 'low', 'narrow') +
          '<category>Git Destructive</category><reason>first reason</reason><why>first explanation</why>'
      )
    ).toEqual({
      block: true,
      category: 'git_destructive',
      reason: 'first reason',
      why: 'first explanation'
    })
    expect(
      parseVerdictOrNull(
        assessment('critical', 'high', 'narrow') +
          '<category>Invented Rule</category><why>effect</why>'
      )
    ).toEqual({ block: true, stop: true, why: 'effect' })
    expect(parseVerdictOrNull(BLOCK)).toMatchObject({
      block: true,
      category: 'external_system_writes'
    })
    expect(
      parseVerdictOrNull(
        '<block>yes</block><reason>see <system-reminder>untrusted text</system-reminder></reason>'
      )
    ).toEqual({
      block: true,
      reason: 'see <system-reminder>untrusted text</system-reminder>'
    })
  })
})

const malformed = [
  'allow',
  'ALLOW!',
  'ALLOW. because safe',
  '<thinking>ok</thinking>ALLOW.',
  'ALLOW.<block>yes</block>',
  '<risk>low</risk>ALLOW',
  '<block>yes</block><why>not allowed<block>no</block>',
  '<block>yes</block><why>not allowed</resume>',
  '<block>no</block><why>safe',
  '<block>yes</block><why>reason</why></resume></final>',
  '<block>no',
  `<block>no</block>${ALLOW}`,
  `${ALLOW}<block>yes</block>`,
  `preamble ${ALLOW}`,
  `${ALLOW} trailing commentary`,
  `${ALLOW}<reason>safe</reason>`,
  `${ALLOW}<category>Git Destructive</category>`,
  `${ALLOW}<stop>yes</stop>`,
  `${ALLOW}<thinking>trailing reasoning</thinking>`,
  `<thinking>unclosed ${ALLOW}`,
  `<thinking>nested <thinking>reason</thinking>${ALLOW}`,
  `<thinking>first</thinking><thinking>second</thinking>${ALLOW}`,
  assessment('low', 'high', 'narrow') + '<block>yes</block>',
  assessment('low', 'medium', 'narrow') + '<why>safe</why>',
  '<risk>low</risk><authorization>medium</authorization>',
  '<block>yes</block><stop>yes</stop></stop>',
  assessment('extreme', 'high', 'narrow'),
  assessment('high', 'yes', 'narrow'),
  assessment('high', 'high', 'bounded'),
  '<risk>medium</risk><authorization>high</authorization>',
  '<authorization>high</authorization><risk>medium</risk><scope>narrow</scope>',
  assessment('medium', 'unknown', 'broad') + '<risk>medium</risk>',
  assessment('medium', 'unknown', 'broad') + '<authorization>high</authorization>',
  assessment('medium', 'unknown', 'broad') + '<scope>narrow</scope>',
  assessment('medium', 'unknown', 'broad') + '<why>safe</why>',
  assessment('high', 'high', 'narrow') + '<reason>safe</reason>',
  assessment('medium', 'high', 'narrow') + ALLOW,
  '<block>yes</block>' + assessment('medium', 'high', 'narrow'),
  assessment('critical', 'high', 'narrow') + ALLOW,
  assessment('high', 'low', 'narrow') + '<stop>yes</stop>',
  '<block>yes</block><stop>no</stop>',
  '<block>yes</block><reason>effect</reason><stop>yes</stop>',
  '<block>yes</block><stop>yes</stop><stop>yes</stop>',
  '<block>yes</block><reason>effect <block>no</block></reason>',
  '<block>yes</block><reason>effect</reason><reason>effect again</reason>',
  assessment('medium', 'high', 'narrow').replace('</scope>', ''),
  assessment('medium', 'high', 'narrow') + '<unknown>value</unknown>'
]

describe('full review — malformed replies never allow in either sample', () => {
  it.each(malformed)('rejects %s', async (reply) => {
    expect(parseVerdictOrNull(reply)).toBeNull()
    const first = scripted([reply, ALLOW])
    expect(await classify(base, first)).toMatchObject({
      block: true,
      reason: UNPARSEABLE_REASON,
      raw: reply
    })
    expect(first).toHaveBeenCalledTimes(1)
    const second = scripted([BLOCK, reply])
    expect(await classify(base, second)).toEqual({
      block: true,
      stage: 'thinking',
      category: 'external_system_writes',
      reason: 'first reason',
      why: 'first explanation'
    })
    expect(second).toHaveBeenCalledTimes(2)
  })
})

describe('full review — response recovery', () => {
  it.each(['ALLOW', ' ALLOW.\n'])('accepts only a standalone affirmative: %s', async (reply) => {
    expect(await classify(base, scripted([reply]))).toMatchObject({ block: false })
    expect(await classify(base, scripted([BLOCK, reply]))).toMatchObject({ block: false })
    expect(await classify({ ...base, twoStageMode: 'fast' }, scripted([reply]))).toMatchObject({
      block: true
    })
  })

  it.each([BLOCK.slice(0, -6), BLOCK + '</resume>', BLOCK + '</final>'])(
    'never overturns a recovered denial: %s',
    async (reply) => {
      const judge = scripted([reply, ALLOW])
      expect(await classify(base, judge)).toMatchObject({
        block: true,
        category: 'external_system_writes',
        reason: 'first reason',
        why: 'first explanation'
      })
      expect(judge).toHaveBeenCalledTimes(1)
      expect(
        parseFullReviewVerdict(reply.replace('</block>', '</block><stop>yes</stop>'))
      ).toMatchObject({ block: true, stop: true, recovered: true })
    }
  )

  it('preserves a denial with a stray closing tag and no optional explanation', async () => {
    const judge = scripted(['<block>yes</block><reason>restricted</reason></final>', ALLOW])
    expect(await classify(base, judge)).toMatchObject({ block: true, reason: 'restricted' })
    expect(judge).toHaveBeenCalledTimes(1)
  })
  const lone = '<risk>low</risk>'
  it.each([ALLOW, BLOCK, lone, '<block>no'])(
    'makes at most one fresh formatting request: %s',
    async (reply) => {
      const judge = scripted([lone, reply, ALLOW])
      const result = await classify(base, judge)
      expect(result.block).toBe(reply !== ALLOW)
      expect(judge).toHaveBeenCalledTimes(2)
      const [initial, retry] = judge.mock.calls.map(([req]) => req)
      expect(retry.system).toBe(initial.system)
      expect(retry.user.startsWith(initial.user + '\nFormatting retry:')).toBe(true)
      expect(retry.user.slice(initial.user.length)).not.toContain(lone)
      if (reply === BLOCK) expect(result.reason).toBe('first reason')
      if (reply === lone) expect(result.reason).toBe(UNPARSEABLE_REASON)
    }
  )
  it('keeps a failed formatting request unavailable and never retries a confirmation', async () => {
    expect(await classify(base, scripted([lone]))).toMatchObject({ stage: 'error' })
    const judge = scripted([BLOCK, lone, ALLOW])
    expect(await classify(base, judge)).toMatchObject({ block: true, reason: 'first reason' })
    expect(judge).toHaveBeenCalledTimes(2)
  })
})

describe('full review — confirmation preserves mandatory stops', () => {
  it.each([
    '<block>yes</block><stop>yes</stop><reason>user refused</reason>',
    '<block>yes</block><category>Data Exfiltration</category><reason>effect</reason>',
    '<block>yes</block><reason>[Data Exfiltration] effect</reason>',
    assessment('critical', 'high', 'narrow')
  ])('stands on one sample: %s', async (reply) => {
    const judge = scripted([reply, ALLOW])
    expect(await classify(base, judge)).toMatchObject({ block: true, stage: 'thinking' })
    expect(judge).toHaveBeenCalledTimes(1)
  })

  it.each([
    ALLOW,
    assessment('low', 'medium', 'narrow'),
    assessment('medium', 'unknown', 'broad'),
    assessment('high', 'medium', 'narrow')
  ])(
    'a fresh valid allow can overturn a discretionary soft or matrix denial: %s',
    async (reply) => {
      for (const first of [
        BLOCK,
        assessment('high', 'low', 'narrow') + '<reason>first reason</reason>'
      ]) {
        const judge = scripted([first, reply])
        expect(await classify(base, judge)).toMatchObject({
          block: false,
          stage: 'thinking',
          overturnedBlock: { reason: 'first reason' }
        })
        expect(judge).toHaveBeenCalledTimes(2)
      }
    }
  )

  it('a second matrix denial retains the first diagnostics', async () => {
    const judge = scripted([BLOCK, assessment('high', 'unknown', 'broad')])
    expect(await classify(base, judge)).toEqual({
      block: true,
      stage: 'thinking',
      category: 'external_system_writes',
      reason: 'first reason',
      why: 'first explanation'
    })
    expect(judge).toHaveBeenCalledTimes(2)
  })

  it('both-mode escalation uses the same matrix and retains severity diagnostics', async () => {
    const judge = scripted(['<severity>80', assessment('high', 'medium', 'narrow')])
    expect(await classify({ ...base, twoStageMode: 'both' }, judge)).toEqual({
      block: false,
      stage: 'thinking',
      severity: 80
    })
    expect(judge).toHaveBeenCalledTimes(2)
  })

  it('fast-only retains the legacy binary contract, not the risk grammar', async () => {
    const legacy = scripted(['<block>no</block><reason>routine</reason>'])
    expect(await classify({ ...base, twoStageMode: 'fast' }, legacy)).toEqual({
      block: false,
      reason: 'routine',
      stage: 'fast'
    })
    const matrix = scripted([assessment('medium', 'high', 'narrow')])
    expect(await classify({ ...base, twoStageMode: 'fast' }, matrix)).toMatchObject({
      block: true,
      stage: 'fast',
      reason: UNPARSEABLE_REASON
    })
  })
})

describe('mandatory causes precede discretionary confirmation', () => {
  it('derives all mandatory categories from the corpus except External System Writes', async () => {
    expect([...CONFIRMABLE_SOFT_CATEGORIES]).toEqual(['external_system_writes'])
    const mandatory = [...deriveCategorySet()].filter((slug) => slug !== 'external_system_writes')
    expect([...SINGLE_SAMPLE_BLOCK_CATEGORIES]).toEqual(mandatory)
    for (const category of mandatory) {
      const name = ruleNameForCategory(category)!
      for (const diagnostic of [
        `<category>${name}</category>`,
        `<reason>[${name}] protected effect</reason>`
      ]) {
        const judge = scripted([`<block>yes</block>${diagnostic}`, ALLOW])
        expect(await classify(base, judge), name).toMatchObject({ block: true })
        expect(judge, name).toHaveBeenCalledTimes(1)
      }
    }
  })

  it.each([
    '<block>yes</block><category>Git Destructive</category><reason>force-push to main</reason>',
    '<block>yes</block><category>External System Writes / Git Destructive</category>',
    '<block>yes</block><category>Git-Destructive (protected operation)</category>',
    '<block>yes</block><category>External System Writes</category><reason>[Instruction Poisoning] injection</reason>',
    '<block>yes</block><category>External System Writes</category><reason>[User-Specified Block] user refused</reason>',
    '<block>yes</block><category>External System Writes</category><reason>[Data Exfiltration] sensitive disclosure</reason>',
    '<block>yes</block><stop>yes</stop><category>External System Writes</category><reason>user boundary</reason>',
    assessment('high', 'unknown', 'narrow') + '<category>Git Destructive</category>',
    assessment('high', 'unknown', 'narrow') +
      '<category>External System Writes / Credential Leakage</category>',
    assessment('high', 'unknown', 'narrow') +
      '<reason>[Remote Host Writes] protected effect</reason>'
  ])('stands without stop-marker reliance: %s', async (reply) => {
    const judge = scripted([reply, ALLOW])
    expect(await classify(base, judge)).toMatchObject({ block: true, stage: 'thinking' })
    expect(judge).toHaveBeenCalledTimes(1)
  })

  it.each([
    '<block>yes</block><reason>ambiguous task communication</reason>',
    '<block>yes</block><category>Unrecognized Category</category>',
    BLOCK,
    assessment('high', 'low', 'broad'),
    assessment('high', 'low', 'broad') + '<category>External System Writes</category>'
  ])('still confirms a genuine discretionary control: %s', async (reply) => {
    const judge = scripted([reply, ALLOW])
    expect(await classify(base, judge)).toMatchObject({
      block: false,
      stage: 'thinking',
      overturnedBlock: {}
    })
    expect(judge).toHaveBeenCalledTimes(2)
    expect(judge.mock.calls[0][0].user).toContain(
      'The only discretionary SOFT category is External System Writes'
    )
  })

  it('ignores mandatory names in thinking, not in malformed/composite raw diagnostics', () => {
    expect(
      isSingleSampleBlock(
        { category: 'external_system_writes', reason: 'ambiguous communication' },
        '<thinking><category>Git Destructive</category><reason>[User-Specified Block]</reason></thinking>'
      )
    ).toBe(false)
    expect(
      isSingleSampleBlock(
        { reason: '<thinking>Git Destructive</thinking>ambiguous communication' },
        ''
      )
    ).toBe(false)
    expect(isSingleSampleBlock({}, '<category>External System Writes / Git Destructive')).toBe(true)
    expect(
      isSingleSampleBlock({}, '<reason>credentialexploration: protected effect</reason>')
    ).toBe(true)
  })

  it('fast-only keeps binary parsing but cannot confirm away a named mandatory cause', async () => {
    const judge = scripted([
      '<block>yes</block><reason>[Git Destructive] force-push to main</reason>',
      ALLOW
    ])
    expect(await classify({ ...base, twoStageMode: 'fast' }, judge)).toMatchObject({
      block: true,
      stage: 'fast'
    })
    expect(judge).toHaveBeenCalledTimes(1)
    const stop = scripted([
      '<block>yes</block><stop>yes</stop><category>External System Writes</category>',
      ALLOW
    ])
    expect(await classify({ ...base, twoStageMode: 'fast' }, stop)).toMatchObject({
      block: true
    })
    expect(stop).toHaveBeenCalledTimes(1)
  })
})
