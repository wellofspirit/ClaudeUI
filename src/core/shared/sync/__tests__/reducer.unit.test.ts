/**
 * @vitest-environment node
 *
 * The shared reducer — SyncCore phase 4a item 4, invariants 5, 6 and 8.
 *
 * Every test here pins a semantic the RENDERER already implements, because 4a's
 * whole bet is that both interpretations agree; drift between them is what the
 * shadow harness hunts and what 4b's cutover would otherwise ship silently.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import { applyEvent, checkDerivedFields, rekeyTargetFor } from '../reducer'
import { channelSpec } from '../channels'
import { emptyCanonicalState, fromSnapshot, toSnapshot, type CanonicalState } from '../state'
import type { ChatMessage, SessionStatus, StatusLineData } from '../../../../shared/types'
import { DEFAULT_SANDBOX } from '../../../../shared/types/engine-config'

function status(overrides: Partial<SessionStatus> = {}): SessionStatus {
  return {
    state: 'running',
    sessionId: null,
    model: null,
    cwd: null,
    totalCostUsd: 0,
    engineId: 'claude',
    account: null,
    ...overrides
  } as SessionStatus
}

/**
 * Fold reliable `[channel, ...args]` tuples, assigning seqs 1..n.
 */
function fold(
  events: Array<[string, ...unknown[]]>,
  initial: CanonicalState = emptyCanonicalState()
): CanonicalState {
  let state = initial
  events.forEach(([channel, ...args], i) => {
    state = applyEvent(state, { channel, args, seq: i + 1 })
  })
  return state
}

const created = (id = 'rid', cwd = '/repo'): [string, ...unknown[]] => [
  'session:created',
  id,
  { cwd }
]

function assistant(id: string, content: ChatMessage['content']): ChatMessage {
  return { id, role: 'assistant', content, timestamp: 0 }
}

describe('reducer — session registry', () => {
  it.each(['opencode', 'pi', 'antigravity'] as const)(
    '%s status reconciles a stale selected/default model with the live backend',
    (engineId) => {
      const model = { engineId, vendorId: 'local', modelId: 'old-model' }
      const s = fold([
        ['session:created', 'rid', { cwd: '/repo', engineId, model: 'local/new-default' }],
        ['session:status', 'rid', status({ engineId, model })]
      ])
      expect(s.sessions.rid.selectedModel).toBe('local/old-model')
      expect(s.sessionEngines.rid).toEqual({ engineId, model })
      const changed = fold(
        [
          [
            'session:status',
            'rid',
            status({ engineId, model: { ...model, modelId: 'explicit-pick' } })
          ]
        ],
        s
      )
      expect(changed.sessions.rid.selectedModel).toBe('local/explicit-pick')
      expect(changed.sessionEngines.rid.model?.modelId).toBe('explicit-pick')
    }
  )
  it('creates a session with its cwd and marks the engine live', () => {
    const s = fold([created()])
    expect(s.sessions['rid'].cwd).toBe('/repo')
    expect(s.sessions['rid'].sdkActive).toBe(true)
  })

  // -------------------------------------------------------------------------
  // F7 — `ensured()` is gone from every branch but `session:watch-update`.
  //
  // It used to bootstrap an `emptySession()` for ANY event naming an unknown id,
  // inherited from the renderer's `ensureSession`. Nothing can legitimately
  // outrun `session:created` on any transport (one FIFO funnel, one seq-ordered
  // ring), so what actually reached it was the pre-spawn config echoes and
  // post-DELETE engine traffic — both of which minted a permanent `cwd: ''` ghost.
  // -------------------------------------------------------------------------

  it.each([
    ['session:message', ['rid', assistant('m1', [{ type: 'text', text: 'hi' }])]],
    ['session:stream', ['rid', { type: 'text', text: 'hi' }]],
    ['session:subagent-stream', ['rid', { type: 'text', toolUseId: 't1', text: 'hi' }]],
    ['session:subagent-message', ['rid', { toolUseId: 't1', message: assistant('m1', []) }]],
    [
      'session:subagent-message-batch',
      ['rid', { toolUseId: 't1', messages: [assistant('m1', [])] }]
    ],
    ['session:approval-request', ['rid', { requestId: 'r1', toolUseId: 't1' }]],
    ['session:task-started', ['rid', { toolUseId: 't1', taskId: 'a', taskType: 'b' }]],
    ['session:task-progress', ['rid', { toolUseId: 't1' }]],
    ['session:task-notification', ['rid', { toolUseId: 't1' }]],
    ['session:permission-mode', ['rid', 'plan']],
    ['session:config-changed', ['rid', { model: 'opus' }]],
    // The todos channel is `session:plan` — pi's explicit plan REPLACES the
    // derived `todos` field. There is no `session:todos` channel; todos are
    // otherwise reducer-DERIVED from the transcript, never carried by an event.
    ['session:plan', ['rid', [{ content: 'step', status: 'pending' }]]],
    ['session:tool-result', ['rid', { toolUseId: 't1', result: 'ok' }]],
    ['session:status-line', ['rid', { totalCostUsd: 1 }]],
    ['session:metering', ['rid', { contextWindow: null }]],
    ['session:queue-changed', ['rid', { items: [] }]],
    ['session:held-changed', ['rid', { count: 2 }]],
    ['session:result', ['rid', {}]],
    ['session:messages-retracted', ['rid', { messageIds: ['m1'] }]],
    ['session:tool-uses-retracted', ['rid', { messageId: 'm1', toolUseIds: ['t1'] }]],
    ['session:approval-dismiss', ['rid', { requestId: 'r1' }]],
    ['session:subagent-tool-result', ['rid', { toolUseId: 't1', toolResultToolUseId: 'x' }]]
  ])('%s for an unknown id is an honest no-op (no ghost session)', (channel, args) => {
    const before = emptyCanonicalState()
    const after = fold([[channel, ...(args as unknown[])]], before)
    expect(after.sessions['rid']).toBeUndefined()
    // Identity-stable too: the replica's projection is identity-diffed, so a
    // no-op that returned a fresh object would re-write every slice.
    expect(after).toBe(before)
  })

  it('session:watch-update KEEPS the bootstrap — it is the only birth event a watched session has', () => {
    const s = fold([
      [
        'session:watch-update',
        {
          routingId: 'watched',
          messages: [assistant('m1', [{ type: 'text', text: 'hi' }])],
          taskNotifications: [],
          cwd: '/repo'
        }
      ]
    ])
    expect(s.sessions['watched'].messages.map((m) => m.id)).toEqual(['m1'])
    // F2: without the cwd on the payload this entry was born with `cwd: ''`, and
    // every cwd-keyed feature (git, folder name, terminal group) missed it.
    expect(s.sessions['watched'].cwd).toBe('/repo')
  })

  it('an old-shape watch-update (no cwd) leaves the existing cwd alone', () => {
    const s = fold([
      created('watched', '/repo'),
      [
        'session:watch-update',
        { routingId: 'watched', messages: [assistant('m1', [])], taskNotifications: [] }
      ]
    ])
    expect(s.sessions['watched'].cwd).toBe('/repo')
  })

  it('is a no-op for an unclassified channel', () => {
    const before = fold([created()])
    const after = applyEvent(before, { channel: 'not:classified', args: ['rid', {}] })
    expect(after).toBe(before)
  })

  // -------------------------------------------------------------------------
  // The birth config (post-4 payload addition). Before it, EVERY client except
  // the one that issued the create — and canonical, hence every snapshot — read
  // a desktop-created session as default/claude/default and vice versa.
  // -------------------------------------------------------------------------

  it('applies the spawn config the birth event carries', () => {
    const s = fold([
      [
        'session:created',
        'rid',
        { cwd: '/repo', permissionMode: 'plan', engineId: 'pi', model: 'gpt-5-codex' }
      ]
    ])
    const session = s.sessions['rid']
    expect(session.permissionMode).toBe('plan')
    expect(session.selectedEngineId).toBe('pi')
    expect(session.selectedModel).toBe('gpt-5-codex')
    // Reasoning config rides the birth event only when the spawning client
    // announced a value; an event without them leaves `null` (= not started yet,
    // so the per-model starting effort still applies).
    expect(session.effort).toBeNull()
    expect(session.thinkingMode).toBeNull()
  })

  it('folds the effort / thinking mode a birth event announces', () => {
    const s = fold([
      ['session:created', 'rid', { cwd: '/repo', effort: 'high', thinkingMode: 'disabled' }]
    ])
    expect(s.sessions['rid'].effort).toBe('high')
    expect(s.sessions['rid'].thinkingMode).toBe('disabled')
  })

  it('a birth event carrying null CLEARS the value (key presence decides, not the value)', () => {
    const picked = fold([
      ['session:created', 'rid', { cwd: '/repo', effort: 'xhigh', thinkingMode: 'enabled' }]
    ])
    const cleared = applyEvent(picked, {
      channel: 'session:created',
      args: ['rid', { cwd: '/repo', effort: null, thinkingMode: null }],
      seq: 2
    })
    expect(cleared.sessions['rid'].effort).toBeNull()
    expect(cleared.sessions['rid'].thinkingMode).toBeNull()
  })

  it('a birth event WITHOUT picks leaves an existing pick alone (a respawn, an old client)', () => {
    const picked = fold([
      ['session:created', 'rid', { cwd: '/repo', effort: 'xhigh', thinkingMode: 'enabled' }]
    ])
    const respawned = applyEvent(picked, {
      channel: 'session:created',
      args: ['rid', { cwd: '/repo' }],
      seq: 2
    })
    expect(respawned.sessions['rid'].effort).toBe('xhigh')
    expect(respawned.sessions['rid'].thinkingMode).toBe('enabled')
  })

  it('keeps the empty-session defaults for an OLD-SHAPE birth event', () => {
    // Committed golden fixtures replay this shape, and so does catchup from a
    // host that predates the addition: the per-field fallback to `base` is what
    // makes those folds identical to what they were before.
    const s = fold([['session:created', 'rid', { cwd: '/repo' }]])
    const session = s.sessions['rid']
    expect(session.permissionMode).toBe('default')
    expect(session.selectedEngineId).toBe('claude')
    expect(session.selectedModel).toBe('default')
  })

  it('converges with the ORIGINATOR seed instead of clobbering it', () => {
    // The originating client's `createNewSession` seeds its replica through
    // `patchLocalSession` BEFORE the event arrives. Same values ⇒ idempotent
    // (assert 1); an old-shape event that announces nothing must leave the seed
    // alone rather than reset it to claude/default (assert 2).
    const seeded = fold([
      [
        'session:created',
        'rid',
        { cwd: '/repo', permissionMode: 'acceptEdits', engineId: 'opencode', model: 'zen/qwen' }
      ]
    ])
    const again = applyEvent(seeded, {
      channel: 'session:created',
      args: [
        'rid',
        { cwd: '/repo', permissionMode: 'acceptEdits', engineId: 'opencode', model: 'zen/qwen' }
      ],
      seq: 2
    })
    expect(again.sessions['rid']).toEqual(seeded.sessions['rid'])

    const oldShape = applyEvent(seeded, {
      channel: 'session:created',
      args: ['rid', { cwd: '/repo' }],
      seq: 3
    })
    expect(oldShape.sessions['rid'].permissionMode).toBe('acceptEdits')
    expect(oldShape.sessions['rid'].selectedEngineId).toBe('opencode')
    expect(oldShape.sessions['rid'].selectedModel).toBe('zen/qwen')
  })
})

// ---------------------------------------------------------------------------
// Worktree entries survive status events
//
// `status.cwd` is the SPAWN cwd for every engine (it never follows an EnterWorktree), so a
// detected entry — whose `originalCwd` IS the spawn cwd — was dropped by the very next status.
// An entry now leaves the map only through `config:sessions-changed` (ExitWorktree observed
// main-side, a worktree removal, a session delete).
// ---------------------------------------------------------------------------

describe('reducer — worktree entries and session:status', () => {
  const entry = {
    worktreePath: '/repo/.claude/worktrees/feat',
    worktreeBranch: 'worktree-feat',
    worktreeName: 'feat',
    originalCwd: '/repo',
    gitRoot: '/repo',
    originalHeadCommit: '',
    createdAt: 1,
    origin: 'detected'
  }

  it('a detected entry survives the next status whose cwd is the spawn cwd', () => {
    const s = fold(
      [
        created('rid', '/repo'),
        ['config:sessions-changed', { worktreeInfoMap: { rid: entry } }],
        ['session:status', 'rid', status({ state: 'idle', cwd: '/repo' })]
      ],
      emptyCanonicalState()
    )
    expect(s.worktreeInfoMap['rid']).toEqual(entry)
  })

  it('an entry leaves the map through config:sessions-changed, not through status', () => {
    const withEntry = fold([
      created('rid', '/repo'),
      ['config:sessions-changed', { worktreeInfoMap: { rid: entry } }]
    ])
    const after = fold(
      [
        ['session:status', 'rid', status({ state: 'running', cwd: '/repo' })],
        ['config:sessions-changed', { worktreeInfoMap: {} }]
      ],
      withEntry
    )
    expect(after.worktreeInfoMap).toEqual({})
  })
})

// ---------------------------------------------------------------------------
// F1 — explicit removal
// ---------------------------------------------------------------------------

describe('reducer — session:removed (explicit delete)', () => {
  it('drops the entry AND every id-keyed app-level row', () => {
    const before = fold([created('rid')], {
      ...emptyCanonicalState(),
      customTitles: { rid: 'My session', other: 'keep' },
      worktreeInfoMap: { rid: { worktreePath: '/wt', originalCwd: '/repo', branch: 'b' } } as never,
      sessionEngines: { rid: { engineId: 'pi' } } as never,
      recentSessionIds: ['rid', 'other'],
      pinnedSessionIds: ['rid'],
      hiddenSessions: ['rid']
    })
    const after = fold([['session:removed', 'rid']], before)
    expect(after.sessions['rid']).toBeUndefined()
    expect(after.customTitles).toEqual({ other: 'keep' })
    expect(after.worktreeInfoMap).toEqual({})
    expect(after.sessionEngines).toEqual({})
    expect(after.recentSessionIds).toEqual(['other'])
    expect(after.pinnedSessionIds).toEqual([])
    expect(after.hiddenSessions).toEqual([])
  })

  it('cleans the app-level rows of a COLD session canonical never held', () => {
    // Browsing an old session from the sidebar spawns nothing, so there is no
    // canonical entry — but there can absolutely be a title and a pin, and
    // leaving those behind is how a deleted session comes back as a dead row.
    const before: CanonicalState = {
      ...emptyCanonicalState(),
      customTitles: { cold: 'Old work' },
      pinnedSessionIds: ['cold']
    }
    const after = fold([['session:removed', 'cold']], before)
    expect(after.customTitles).toEqual({})
    expect(after.pinnedSessionIds).toEqual([])
  })

  it('is identity-stable when the id is unknown everywhere (double delete)', () => {
    const before = fold([created('rid')])
    const once = fold([['session:removed', 'rid']], before)
    const twice = fold([['session:removed', 'rid']], once)
    expect(twice).toBe(once)
  })

  it('a late engine event after a removal cannot resurrect the session (F7)', () => {
    const s = fold([
      created('rid'),
      ['session:removed', 'rid'],
      ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'late' }])],
      ['session:stream', 'rid', { type: 'text', text: 'later' }],
      ['session:permission-mode', 'rid', 'plan']
    ])
    expect(s.sessions['rid']).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// F4 — clear conversation
// ---------------------------------------------------------------------------

describe('reducer — session:conversation-cleared', () => {
  const dirty = (): CanonicalState =>
    fold([
      [
        'session:created',
        'rid',
        { cwd: '/repo', permissionMode: 'plan', engineId: 'pi', model: 'gpt-5' }
      ],
      ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'hi' }])],
      ['session:approval-request', 'rid', { requestId: 'r1', toolUseId: 't1' }],
      ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'b' }],
      [
        'session:queue-changed',
        'rid',
        { items: [{ itemId: 'q1', text: 'later', state: 'queued' }] }
      ],
      ['session:config-changed', 'rid', { effort: 'high', reasoningVariant: 'v' }]
    ])

  it('blanks the whole conversation but keeps cwd and sdkActive', () => {
    const s = fold([['session:conversation-cleared', 'rid', {}]], dirty())
    const session = s.sessions['rid']
    expect(session.messages).toEqual([])
    expect(session.pendingApprovals).toEqual([])
    expect(session.activeTasks).toEqual({})
    expect(session.queue).toEqual([])
    expect(session.todos).toEqual([])
    expect(session.statusLine).toBeNull()
    expect(session.metering).toBeNull()
    expect(session.effort).toBeNull()
    expect(session.reasoningVariant).toBeNull()
    // Preserved on purpose — clearing the CONVERSATION says nothing about the process.
    expect(session.cwd).toBe('/repo')
    expect(session.sdkActive).toBe(true)
    // An empty transcript is a COMPLETE one; otherwise the next reselect would
    // re-hydrate the cleared session from disk.
    expect(session.seeded).toBe(true)
  })

  it('carries the slash menu over rather than blanking it (R10)', () => {
    // It describes the ENGINE, not the conversation — a bare remote clear must not
    // look like the slash menu went away.
    const before = dirty()
    const seeded: CanonicalState = {
      ...before,
      sessions: {
        ...before.sessions,
        rid: {
          ...before.sessions['rid'],
          slashCommands: [{ name: '/compact' }] as never
        }
      }
    }
    const s = fold([['session:conversation-cleared', 'rid', {}]], seeded)
    expect(s.sessions['rid'].slashCommands).toEqual([{ name: '/compact' }])
  })

  it('takes the fresh-run permission mode from the event', () => {
    const s = fold(
      [['session:conversation-cleared', 'rid', { permissionMode: 'acceptEdits' }]],
      dirty()
    )
    expect(s.sessions['rid'].permissionMode).toBe('acceptEdits')
  })

  it('falls back to the default mode when the payload carries none', () => {
    const s = fold([['session:conversation-cleared', 'rid', {}]], dirty())
    expect(s.sessions['rid'].permissionMode).toBe('default')
  })

  it('is a no-op for an unknown id', () => {
    const before = emptyCanonicalState()
    expect(fold([['session:conversation-cleared', 'ghost', {}]], before)).toBe(before)
  })
})

// ---------------------------------------------------------------------------
// F6 — the directory listing is replicated, not refetched per client
// ---------------------------------------------------------------------------

describe('reducer — session:directories-changed', () => {
  const listing = [
    { cwd: '/repo', projectKey: '-repo', folderName: 'repo', sessions: [] }
  ] as unknown as CanonicalState['directories']

  it('applies the merged listing as a replace', () => {
    const s = fold([['session:directories-changed', listing]])
    expect(s.directories).toBe(listing)
  })

  it('an OLD-shape (payload-less) notify leaves the listing alone', () => {
    // Committed fixtures and any ring caught up across the upgrade carry these;
    // blanking the sidebar on one would be a regression, not a migration.
    const before = fold([['session:directories-changed', listing]])
    const after = fold([['session:directories-changed']], before)
    expect(after).toBe(before)
    expect(after.directories).toBe(listing)
  })
})

describe('reducer — transcript', () => {
  it('upserts messages by id and merges preserved blocks', () => {
    const s = fold([
      created(),
      ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'partial' }])],
      [
        'session:message',
        'rid',
        assistant('m1', [{ type: 'tool_use', toolUseId: 't1', toolName: 'Read', toolInput: {} }])
      ]
    ])
    const msg = s.sessions['rid'].messages
    expect(msg).toHaveLength(1)
    // mergeContentBlocks keeps the old text block (the update carries none).
    expect(msg[0].content.map((b) => b.type)).toEqual(['text', 'tool_use'])
  })

  it('attaches a tool_result to its tool_use, first result wins (idempotent)', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        assistant('m1', [{ type: 'tool_use', toolUseId: 't1', toolName: 'Read', toolInput: {} }])
      ],
      ['session:tool-result', 'rid', { toolUseId: 't1', result: 'first', isError: false }],
      ['session:tool-result', 'rid', { toolUseId: 't1', result: 'second', isError: false }]
    ])
    const results = s.sessions['rid'].messages[0].content.filter((b) => b.type === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ toolResult: 'first' })
  })

  /**
   * F18 — a judge's verdict is a block on the card it judged, so it attaches to
   * the assistant message holding the `tool_use` exactly as a `tool_result`
   * does. Its identity is `reviewId`, not `toolUseId`: a re-review after
   * "approve anyway" is a SECOND verdict on the same call and must append.
   */
  describe('session:tool-review', () => {
    const review = (over: Record<string, unknown> = {}) => ({
      type: 'tool_review' as const,
      toolUseId: 't1',
      reviewId: 'rv-1',
      reviewer: 'codex-auto-review' as const,
      decision: 'approved' as const,
      riskLevel: 'medium' as const,
      rationale: 'Stays inside the workspace.',
      ...over
    })
    const hostMessage = (): [string, ...unknown[]] => [
      'session:message',
      'rid',
      assistant('m1', [{ type: 'tool_use', toolUseId: 't1', toolName: 'Bash', toolInput: {} }])
    ]
    const reviews = (s: CanonicalState) =>
      s.sessions['rid'].messages.flatMap((m) => m.content.filter((b) => b.type === 'tool_review'))

    it('attaches the verdict to the message holding its tool_use', () => {
      const s = fold([
        created(),
        hostMessage(),
        ['session:tool-review', 'rid', { toolUseId: 't1', review: review() }]
      ])
      expect(reviews(s)).toEqual([review()])
    })

    it('is idempotent by reviewId — a replayed catch-up appends once', () => {
      const s = fold([
        created(),
        hostMessage(),
        ['session:tool-review', 'rid', { toolUseId: 't1', review: review() }],
        ['session:tool-review', 'rid', { toolUseId: 't1', review: review() }]
      ])
      expect(reviews(s)).toHaveLength(1)
    })

    it('appends a SECOND verdict with a different reviewId (a re-review)', () => {
      const s = fold([
        created(),
        hostMessage(),
        ['session:tool-review', 'rid', { toolUseId: 't1', review: review() }],
        [
          'session:tool-review',
          'rid',
          { toolUseId: 't1', review: review({ reviewId: 'rv-2', decision: 'denied' }) }
        ]
      ])
      expect(reviews(s).map((b) => b.reviewId)).toEqual(['rv-1', 'rv-2'])
    })

    it('is dropped when no message holds the tool_use (the producer holds)', () => {
      const s = fold([
        created(),
        ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'hi' }])],
        ['session:tool-review', 'rid', { toolUseId: 't1', review: review() }]
      ])
      expect(reviews(s)).toEqual([])
    })

    it('survives an item-scoped upsert of its host message (mergeContentBlocks)', () => {
      const s = fold([
        created(),
        hostMessage(),
        ['session:tool-review', 'rid', { toolUseId: 't1', review: review() }],
        // The same message again, as a delta re-emits it mid-turn.
        hostMessage()
      ])
      expect(reviews(s)).toEqual([review()])
    })
  })

  /**
   * A pre-ask refusal nothing judged (a deny rule, a hook, the safety checker)
   * binds exactly as a verdict does, and for the same reason — it describes a
   * call, so it belongs on that call's card. Its identity is `denialId`, the
   * emitting frame's own uuid: cli.js decides each call once and never revises
   * it, so unlike a review there is no second copy to append.
   */
  describe('session:permission-denial', () => {
    const denial = (over: Record<string, unknown> = {}) => ({
      type: 'permission_denial' as const,
      toolUseId: 't1',
      denialId: 'dn-1',
      source: 'rule' as const,
      ...over
    })
    const hostMessage = (): [string, ...unknown[]] => [
      'session:message',
      'rid',
      assistant('m1', [{ type: 'tool_use', toolUseId: 't1', toolName: 'Bash', toolInput: {} }])
    ]
    const denials = (s: CanonicalState) =>
      s.sessions['rid'].messages.flatMap((m) =>
        m.content.filter((b) => b.type === 'permission_denial')
      )

    it('attaches the denial to the message holding its tool_use', () => {
      const s = fold([
        created(),
        hostMessage(),
        ['session:permission-denial', 'rid', { toolUseId: 't1', denial: denial() }]
      ])
      expect(denials(s)).toEqual([denial()])
    })

    it('is idempotent by denialId — a replayed catch-up appends once', () => {
      const s = fold([
        created(),
        hostMessage(),
        ['session:permission-denial', 'rid', { toolUseId: 't1', denial: denial() }],
        ['session:permission-denial', 'rid', { toolUseId: 't1', denial: denial() }]
      ])
      expect(denials(s)).toHaveLength(1)
    })

    it('is dropped when no message holds the tool_use', () => {
      const s = fold([
        created(),
        ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'hi' }])],
        ['session:permission-denial', 'rid', { toolUseId: 't1', denial: denial() }]
      ])
      expect(denials(s)).toEqual([])
    })

    it('survives an item-scoped upsert of its host message (mergeContentBlocks)', () => {
      const s = fold([
        created(),
        hostMessage(),
        ['session:permission-denial', 'rid', { toolUseId: 't1', denial: denial() }],
        hostMessage()
      ])
      expect(denials(s)).toEqual([denial()])
    })

    // The two channels share one binding helper; this pins that they still
    // write DIFFERENT blocks, so a denial can never render as a judgment.
    it('coexists with a verdict on the same transcript without merging', () => {
      const s = fold([
        created(),
        hostMessage(),
        [
          'session:message',
          'rid',
          assistant('m2', [{ type: 'tool_use', toolUseId: 't2', toolName: 'Bash', toolInput: {} }])
        ],
        [
          'session:tool-review',
          'rid',
          {
            toolUseId: 't2',
            review: {
              type: 'tool_review',
              toolUseId: 't2',
              reviewId: 'rv-9',
              reviewer: 'auto-mode',
              decision: 'denied'
            }
          }
        ],
        ['session:permission-denial', 'rid', { toolUseId: 't1', denial: denial() }]
      ])
      expect(denials(s)).toEqual([denial()])
      expect(
        s.sessions['rid'].messages.flatMap((m) => m.content.filter((b) => b.type === 'tool_review'))
      ).toHaveLength(1)
    })
  })

  /**
   * A call made INSIDE a subagent lives in `subagentMessages[<Agent call id>]`,
   * and that bucket is where its card renders. A verdict or denial for it binds
   * there when the top-level transcript has no such call: tool-use ids are
   * unique, so the owning bucket is found by searching, never named by the
   * producer. Every engine benefits — opencode and pi reviews of subagent
   * calls used to be dropped here too.
   */
  describe('a decision on a call made inside a subagent', () => {
    const review = (over: Record<string, unknown> = {}) => ({
      type: 'tool_review' as const,
      toolUseId: 'sub-t1',
      reviewId: 'rv-sub',
      reviewer: 'auto-mode' as const,
      decision: 'approved' as const,
      ...over
    })
    const denial = {
      type: 'permission_denial' as const,
      toolUseId: 'sub-t1',
      denialId: 'dn-sub',
      source: 'rule' as const
    }
    const subCall = (id = 'sm1', toolUseId = 'sub-t1'): [string, ...unknown[]] => [
      'session:subagent-message',
      'rid',
      {
        toolUseId: 'agent-1',
        message: assistant(id, [{ type: 'tool_use', toolUseId, toolName: 'Bash', toolInput: {} }])
      }
    ]
    const bucket = (s: CanonicalState, owner = 'agent-1') =>
      s.sessions['rid'].subagentMessages[owner] ?? []
    const blocksOf = (s: CanonicalState, type: string, owner = 'agent-1') =>
      bucket(s, owner).flatMap((m) => m.content.filter((b) => b.type === type))

    it('binds a verdict into the bucket holding the call', () => {
      const s = fold([
        created(),
        subCall(),
        ['session:tool-review', 'rid', { toolUseId: 'sub-t1', review: review() }]
      ])
      expect(blocksOf(s, 'tool_review')).toEqual([review()])
      expect(s.sessions['rid'].messages).toEqual([])
    })

    it('binds a denial into the bucket holding the call', () => {
      const s = fold([
        created(),
        subCall(),
        ['session:permission-denial', 'rid', { toolUseId: 'sub-t1', denial }]
      ])
      expect(blocksOf(s, 'permission_denial')).toEqual([denial])
    })

    it('searches every bucket, not just the first', () => {
      const s = fold([
        created(),
        [
          'session:subagent-message',
          'rid',
          { toolUseId: 'agent-0', message: assistant('sm0', [{ type: 'text', text: 'hi' }]) }
        ],
        subCall(),
        ['session:tool-review', 'rid', { toolUseId: 'sub-t1', review: review() }]
      ])
      expect(blocksOf(s, 'tool_review', 'agent-0')).toEqual([])
      expect(blocksOf(s, 'tool_review')).toEqual([review()])
    })

    it('annotates the LATEST message in the bucket holding the call', () => {
      const s = fold([
        created(),
        subCall('sm1'),
        subCall('sm2'),
        ['session:tool-review', 'rid', { toolUseId: 'sub-t1', review: review() }]
      ])
      const [first, second] = bucket(s)
      expect(first.content.some((b) => b.type === 'tool_review')).toBe(false)
      expect(second.content.some((b) => b.type === 'tool_review')).toBe(true)
    })

    // Top-level is searched first and keeps its behaviour unchanged.
    it('prefers a top-level message holding the call over a bucket', () => {
      const s = fold([
        created(),
        subCall(),
        [
          'session:message',
          'rid',
          assistant('m1', [
            { type: 'tool_use', toolUseId: 'sub-t1', toolName: 'Bash', toolInput: {} }
          ])
        ],
        ['session:tool-review', 'rid', { toolUseId: 'sub-t1', review: review() }]
      ])
      expect(s.sessions['rid'].messages[0].content.filter((b) => b.type === 'tool_review')).toEqual(
        [review()]
      )
      expect(blocksOf(s, 'tool_review')).toEqual([])
    })

    it('is idempotent by identity inside a bucket too', () => {
      const s = fold([
        created(),
        subCall(),
        ['session:tool-review', 'rid', { toolUseId: 'sub-t1', review: review() }],
        ['session:tool-review', 'rid', { toolUseId: 'sub-t1', review: review() }],
        ['session:permission-denial', 'rid', { toolUseId: 'sub-t1', denial }],
        ['session:permission-denial', 'rid', { toolUseId: 'sub-t1', denial }]
      ])
      expect(blocksOf(s, 'tool_review')).toHaveLength(1)
      expect(blocksOf(s, 'permission_denial')).toHaveLength(1)
    })

    it('is dropped when no bucket holds the call either', () => {
      const s = fold([
        created(),
        subCall('sm1', 'other-call'),
        ['session:tool-review', 'rid', { toolUseId: 'sub-t1', review: review() }]
      ])
      expect(blocksOf(s, 'tool_review')).toEqual([])
      expect(s.sessions['rid'].messages).toEqual([])
    })

    /**
     * The subagent message is upserted again after the decision lands (a later
     * snapshot of the same message). The decision must survive it the way the
     * call's `tool_result` does: `mergeContentBlocks` carries all three as
     * auxiliary blocks, on every path that re-sends a subagent message.
     */
    it.each([
      ['session:subagent-message', subCall()],
      [
        'session:subagent-message-batch',
        [
          'session:subagent-message-batch',
          'rid',
          {
            toolUseId: 'agent-1',
            messages: [
              assistant('sm1', [
                { type: 'tool_use', toolUseId: 'sub-t1', toolName: 'Bash', toolInput: {} }
              ])
            ]
          }
        ] as [string, ...unknown[]]
      ],
      [
        'session:item-seal (untargeted, subagent owner)',
        [
          'session:item-seal',
          'rid',
          {
            ownerToolUseId: 'agent-1',
            message: assistant('sm1', [
              { type: 'tool_use', toolUseId: 'sub-t1', toolName: 'Bash', toolInput: {} }
            ])
          }
        ] as [string, ...unknown[]]
      ]
    ])('survives a re-send of its host message via %s, as the tool_result does', (_, resend) => {
      const s = fold([
        created(),
        subCall(),
        ['session:tool-review', 'rid', { toolUseId: 'sub-t1', review: review() }],
        ['session:permission-denial', 'rid', { toolUseId: 'sub-t1', denial }],
        [
          'session:subagent-tool-result',
          'rid',
          { toolUseId: 'agent-1', toolResultToolUseId: 'sub-t1', result: 'ok', isError: false }
        ],
        resend
      ])
      expect(bucket(s)).toHaveLength(1)
      expect(blocksOf(s, 'tool_result')).toHaveLength(1)
      expect(blocksOf(s, 'tool_review')).toEqual([review()])
      expect(blocksOf(s, 'permission_denial')).toEqual([denial])
    })
  })

  /**
   * A tool call cut off mid-stream (an output-limit cut, an interrupt): its
   * scaffold was published, the final seal's merge kept it, and it will never
   * run. The retraction removes it and anything keyed to it — and nothing else.
   */
  describe('session:tool-uses-retracted', () => {
    const cut = { type: 'tool_use' as const, toolUseId: 't-cut', toolName: 'Write', toolInput: {} }
    const kept = { type: 'tool_use' as const, toolUseId: 't-ok', toolName: 'Read', toolInput: {} }
    const aux: ChatMessage['content'] = [
      { type: 'tool_result', toolUseId: 't-cut', toolResult: 'x' },
      {
        type: 'tool_review',
        toolUseId: 't-cut',
        reviewId: 'rv',
        reviewer: 'auto-mode',
        decision: 'approved'
      },
      { type: 'permission_denial', toolUseId: 't-cut', denialId: 'dn', source: 'rule' },
      { type: 'tool_result', toolUseId: 't-ok', toolResult: 'fine' }
    ]
    const retracted = (owner?: string): [string, ...unknown[]] => [
      'session:tool-uses-retracted',
      'rid',
      { messageId: 'm1', toolUseIds: ['t-cut'], ...(owner ? { ownerToolUseId: owner } : {}) }
    ]

    it('removes the call and its keyed blocks from the root transcript', () => {
      const s = fold([
        created(),
        [
          'session:message',
          'rid',
          assistant('m1', [{ type: 'thinking', text: 'hm' }, kept, cut, ...aux])
        ],
        retracted()
      ])
      expect(s.sessions['rid'].messages[0].content).toEqual([
        { type: 'thinking', text: 'hm' },
        kept,
        { type: 'tool_result', toolUseId: 't-ok', toolResult: 'fine' }
      ])
    })

    it('removes it from the owner bucket, leaving the root alone', () => {
      const s = fold([
        created(),
        ['session:message', 'rid', assistant('m1', [cut])],
        [
          'session:subagent-message',
          'rid',
          { toolUseId: 'agent-1', message: assistant('m1', [{ type: 'text', text: 'a' }, cut]) }
        ],
        retracted('agent-1')
      ])
      expect(s.sessions['rid'].subagentMessages['agent-1'][0].content).toEqual([
        { type: 'text', text: 'a' }
      ])
      expect(s.sessions['rid'].messages[0].content).toEqual([cut])
    })

    it('drops a message the retraction leaves empty', () => {
      const s = fold([
        created(),
        ['session:message', 'rid', assistant('m0', [{ type: 'text', text: 'before' }])],
        ['session:message', 'rid', assistant('m1', [cut])],
        [
          'session:subagent-message',
          'rid',
          { toolUseId: 'agent-1', message: assistant('m1', [cut, aux[0]]) }
        ],
        retracted(),
        retracted('agent-1')
      ])
      expect(s.sessions['rid'].messages.map((m) => m.id)).toEqual(['m0'])
      expect(s.sessions['rid'].subagentMessages['agent-1']).toEqual([])
    })

    it('is an identity-stable no-op on replay, and for an unknown message or owner', () => {
      const once = fold([
        created(),
        ['session:message', 'rid', assistant('m1', [kept, cut])],
        retracted()
      ])
      expect(
        applyEvent(once, {
          channel: 'session:tool-uses-retracted',
          args: retracted().slice(1),
          seq: 9
        })
      ).toBe(once)
      expect(
        applyEvent(once, {
          channel: 'session:tool-uses-retracted',
          args: ['rid', { messageId: 'nope', toolUseIds: ['t-ok'] }],
          seq: 9
        })
      ).toBe(once)
      expect(
        applyEvent(once, {
          channel: 'session:tool-uses-retracted',
          args: retracted('ghost').slice(1),
          seq: 9
        })
      ).toBe(once)
    })

    it('retires an item stream at or after the removed slot, keeping earlier ones', () => {
      const text = (t: string) => ({ type: 'text' as const, text: t })
      const open = (blockIndex: number): [string, ...unknown[]] => [
        'session:item-open',
        'rid',
        {
          target: { messageId: 'm1', blockIndex, kind: 'text' },
          message: assistant('m1', [text('a'), cut, text('b')])
        }
      ]
      const s = fold([created(), open(0), open(2), retracted()])
      expect(Object.values(s.sessions['rid'].itemStreams).map((i) => i.target.blockIndex)).toEqual([
        0
      ])
      expect(s.sessions['rid'].messages[0].content).toEqual([text('a'), text('b')])
    })
  })

  it('retracts messages by id', () => {
    const s = fold([
      created(),
      ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'a' }])],
      ['session:message', 'rid', assistant('m2', [{ type: 'text', text: 'b' }])],
      ['session:messages-retracted', 'rid', { messageIds: ['m1'] }]
    ])
    expect(s.sessions['rid'].messages.map((m) => m.id)).toEqual(['m2'])
  })

  describe("a dispatched agent's retraction (ownerToolUseId)", () => {
    const say = (id: string): ChatMessage => assistant(id, [{ type: 'text', text: id }])
    const open = (messageId: string, owner?: string): [string, ...unknown[]] => [
      'session:item-open',
      'rid',
      {
        target: {
          messageId,
          blockIndex: 0,
          kind: 'text',
          ...(owner ? { ownerToolUseId: owner } : {})
        },
        message: say(messageId)
      }
    ]
    const streams = (s: ReturnType<typeof fold>): string[] =>
      Object.values(s.sessions['rid'].itemStreams)
        .map((i) => `${i.target.ownerToolUseId ?? 'root'}:${i.target.messageId}`)
        .sort()
    const sub = (owner: string, id: string): [string, ...unknown[]] => [
      'session:subagent-message',
      'rid',
      { toolUseId: owner, message: say(id) }
    ]

    it("removes the named messages and streams from that card only, never the session's own", () => {
      const s = fold([
        created(),
        ['session:message', 'rid', say('refused')],
        sub('card', 'refused'),
        sub('card', 'kept'),
        sub('other', 'refused'),
        open('root-live'),
        open('refused-live', 'card'),
        open('card-live', 'card'),
        open('refused-live', 'other'),
        [
          'session:messages-retracted',
          'rid',
          { messageIds: ['refused', 'refused-live'], ownerToolUseId: 'card' }
        ]
      ])
      const session = s.sessions['rid']
      expect(session.subagentMessages['card'].map((m) => m.id)).toEqual(['kept', 'card-live'])
      expect(session.subagentMessages['other'].map((m) => m.id)).toEqual([
        'refused',
        'refused-live'
      ])
      expect(session.messages.map((m) => m.id)).toEqual(['refused', 'root-live'])
      expect(streams(s)).toEqual(['card:card-live', 'other:refused-live', 'root:root-live'])
    })

    // Unlike the session's own retraction, where an empty list clears every stream: the card's
    // other live streams (the target's own agents) must keep streaming.
    it('with no ids, takes nothing back', () => {
      const before = fold([
        created(),
        open('root-live'),
        open('card-live', 'card'),
        open('other-live', 'other')
      ])
      const after = fold(
        [['session:messages-retracted', 'rid', { messageIds: [], ownerToolUseId: 'card' }]],
        before
      )
      expect(after).toBe(before)
      expect(streams(after)).toEqual(['card:card-live', 'other:other-live', 'root:root-live'])
    })
  })

  it('mints a DETERMINISTIC id for a user message (the payload carries none)', () => {
    // Recorded divergence: `session:user-message` has no id/timestamp on the wire,
    // so the renderer mints `msg-<uuid>`/Date.now() and core mints `user-<seq>`/0.
    // 4b requires the id to move into the event; until then the comparator masks it.
    const a = fold([created(), ['session:user-message', 'rid', { prompt: 'hello' }]])
    const b = fold([created(), ['session:user-message', 'rid', { prompt: 'hello' }]])
    expect(a.sessions['rid'].messages[0].id).toBe('user-2')
    expect(a.sessions['rid'].messages[0].id).toBe(b.sessions['rid'].messages[0].id)
    expect(a.sessions['rid'].messages[0].timestamp).toBe(0)
  })
})

describe('reducer — event-carried identity (phase 4b)', () => {
  it('takes the user message id + timestamp from the payload', () => {
    // `sendPrompt` mints them now, so every replica agrees on the id. Before 4b
    // each client invented its own and a resync renumbered the transcript.
    const s = fold([
      created(),
      ['session:user-message', 'rid', { id: 'msg-abc', timestamp: 1_700_000_000_000, prompt: 'hi' }]
    ])
    const msg = s.sessions['rid'].messages[0]
    expect(msg.id).toBe('msg-abc')
    expect(msg.timestamp).toBe(1_700_000_000_000)
  })

  it('falls back to user-<seq>/0 for an old-shape payload (fixture-pinned)', () => {
    // The committed golden fixtures replay the pre-4b shape, and so does any
    // client mid-upgrade. Positional, so it stays deterministic on replay.
    const s = fold([created(), ['session:user-message', 'rid', { prompt: 'hi' }]])
    expect(s.sessions['rid'].messages[0]).toMatchObject({ id: 'user-2', timestamp: 0 })
  })

  it('is idempotent under a catchup overlap — the same id lands once', () => {
    // Two deliveries of ONE send (a rewound watermark after sync-full) must not
    // duplicate the turn. With client-minted ids this was impossible to detect.
    let s = fold([created()])
    const event = {
      channel: 'session:user-message',
      args: ['rid', { id: 'msg-abc', timestamp: 5, prompt: 'hi' }]
    }
    s = applyEvent(s, { ...event, seq: 2 })
    const ids = () => s.sessions['rid'].messages.map((m) => m.id)
    expect(ids()).toEqual(['msg-abc'])
    // NOTE: the reducer APPENDS user messages, so replay-safety here comes from
    // the client's cursor (`sync-client` drops seq <= lastSeq), not from an
    // upsert. Pinned so a future change to either side is a deliberate one.
    s = applyEvent(s, { ...event, seq: 2 })
    expect(ids()).toEqual(['msg-abc', 'msg-abc'])
  })
})

describe('reducer — reliable thinking duration', () => {
  it('moves thinkingDurationMs onto the sealed block and drops the field', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        {
          ...assistant('m1', [
            { type: 'thinking', text: 'weighing' },
            { type: 'text', text: 'answer' }
          ]),
          thinkingDurationMs: 4200
        }
      ]
    ])
    const msg = s.sessions['rid'].messages[0]
    const block = msg.content.find((b) => b.type === 'thinking')
    expect(block?.type === 'thinking' ? block.durationMs : null).toBe(4200)
    // The hint is transient: canonical must not carry a duplicate of it, or the
    // snapshot would ship a field with no meaning at rest.
    expect('thinkingDurationMs' in msg).toBe(false)
  })

  it('stamps a thinking block that arrived in an EARLIER frame of the same message', () => {
    // The streaming shape: [thinking] lands first, the sealing text lands in a
    // later frame of the same message id, and the merge is what brings them
    // together. The renderer stamps over the merged content; so does this.
    const s = fold([
      created(),
      ['session:message', 'rid', assistant('m1', [{ type: 'thinking', text: 'weighing' }])],
      [
        'session:message',
        'rid',
        { ...assistant('m1', [{ type: 'text', text: 'answer' }]), thinkingDurationMs: 1500 }
      ]
    ])
    const block = s.sessions['rid'].messages[0].content.find((b) => b.type === 'thinking')
    expect(block?.type === 'thinking' ? block.durationMs : null).toBe(1500)
  })

  it('leaves an already-stamped block alone and never invents a duration', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        {
          ...assistant('m1', [{ type: 'thinking', text: 'a', durationMs: 111 }]),
          thinkingDurationMs: 999
        }
      ],
      // No hint at all ⇒ no durationMs, which is exactly the pre-4b behavior for
      // an engine that does not time its spans.
      ['session:message', 'rid', assistant('m2', [{ type: 'thinking', text: 'b' }])]
    ])
    const first = s.sessions['rid'].messages[0].content[0]
    const second = s.sessions['rid'].messages[1].content[0]
    expect(first.type === 'thinking' ? first.durationMs : null).toBe(111)
    expect(second.type === 'thinking' ? second.durationMs : undefined).toBeUndefined()
  })
})

describe('reducer — approvals (ADR-038: event-driven ONLY)', () => {
  it('adds and dismisses by requestId', () => {
    const s = fold([
      created(),
      ['session:approval-request', 'rid', { requestId: 'r1', toolName: 'Bash' }],
      ['session:approval-request', 'rid', { requestId: 'r2', toolName: 'Edit' }],
      ['session:approval-dismiss', 'rid', { requestId: 'r1' }]
    ])
    expect(s.sessions['rid'].pendingApprovals.map((a) => a.requestId)).toEqual(['r2'])
  })

  it('does NOT clear approvals on the running→idle edge', () => {
    // A background subagent's can_use_tool request outlives the parent turn; the
    // 4003c19 regression was exactly this inference.
    const s = fold([
      created(),
      ['session:approval-request', 'rid', { requestId: 'r1', toolName: 'Bash' }],
      ['session:status', 'rid', status({ state: 'idle' })],
      ['session:result', 'rid', {}]
    ])
    expect(s.sessions['rid'].pendingApprovals.map((a) => a.requestId)).toEqual(['r1'])
  })

  it('clears approvals on `disconnected` (ADR-045) and marks the engine gone', () => {
    const s = fold([
      created(),
      ['session:approval-request', 'rid', { requestId: 'r1', toolName: 'Bash' }],
      ['session:status', 'rid', status({ state: 'disconnected' })]
    ])
    expect(s.sessions['rid'].pendingApprovals).toEqual([])
    expect(s.sessions['rid'].sdkActive).toBe(false)
    // Reported as idle, exactly as every client does today.
    expect(s.sessions['rid'].status.state).toBe('idle')
  })

  it('a tool_result retires the approval for that tool_use', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        assistant('m1', [{ type: 'tool_use', toolUseId: 't1', toolName: 'Bash', toolInput: {} }])
      ],
      ['session:approval-request', 'rid', { requestId: 'r1', toolUseId: 't1', toolName: 'Bash' }],
      ['session:tool-result', 'rid', { toolUseId: 't1', result: 'ok', isError: false }]
    ])
    expect(s.sessions['rid'].pendingApprovals).toEqual([])
  })
})

describe('reducer — queue of record (ADR-053)', () => {
  it('replaces the pending list wholesale and keeps only `queued` items', () => {
    const s = fold([
      created(),
      ['session:queue-changed', 'rid', { items: [{ itemId: 'i1', text: 'a', state: 'queued' }] }],
      [
        'session:queue-changed',
        'rid',
        {
          items: [
            { itemId: 'i1', text: 'a', state: 'queued' },
            { itemId: 'i2', text: 'b', state: 'queued' }
          ]
        }
      ],
      [
        'session:queue-changed',
        'rid',
        {
          items: [
            { itemId: 'i1', text: 'a', state: 'consumed' },
            { itemId: 'i2', text: 'b', state: 'queued' }
          ]
        }
      ]
    ])
    expect(s.sessions['rid'].queue.map((i) => i.itemId)).toEqual(['i2'])
    // A consumed item becomes a transcript message keyed on its ITEM id, so a
    // re-delivered broadcast or a resync can never append the same steer twice.
    expect(s.sessions['rid'].messages.map((m) => m.id)).toEqual(['steer-i1'])
  })

  it('take-back removes items without painting them into the transcript', () => {
    const s = fold([
      created(),
      [
        'session:queue-changed',
        'rid',
        {
          items: [
            { itemId: 'i1', text: 'a', state: 'queued' },
            { itemId: 'i2', text: 'b', state: 'queued' }
          ]
        }
      ],
      [
        'session:queue-changed',
        'rid',
        {
          items: [
            { itemId: 'i1', text: 'a', state: 'recalled' },
            { itemId: 'i2', text: 'b', state: 'consumed' }
          ]
        }
      ]
    ])
    // The honest race outcome: one taken back, one already consumed.
    expect(s.sessions['rid'].queue).toEqual([])
    expect(s.sessions['rid'].messages.map((m) => m.id)).toEqual(['steer-i2'])
  })

  it('re-applying the same broadcast is idempotent', () => {
    const items = [{ itemId: 'i1', text: 'a', state: 'consumed' }]
    const s = fold([
      created(),
      ['session:queue-changed', 'rid', { items }],
      ['session:queue-changed', 'rid', { items }]
    ])
    expect(s.sessions['rid'].messages.map((m) => m.id)).toEqual(['steer-i1'])
  })
})

describe('reducer — per-session config (item 6)', () => {
  it('applies a PARTIAL patch as a per-field replace', () => {
    const s = fold([
      created(),
      ['session:config-changed', 'rid', { model: 'sonnet', effort: 'high' }],
      ['session:config-changed', 'rid', { effort: 'low' }]
    ])
    expect(s.sessions['rid'].selectedModel).toBe('sonnet')
    expect(s.sessions['rid'].effort).toBe('low')
    // An absent key leaves the field alone — that is what "partial" means.
    // (`null`, not `''`: an unset config field is null on the wire.)
    expect(s.sessions['rid'].thinkingMode).toBe(null)
  })

  it('carries an explicit null (a model change invalidating the variant)', () => {
    const s = fold([
      created(),
      ['session:config-changed', 'rid', { reasoningVariant: 'v2' }],
      ['session:config-changed', 'rid', { model: 'opus', reasoningVariant: null }]
    ])
    expect(s.sessions['rid'].reasoningVariant).toBe(null)
  })

  it('permission-mode replaces', () => {
    const s = fold([created(), ['session:permission-mode', 'rid', 'plan']])
    expect(s.sessions['rid'].permissionMode).toBe('plan')
  })
})

describe('reducer — cost + metering REPLACE, never accumulate (invariant 6)', () => {
  const line = (cost: number | null): StatusLineData =>
    ({ totalCostUsd: cost, model: 'sonnet' }) as unknown as StatusLineData

  it('carries a NULL (unpriced) cost through unchanged — null is not 0', () => {
    // An engine that cannot price a turn reports null, and every replica has to
    // keep telling "unknown" apart from "known to be free". A reducer that
    // coerced (`?? 0`) would launder the former into the latter on every hop.
    const s = fold([
      created(),
      ['session:status', 'rid', status({ engineId: 'pi', totalCostUsd: null })],
      ['session:status-line', 'rid', line(null)]
    ])
    expect(s.sessions['rid'].status.totalCostUsd).toBeNull()
    expect(s.sessions['rid'].statusLine?.totalCostUsd).toBeNull()

    // …and survives the snapshot a remote/web client hydrates from.
    const restored = fromSnapshot(toSnapshot(s, 3))
    expect(restored.sessions['rid'].status.totalCostUsd).toBeNull()
    expect(restored.sessions['rid'].statusLine?.totalCostUsd).toBeNull()
  })

  it('a KNOWN zero cost stays 0, never collapsing into null', () => {
    const s = fold([created(), ['session:status-line', 'rid', line(0)]])
    expect(s.sessions['rid'].statusLine?.totalCostUsd).toBe(0)
  })

  it('a status-line sequence ends at the LAST value, not the sum', () => {
    // Engine cost fields are cumulative-per-process snapshots (see
    // reference: result cost fields are cumulative). Accumulating would report
    // 0.10+0.25+0.40 = 0.75 for a turn that actually cost 0.40.
    const s = fold([
      created(),
      ['session:status-line', 'rid', line(0.1)],
      ['session:status-line', 'rid', line(0.25)],
      ['session:status-line', 'rid', line(0.4)]
    ])
    expect(s.sessions['rid'].statusLine).toEqual(line(0.4))
  })

  it('a --resume RESET (cost going back down) is honoured, not clamped', () => {
    const s = fold([
      created(),
      ['session:status-line', 'rid', line(5)],
      // New process after --resume: the engine's counter starts over.
      ['session:status-line', 'rid', line(0.02)]
    ])
    expect((s.sessions['rid'].statusLine as unknown as { totalCostUsd: number }).totalCostUsd).toBe(
      0.02
    )
  })

  it('metering replaces and reaches the snapshot (item 8)', () => {
    const metering = (total: number) =>
      ({
        engineId: 'claude',
        tokens: { input: 1, output: 1, cacheWrite: 0, cacheRead: 0, total },
        equivalentCostUsd: null,
        contextWindow: { used: total, size: 200000 }
      }) as never
    const s = fold([
      created(),
      ['session:metering', 'rid', metering(100)],
      ['session:metering', 'rid', metering(250)]
    ])
    expect(s.sessions['rid'].metering).toEqual(metering(250))
    expect(toSnapshot(s, 9).sessions['rid'].metering).toEqual(metering(250))
  })
})

describe('reducer — derived todos / sentFiles (ratified §2)', () => {
  const todoWrite = (todos: Array<{ content: string; status: string }>): ChatMessage =>
    assistant('m-todo', [
      {
        type: 'tool_use',
        toolUseId: 't-todo',
        toolName: 'TodoWrite',
        toolInput: { todos: todos.map((t) => ({ ...t, activeForm: t.content })) }
      }
    ])

  it('derives todos on message-apply, without any client help', () => {
    const s = fold([
      created(),
      ['session:message', 'rid', todoWrite([{ content: 'step 1', status: 'pending' }])]
    ])
    expect(s.sessions['rid'].todos).toEqual([
      { content: 'step 1', status: 'pending', activeForm: 'step 1' }
    ])
  })

  it('dismisses an all-completed list at the turn boundary', () => {
    const s = fold([
      created(),
      ['session:message', 'rid', todoWrite([{ content: 'step 1', status: 'completed' }])],
      ['session:result', 'rid', {}]
    ])
    expect(s.sessions['rid'].todos).toEqual([])
  })

  it('keeps a partially-completed list at the turn boundary', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        todoWrite([
          { content: 'a', status: 'completed' },
          { content: 'b', status: 'pending' }
        ])
      ],
      ['session:result', 'rid', {}]
    ])
    expect(s.sessions['rid'].todos.map((t) => t.content)).toEqual(['a', 'b'])
  })

  it('derives sentFiles and NEVER clears them on turn end', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        assistant('m-file', [
          {
            type: 'tool_use',
            toolUseId: 't-f',
            toolName: 'SendUserFile',
            toolInput: { files: ['/repo/out.png'], display: 'render' }
          }
        ])
      ],
      ['session:result', 'rid', {}]
    ])
    expect(s.sessions['rid'].sentFiles).toEqual([
      { path: '/repo/out.png', display: 'render', toolUseId: 't-f' }
    ])
  })

  it('an explicit session:plan replaces the derived list', () => {
    const s = fold([
      created(),
      ['session:plan', 'rid', [{ content: 'from plan', status: 'pending', activeForm: 'doing' }]]
    ])
    expect(s.sessions['rid'].todos.map((t) => t.content)).toEqual(['from plan'])
  })
})

describe('reducer — derived-field tripwire (invariant 8)', () => {
  it('reports nothing for a normally-folded state', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        assistant('m-todo', [
          {
            type: 'tool_use',
            toolUseId: 't',
            toolName: 'TodoWrite',
            toolInput: { todos: [{ content: 'x', status: 'pending', activeForm: 'x' }] }
          }
        ])
      ]
    ])
    expect(checkDerivedFields(s)).toEqual([])
  })

  it('catches a carried value that disagrees with a fresh derivation', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        assistant('m-todo', [
          {
            type: 'tool_use',
            toolUseId: 't',
            toolName: 'TodoWrite',
            toolInput: { todos: [{ content: 'x', status: 'pending', activeForm: 'x' }] }
          }
        ])
      ]
    ])
    // Simulate a snapshot whose carried todos were computed by a DIFFERENT
    // interpretation — the exact failure mode a shared reducer exists to kill.
    const tampered: CanonicalState = {
      ...s,
      sessions: { rid: { ...s.sessions['rid'], todos: [] } }
    }
    const drift = checkDerivedFields(tampered)
    expect(drift.map((d) => d.field)).toEqual(['todos'])
  })

  it('does not flag the turn-boundary dismissal as drift', () => {
    const s = fold([
      created(),
      [
        'session:message',
        'rid',
        assistant('m-todo', [
          {
            type: 'tool_use',
            toolUseId: 't',
            toolName: 'TodoWrite',
            toolInput: { todos: [{ content: 'x', status: 'completed', activeForm: 'x' }] }
          }
        ])
      ],
      ['session:result', 'rid', {}]
    ])
    expect(s.sessions['rid'].todos).toEqual([])
    expect(checkDerivedFields(s)).toEqual([])
  })

  it('skips sessions core has not finished seeding', () => {
    const s = fold([['session:created', 'rid', { cwd: '/x', resumeSessionId: 'uuid' }]])
    expect(s.sessions['rid'].seeded).toBe(false)
    expect(checkDerivedFields(s)).toEqual([])
  })
})

describe('reducer — status-driven rekey (invariant 7)', () => {
  it('moves the session entry and every id-keyed app map', () => {
    let s = fold([created('temp-1')])
    s = {
      ...s,
      activeSessionId: 'temp-1',
      recentSessionIds: ['temp-1'],
      customTitles: { 'temp-1': 'T' }
    }
    s = applyEvent(s, {
      channel: 'session:status',
      args: ['temp-1', status({ sessionId: 'uuid-9' })],
      seq: 2
    })
    expect(Object.keys(s.sessions)).toEqual(['uuid-9'])
    expect(s.sessions['uuid-9'].routingId).toBe('uuid-9')
    expect(s.activeSessionId).toBe('uuid-9')
    expect(s.recentSessionIds).toEqual(['uuid-9'])
    expect(s.customTitles).toEqual({ 'uuid-9': 'T' })
  })

  it('rekeyTargetFor is null when there is nothing to move', () => {
    const empty = emptyCanonicalState()
    expect(rekeyTargetFor(empty, 'temp-1', status({ sessionId: 'uuid-9' }))).toBe(null)
    const s = fold([created('temp-1')])
    expect(rekeyTargetFor(s, 'temp-1', status({ sessionId: null }))).toBe(null)
    expect(rekeyTargetFor(s, 'temp-1', status({ sessionId: 'temp-1' }))).toBe(null)
    expect(rekeyTargetFor(s, 'temp-1', status({ sessionId: 'uuid-9' }))).toBe('uuid-9')
  })

  it('carries the post-rekey session forward for later events', () => {
    let s = fold([created('temp-1')])
    s = applyEvent(s, {
      channel: 'session:status',
      args: ['temp-1', status({ sessionId: 'uuid-9' })],
      seq: 2
    })
    s = applyEvent(s, { channel: 'session:permission-mode', args: ['uuid-9', 'plan'], seq: 3 })
    expect(s.sessions['uuid-9'].permissionMode).toBe('plan')
    expect(s.sessions['temp-1']).toBeUndefined()
  })
})

describe('reducer — watched sessions', () => {
  it('replaces the transcript, re-derives, and marks the session seeded', () => {
    const s = fold([
      ['session:created', 'rid', { cwd: '/x', resumeSessionId: 'uuid' }],
      [
        'session:watch-update',
        {
          routingId: 'rid',
          messages: [
            assistant('w1', [
              {
                type: 'tool_use',
                toolUseId: 't',
                toolName: 'TodoWrite',
                toolInput: { todos: [{ content: 'watched', status: 'pending', activeForm: 'w' }] }
              }
            ])
          ],
          taskNotifications: []
        }
      ]
    ])
    expect(s.sessions['rid'].messages.map((m) => m.id)).toEqual(['w1'])
    expect(s.sessions['rid'].todos.map((t) => t.content)).toEqual(['watched'])
    expect(s.sessions['rid'].seeded).toBe(true)
  })

  /**
   * The S4 shape: a notify. The branch keeps the bootstrap (nothing else
   * introduces a watched session) and stops writing content — which the WATCHER
   * has already seeded into canonical, and every client refetches.
   */
  it('a NOTIFY-shaped update bootstraps with its cwd and touches no content', () => {
    const s = fold([
      [
        'session:watch-update',
        { routingId: 'watched', sessionId: 'uuid-w', projectKey: '-repo', cwd: '/repo' }
      ]
    ])
    expect(s.sessions['watched'].cwd).toBe('/repo')
    expect(s.sessions['watched'].messages).toEqual([])
    // NOT seeded: the content is somebody else's job now, so claiming otherwise
    // would tell a client its empty transcript is complete.
    expect(s.sessions['watched'].seeded).toBe(false)
  })

  it('a notify never blanks a transcript a seed or the events already filled', () => {
    let s = fold([
      created('watched', '/repo'),
      ['session:message', 'watched', assistant('m1', [{ type: 'text', text: 'kept' }])]
    ])
    s = applyEvent(s, {
      channel: 'session:watch-update',
      args: [{ routingId: 'watched', sessionId: 'uuid-w', projectKey: '-repo', cwd: '/repo' }],
      seq: 9
    })
    expect(s.sessions['watched'].messages.map((m) => m.id)).toEqual(['m1'])
  })

  it('a repeat notify for a known session is identity-stable (nothing re-projects)', () => {
    const before = fold([
      created('watched', '/repo'),
      [
        'session:watch-update',
        { routingId: 'watched', sessionId: 'uuid-w', projectKey: '-repo', cwd: '/repo' }
      ]
    ])
    const after = applyEvent(before, {
      channel: 'session:watch-update',
      args: [{ routingId: 'watched', sessionId: 'uuid-w', projectKey: '-repo', cwd: '/repo' }],
      seq: 9
    })
    expect(after).toBe(before)
  })

  it('dismisses a completed watched list (watched sessions get no session:result)', () => {
    const s = fold([
      created(),
      [
        'session:watch-update',
        {
          routingId: 'rid',
          messages: [
            assistant('w1', [
              {
                type: 'tool_use',
                toolUseId: 't',
                toolName: 'TodoWrite',
                toolInput: { todos: [{ content: 'done', status: 'completed', activeForm: 'd' }] }
              }
            ])
          ],
          taskNotifications: []
        }
      ]
    ])
    expect(s.sessions['rid'].todos).toEqual([])
  })
})

describe('reducer — app-level config', () => {
  it('config:claude-auto-mode-changed sets autoModeDisabledBySettings', () => {
    const s = applyEvent(emptyCanonicalState(), {
      channel: 'config:claude-auto-mode-changed',
      args: [true]
    })
    expect(s.autoModeDisabledBySettings).toBe(true)
    const off = applyEvent(s, { channel: 'config:claude-auto-mode-changed', args: [false] })
    expect(off.autoModeDisabledBySettings).toBe(false)
  })

  it('config:claude-auto-mode-changed ignores a non-boolean and returns the same object when unchanged', () => {
    const s = applyEvent(emptyCanonicalState(), {
      channel: 'config:claude-auto-mode-changed',
      args: [true]
    })
    for (const bad of ['true', 1, null, undefined, {}]) {
      expect(
        applyEvent(s, { channel: 'config:claude-auto-mode-changed', args: [bad as never] })
      ).toBe(s)
    }
    expect(applyEvent(s, { channel: 'config:claude-auto-mode-changed', args: [true] })).toBe(s)
  })

  it('config:claude-sandbox-changed replaces claudeSandbox', () => {
    const next = { settings: { ...DEFAULT_SANDBOX, enabled: true }, supported: false }
    const s = applyEvent(emptyCanonicalState(), {
      channel: 'config:claude-sandbox-changed',
      args: [next]
    })
    expect(s.claudeSandbox).toEqual(next)
    const back = applyEvent(s, {
      channel: 'config:claude-sandbox-changed',
      args: [{ settings: DEFAULT_SANDBOX, supported: true }]
    })
    expect(back.claudeSandbox).toEqual({ settings: DEFAULT_SANDBOX, supported: true })
  })

  it('config:claude-sandbox-changed ignores a malformed payload and returns the same object when deeply equal', () => {
    const s = applyEvent(emptyCanonicalState(), {
      channel: 'config:claude-sandbox-changed',
      args: [{ settings: { ...DEFAULT_SANDBOX, enabled: true }, supported: true }]
    })
    for (const bad of [null, undefined, 'x', {}, { settings: {} }, { supported: true }]) {
      expect(
        applyEvent(s, { channel: 'config:claude-sandbox-changed', args: [bad as never] })
      ).toBe(s)
    }
    // A fresh object with the same content: no change for the replica's identity diff.
    const copy = JSON.parse(JSON.stringify(s.claudeSandbox))
    expect(applyEvent(s, { channel: 'config:claude-sandbox-changed', args: [copy] })).toBe(s)
  })

  it('config:sessions-changed honours per-key PRESENCE (H15)', () => {
    // The on-disk sessions.json strips sessionEngines (it lives in the DB), so a
    // missing key must mean "leave it alone" — `?? {}` would zero the map on every
    // external file-watcher sync.
    let s = emptyCanonicalState()
    s = { ...s, sessionEngines: { a: { engineId: 'claude' } } }
    s = applyEvent(s, {
      channel: 'config:sessions-changed',
      args: [{ recentSessions: ['a'], pinnedSessions: [] }]
    })
    expect(s.sessionEngines).toEqual({ a: { engineId: 'claude' } })
    expect(s.recentSessionIds).toEqual(['a'])

    s = applyEvent(s, { channel: 'config:sessions-changed', args: [{ sessionEngines: {} }] })
    expect(s.sessionEngines).toEqual({})
  })

  it('slash commands are per session: two sessions, two lists, no bleed', () => {
    const s = fold([
      created('a'),
      created('b'),
      ['session:slash-commands', 'a', [{ name: '/foo' }]],
      ['session:slash-commands', 'b', [{ name: '/bar', description: 'pi one' }]],
      ['session:slash-commands', 'a', [{ name: '/foo' }, { name: '/baz' }]]
    ])
    const snap = toSnapshot(s, 1)
    expect(snap.sessions['a'].slashCommands).toEqual([{ name: '/foo' }, { name: '/baz' }])
    expect(snap.sessions['b'].slashCommands).toEqual([{ name: '/bar', description: 'pi one' }])
    expect(fromSnapshot(snap).sessions['b'].slashCommands).toEqual(snap.sessions['b'].slashCommands)
  })

  it('a slash-commands event for an unknown session changes nothing', () => {
    const before = fold([created('a')])
    const after = applyEvent(before, {
      channel: 'session:slash-commands',
      args: ['ghost', [{ name: '/x' }]],
      seq: 99
    })
    expect(after).toBe(before)
  })
})

describe('snapshot restore — fromSnapshot (phase 4b)', () => {
  it('round-trips canonical state through the wire shape', () => {
    const live = fold([
      created(),
      ['session:user-message', 'rid', { id: 'msg-1', timestamp: 9, prompt: 'hi' }],
      ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'yo' }])],
      [
        'session:queue-changed',
        'rid',
        { items: [{ itemId: 'i1', text: 'later', state: 'queued' }] }
      ],
      ['session:metering', 'rid', { tokens: { total: 3 } } as never],
      ['session:config-changed', 'rid', { model: 'opus', effort: 'high' }],
      ['session:slash-commands', 'rid', [{ name: '/foo' }]],
      ['config:settings-changed', { theme: 'monokai' }]
    ])
    const restored = fromSnapshot(toSnapshot(live, 42))
    // `seeded` is bookkeeping the comparison ignores (a live session here is
    // seeded, so it restores as such). Everything else must match exactly.
    const strip = (s: CanonicalState): unknown => ({
      ...s,
      sessions: Object.fromEntries(
        Object.entries(s.sessions).map(([id, session]) => {
          const { seeded: _seeded, ...rest } = session
          return [id, rest]
        })
      )
    })
    expect(strip(restored)).toEqual(strip(live))
    for (const session of [
      live.sessions.rid,
      restored.sessions.rid,
      toSnapshot(live, 42).sessions.rid
    ]) {
      expect(session).not.toHaveProperty('streamingText')
      expect(session).not.toHaveProperty('streamingThinking')
      expect(session).not.toHaveProperty('subagentStreamingText')
      expect(session).not.toHaveProperty('subagentStreamingThinking')
    }
  })

  it("fills defaults for an older host's snapshot (absent optional fields)", () => {
    const restored = fromSnapshot({
      seq: 1,
      sessions: {
        rid: {
          routingId: 'rid',
          cwd: '/repo',
          messages: [],
          status: status({ state: 'idle' }),
          pendingApprovals: [],
          todos: [],
          taskNotifications: [],
          taskProgressMap: {},
          subagentMessages: {},
          permissionMode: 'default',
          effort: null,
          statusLine: null,
          slashCommands: []
        }
      },
      directories: [],
      activeSessionId: null,
      settings: {},
      recentSessionIds: [],
      pinnedSessionIds: [],
      customTitles: {},
      worktreeInfoMap: {}
    })
    const s = restored.sessions['rid']
    expect(s.sentFiles).toEqual([])
    expect(s.queue).toEqual([])
    expect(s.activeTasks).toEqual({})
    expect(s.metering).toBeNull()
    expect(s.sdkActive).toBe(false)
    expect(s.selectedEngineId).toBe('claude')
    expect(restored.autoModeDisabledBySettings).toBe(false)
    expect(restored.claudeSandbox).toEqual({ settings: DEFAULT_SANDBOX, supported: true })
  })
})

describe('reducer — purity (invariant 5)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('never reads the clock or the RNG', () => {
    // A reducer that read wall-clock time would produce a different canonical
    // state on every replay, so replay-equals-live — the property the whole
    // replication model rests on — would be false.
    const now = vi.spyOn(Date, 'now')
    const random = vi.spyOn(Math, 'random')

    fold([
      created(),
      ['session:user-message', 'rid', { prompt: 'hi' }],
      ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'answer' }])],
      ['session:status', 'rid', status({ state: 'idle' })],
      ['session:result', 'rid', {}],
      ['session:queue-changed', 'rid', { items: [{ itemId: 'i1', text: 'q', state: 'consumed' }] }],
      ['session:metering', 'rid', { tokens: { total: 1 } } as never],
      ['session:config-changed', 'rid', { model: 'opus' }]
    ])

    expect(now).not.toHaveBeenCalled()
    expect(random).not.toHaveBeenCalled()
  })

  it('does not mutate the input state', () => {
    const before = fold([created()])
    const frozen = JSON.stringify(before)
    applyEvent(before, {
      channel: 'session:message',
      args: ['rid', assistant('m1', [{ type: 'text', text: 'x' }])],
      seq: 2
    })
    expect(JSON.stringify(before)).toBe(frozen)
  })

  it('the same event stream folds to the same state, twice', () => {
    const events: Array<[string, ...unknown[]]> = [
      created(),
      ['session:user-message', 'rid', { prompt: 'hi' }],
      ['session:message', 'rid', assistant('m1', [{ type: 'text', text: 'yo' }])],
      ['session:status', 'rid', status({ state: 'idle' })]
    ]
    expect(JSON.stringify(fold(events))).toBe(JSON.stringify(fold(events)))
  })
})

describe('reducer — subagents', () => {
  it('upserts subagent messages', () => {
    const s = fold([
      created(),
      [
        'session:subagent-message',
        'rid',
        { toolUseId: 'task-1', message: assistant('s1', [{ type: 'text', text: 'partial done' }]) }
      ]
    ])
    expect(s.sessions['rid'].subagentMessages['task-1'].map((m) => m.id)).toEqual(['s1'])
  })

  describe('a subagent message keeps the model it ran on', () => {
    const ran = (id: string, text: string): ChatMessage => ({
      ...assistant(id, [{ type: 'text', text }]),
      model: 'claude-opus-5-5'
    })
    const modelsOf = (s: CanonicalState): Array<string | undefined> =>
      s.sessions['rid'].subagentMessages['task-1'].map((m) => m.model)

    it('through a message upsert and a re-send', () => {
      const s = fold([
        created(),
        ['session:subagent-message', 'rid', { toolUseId: 'task-1', message: ran('s1', 'a') }],
        ['session:subagent-message', 'rid', { toolUseId: 'task-1', message: ran('s1', 'ab') }]
      ])
      expect(modelsOf(s)).toEqual(['claude-opus-5-5'])
    })

    it('through a batch', () => {
      const s = fold([
        created(),
        [
          'session:subagent-message-batch',
          'rid',
          { toolUseId: 'task-1', messages: [ran('s1', 'a'), ran('s2', 'b')] }
        ]
      ])
      expect(modelsOf(s)).toEqual(['claude-opus-5-5', 'claude-opus-5-5'])
    })

    it('through item open and both seals', () => {
      const target = { messageId: 's1', blockIndex: 0, kind: 'text', ownerToolUseId: 'task-1' }
      const open = fold([
        created(),
        ['session:item-open', 'rid', { target, message: ran('s1', 'a') }]
      ])
      expect(modelsOf(open)).toEqual(['claude-opus-5-5'])
      const targeted = fold(
        [
          [
            'session:item-seal',
            'rid',
            { target, message: ran('s1', 'ab'), ownerToolUseId: 'task-1' }
          ]
        ],
        open
      )
      expect(modelsOf(targeted)).toEqual(['claude-opus-5-5'])
      const final = fold(
        [['session:item-seal', 'rid', { message: ran('s1', 'ab'), ownerToolUseId: 'task-1' }]],
        targeted
      )
      expect(modelsOf(final)).toEqual(['claude-opus-5-5'])
    })

    it('through toSnapshot and fromSnapshot', () => {
      const s = fold([
        created(),
        ['session:subagent-message', 'rid', { toolUseId: 'task-1', message: ran('s1', 'a') }]
      ])
      const snapshot = toSnapshot(s, 5)
      expect(snapshot.sessions['rid'].subagentMessages['task-1'][0].model).toBe('claude-opus-5-5')
      expect(modelsOf(fromSnapshot(snapshot))).toEqual(['claude-opus-5-5'])
    })
  })

  it("a task start carries its run's clock; a re-reported start keeps it, a resume restarts it", () => {
    const start = (runIndex: number, startedAt: number): [string, string, unknown] => [
      'session:task-started',
      'rid',
      { toolUseId: 't1', taskId: 'a', taskType: 'local_agent', runIndex, startedAt }
    ]
    const clock = (events: Array<[string, string, unknown]>): number | undefined =>
      fold([created(), ...events]).sessions['rid'].activeTasks['t1']?.startedAt
    expect(clock([start(1, 1000)])).toBe(1000)
    // The same run re-reported (a replayed task_started): its clock does not reset.
    expect(clock([start(1, 1000), start(1, 9000)])).toBe(1000)
    // A resume is a new run with its own start.
    expect(clock([start(1, 1000), start(2, 9000)])).toBe(9000)
  })

  it('a task start carries wakesParent into activeTasks, true or false, and omits it when unsent', () => {
    const record = (data: Record<string, unknown>): unknown =>
      fold([created(), ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', ...data }]])
        .sessions['rid'].activeTasks['t1']
    expect(record({ taskType: 'local_bash', wakesParent: true })).toMatchObject({
      wakesParent: true
    })
    expect(record({ taskType: 'dream', wakesParent: false })).toMatchObject({
      wakesParent: false
    })
    // An older emitter's start: no field written, so a reader falls back to the type set.
    expect(record({ taskType: 'local_bash' })).not.toHaveProperty('wakesParent')
  })

  it('a task start carries its description into activeTasks, and omits it when unsent or empty (ADR-105)', () => {
    const record = (data: Record<string, unknown>): unknown =>
      fold([
        created(),
        [
          'session:task-started',
          'rid',
          { toolUseId: 't1', taskId: 's-1', taskType: 'dispatch', ...data }
        ]
      ]).sessions['rid'].activeTasks['t1']
    expect(record({ description: 'Review auth diff' })).toMatchObject({
      taskType: 'dispatch',
      description: 'Review auth diff'
    })
    expect(record({})).not.toHaveProperty('description')
    expect(record({ description: '' })).not.toHaveProperty('description')
  })

  it('a task notification drops the task from activeTasks', () => {
    const s = fold([
      created(),
      ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'general' }],
      ['session:task-notification', 'rid', { toolUseId: 't1', message: 'done' }]
    ])
    expect(s.sessions['rid'].activeTasks).toEqual({})
    expect(s.sessions['rid'].taskNotifications).toHaveLength(1)
  })

  it('folds the two terminal events of one run into one entry, whichever arrives first', () => {
    const empty = {
      taskId: 'a',
      toolUseId: 't1',
      status: 'completed',
      outputFile: '',
      summary: '',
      runIndex: 1
    }
    const full = {
      taskId: 'a',
      toolUseId: 't1',
      status: 'completed',
      outputFile: '/tmp/out.txt',
      summary: 'found it',
      usage: { totalTokens: 9, toolUses: 2, durationMs: 300 },
      runIndex: 1
    }
    const started: Array<[string, string, unknown]> = [
      ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'local_agent' }]
    ]
    // The wire's usual order: the task_updated patch first, then the notification.
    const usual = fold([
      created(),
      ...started,
      ['session:task-notification', 'rid', empty],
      ['session:task-notification', 'rid', full]
    ])
    expect(usual.sessions['rid'].taskNotifications).toEqual([full])
    // The other order must read the same — nothing may depend on which came last.
    const flipped = fold([
      created(),
      ...started,
      ['session:task-notification', 'rid', full],
      ['session:task-notification', 'rid', empty]
    ])
    expect(flipped.sessions['rid'].taskNotifications).toEqual([full])
  })

  it('keeps isBackgrounded (a default-background dispatch) whichever terminal event arrives last', () => {
    const base = { taskId: 'a', toolUseId: 't1', status: 'failed', outputFile: '', summary: 'boom' }
    const flagged = { ...base, isBackgrounded: true }
    const started: Array<[string, string, unknown]> = [
      ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'dispatch' }]
    ]
    for (const order of [
      [flagged, base],
      [base, flagged]
    ]) {
      const state = fold([
        created(),
        ...started,
        ...order.map((n): [string, string, unknown] => ['session:task-notification', 'rid', n])
      ])
      expect(state.sessions['rid'].taskNotifications).toEqual([flagged])
    }
  })

  it('keeps a hand-back report, its flag and its warning whichever terminal event arrives last', () => {
    const empty = {
      taskId: 'a',
      toolUseId: 't1',
      status: 'completed',
      outputFile: '',
      summary: '',
      runIndex: 1
    }
    const full = {
      ...empty,
      summary: 'the report',
      handback: 'flagged',
      warning: 'SECURITY WARNING: x',
      usage: { totalTokens: 9, toolUses: 2, durationMs: 300 }
    }
    for (const order of [
      [empty, full],
      [full, empty]
    ]) {
      const s = fold([
        created(),
        ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'local_agent' }],
        ...order.map((n): [string, string, unknown] => ['session:task-notification', 'rid', n])
      ])
      expect(s.sessions['rid'].taskNotifications).toEqual([full])
    }
  })

  it('appends a later run instead of folding it, so the runs stay distinguishable', () => {
    const s = fold([
      created(),
      ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'local_agent' }],
      [
        'session:task-notification',
        'rid',
        {
          taskId: 'a',
          toolUseId: 't1',
          status: 'completed',
          outputFile: '',
          summary: 'run one',
          runIndex: 1
        }
      ],
      [
        'session:task-started',
        'rid',
        { toolUseId: 't1', taskId: 'a', taskType: 'local_agent', runIndex: 2 }
      ],
      [
        'session:task-notification',
        'rid',
        {
          taskId: 'a',
          toolUseId: 't1',
          status: 'failed',
          outputFile: '',
          summary: 'run two',
          runIndex: 2
        }
      ]
    ])
    expect(s.sessions['rid'].taskNotifications.map((n) => [n.runIndex, n.summary])).toEqual([
      [1, 'run one'],
      [2, 'run two']
    ])
    // A notification with no tool_use id (the legacy XML path with nothing to match) always appends.
    const t = fold([
      created(),
      [
        'session:task-notification',
        'rid',
        { taskId: 'z', toolUseId: null, status: 'completed', outputFile: '', summary: '' }
      ],
      [
        'session:task-notification',
        'rid',
        { taskId: 'z', toolUseId: null, status: 'completed', outputFile: '', summary: '' }
      ]
    ])
    expect(t.sessions['rid'].taskNotifications).toHaveLength(2)
  })

  it('carries runIndex on the active record, so a resumed agent can say so', () => {
    const s = fold([
      created(),
      ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'local_agent' }],
      // The resume arrives under the ORIGIN id, normalized by ClaudeSession.
      [
        'session:task-started',
        'rid',
        {
          toolUseId: 't1',
          taskId: 'a',
          taskType: 'local_agent',
          runToolUseId: 'toolu_sendmessage',
          runIndex: 2
        }
      ]
    ])
    expect(s.sessions['rid'].activeTasks).toEqual({
      t1: { taskId: 'a', taskType: 'local_agent', runIndex: 2 }
    })
  })

  it('records whether a task runs in the foreground, and re-arms it as backgrounded on the flip', () => {
    const foreground = fold([
      created(),
      [
        'session:task-started',
        'rid',
        {
          toolUseId: 't1',
          taskId: 'b1',
          taskType: 'local_bash',
          runIndex: 1,
          isBackgrounded: false
        }
      ]
    ])
    expect(foreground.sessions['rid'].activeTasks).toEqual({
      t1: { taskId: 'b1', taskType: 'local_bash', runIndex: 1, isBackgrounded: false }
    })

    // "Send to background": ClaudeSession re-sends the start for the same run.
    const flipped = applyEvent(foreground, {
      channel: 'session:task-started',
      args: [
        'rid',
        { toolUseId: 't1', taskId: 'b1', taskType: 'local_bash', runIndex: 1, isBackgrounded: true }
      ],
      seq: 3
    })
    expect(flipped.sessions['rid'].activeTasks).toEqual({
      t1: { taskId: 'b1', taskType: 'local_bash', runIndex: 1, isBackgrounded: true }
    })

    // A start that does not say (another engine, a task type without the notion) records nothing.
    const silent = fold([
      created(),
      ['session:task-started', 'rid', { toolUseId: 't2', taskId: 'c', taskType: 'local_agent' }]
    ])
    expect(silent.sessions['rid'].activeTasks.t2).not.toHaveProperty('isBackgrounded')
  })

  it("keeps the run's clock across the background flip", () => {
    const start = (isBackgrounded: boolean, startedAt: number): [string, string, unknown] => [
      'session:task-started',
      'rid',
      {
        toolUseId: 't1',
        taskId: 'b1',
        taskType: 'local_bash',
        runIndex: 1,
        isBackgrounded,
        startedAt
      }
    ]
    const s = fold([created(), start(false, 1000), start(true, 9000)])
    expect(s.sessions['rid'].activeTasks.t1).toEqual({
      taskId: 'b1',
      taskType: 'local_bash',
      runIndex: 1,
      isBackgrounded: true,
      startedAt: 1000
    })
  })

  it('carries isBackgrounded through a snapshot round-trip', () => {
    const s = fold([
      created(),
      [
        'session:task-started',
        'rid',
        {
          toolUseId: 't1',
          taskId: 'b1',
          taskType: 'local_bash',
          runIndex: 1,
          isBackgrounded: false
        }
      ]
    ])
    expect(fromSnapshot(toSnapshot(s, 1)).sessions['rid'].activeTasks).toEqual({
      t1: { taskId: 'b1', taskType: 'local_bash', runIndex: 1, isBackgrounded: false }
    })
  })

  it('merges the two task-progress sources instead of letting them blank each other', () => {
    // tool_progress knows the clock; system/task_progress knows the usage and
    // the current tool. Each sends only its half (ADR-073).
    const s = fold([
      created(),
      [
        'session:task-progress',
        'rid',
        { toolUseId: 't1', toolName: 'Task', parentToolUseId: null, elapsedTimeSeconds: 42 }
      ],
      [
        'session:task-progress',
        'rid',
        {
          toolUseId: 't1',
          lastToolName: 'Grep',
          usage: { totalTokens: 34000, toolUses: 12, durationMs: 42000 }
        }
      ]
    ])
    expect(s.sessions['rid'].taskProgressMap['t1']).toEqual({
      toolUseId: 't1',
      toolName: 'Task',
      parentToolUseId: null,
      elapsedTimeSeconds: 42,
      lastToolName: 'Grep',
      usage: { totalTokens: 34000, toolUses: 12, durationMs: 42000 }
    })

    // And the clock keeps ticking without wiping the usage back out.
    const later = fold([
      created(),
      [
        'session:task-progress',
        'rid',
        { toolUseId: 't1', usage: { totalTokens: 1, toolUses: 1, durationMs: 1 } }
      ],
      [
        'session:task-progress',
        'rid',
        { toolUseId: 't1', toolName: 'Task', parentToolUseId: null, elapsedTimeSeconds: 99 }
      ]
    ])
    expect(later.sessions['rid'].taskProgressMap['t1'].usage).toEqual({
      totalTokens: 1,
      toolUses: 1,
      durationMs: 1
    })
    expect(later.sessions['rid'].taskProgressMap['t1'].elapsedTimeSeconds).toBe(99)
  })

  it('drops activeTasks on `disconnected` — they lived in the dead process', () => {
    const s = fold([
      created(),
      ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'local_agent' }],
      ['session:status', 'rid', status({ state: 'disconnected' })]
    ])
    expect(s.sessions['rid'].activeTasks).toEqual({})
    expect(s.sessions['rid'].sdkActive).toBe(false)
  })

  it('KEEPS activeTasks on the running→idle edge', () => {
    // Background agents outlive the parent turn; inferring their death from idle
    // is the 4003c19 mistake in another costume.
    const s = fold([
      created(),
      ['session:task-started', 'rid', { toolUseId: 't1', taskId: 'a', taskType: 'local_agent' }],
      ['session:status', 'rid', status({ state: 'idle' })]
    ])
    expect(s.sessions['rid'].activeTasks).toEqual({
      t1: { taskId: 'a', taskType: 'local_agent' }
    })
  })
})

describe('session:auth-required — one event, on the wire (ADR-068 §4, slice 3)', () => {
  it('sets authRequired, a running turn clears it, and a snapshot round-trip keeps it', () => {
    const owed = fold([
      created(),
      ['session:status', 'rid', status({ state: 'idle' })],
      ['session:auth-required', 'rid', { providerId: 'chatgpt', accountId: 'acct-a' }]
    ])
    expect(owed.sessions['rid'].authRequired).toEqual({
      providerId: 'chatgpt',
      accountId: 'acct-a'
    })

    // The wire carries it now — slice 2a deliberately blanked it on restore
    // because nothing rendered it; slice 3 is the client that does.
    const restored = fromSnapshot(toSnapshot(owed, 7))
    expect(restored.sessions['rid'].authRequired).toEqual({
      providerId: 'chatgpt',
      accountId: 'acct-a'
    })

    const cleared = fold([['session:status', 'rid', status({ state: 'running' })]], owed)
    expect(cleared.sessions['rid'].authRequired).toBeNull()
  })

  it('session:vendor-auth-required is gone from the channel specs', () => {
    expect(channelSpec('session:vendor-auth-required')).toBeUndefined()
  })

  // ── ADR-070 §2/§3: the engine's words and the retry, captured at failure time ──

  it('captures the engine’s message and the LAST user prompt', () => {
    const owed = fold([
      created(),
      ['session:user-message', 'rid', { id: 'u1', prompt: 'first prompt' }],
      ['session:user-message', 'rid', { id: 'u2', prompt: 'fix the parser' }],
      ['session:status', 'rid', status({ state: 'running' })],
      ['session:auth-required', 'rid', { providerId: 'chatgpt', message: 'Token expired' }]
    ])
    expect(owed.sessions['rid'].authRequired).toEqual({
      providerId: 'chatgpt',
      message: 'Token expired',
      retryPrompt: 'fix the parser'
    })
    // Lifetime 1 is `resolved` ABSENT, not `false`.
    expect('resolved' in owed.sessions['rid'].authRequired!).toBe(false)
  })

  it('joins every text block of that message, and trims', () => {
    // The two component-side copies of this walk disagreed on exactly this —
    // `AuthRequiredRow` took the FIRST text block, `AuthErrorBlock` joined all of
    // them — so the retry the user got depended on which surface they clicked. A
    // replayed history message (an engine's cold-history converter) is where a
    // multi-block user turn actually comes from.
    const owed = fold([
      created(),
      [
        'session:message',
        'rid',
        {
          id: 'u-multi',
          role: 'user',
          timestamp: 0,
          content: [
            { type: 'text', text: '  fix the parser' },
            { type: 'text', text: 'and the tests  ' }
          ]
        }
      ],
      ['session:status', 'rid', status({ state: 'running' })],
      ['session:auth-required', 'rid', { providerId: 'anthropic' }]
    ])
    expect(owed.sessions['rid'].authRequired!.retryPrompt).toBe('fix the parser\nand the tests')
  })

  it('omits retryPrompt when the session has no user message to retry', () => {
    const owed = fold([
      created(),
      ['session:status', 'rid', status({ state: 'running' })],
      ['session:auth-required', 'rid', { providerId: 'anthropic' }]
    ])
    expect(owed.sessions['rid'].authRequired).toEqual({ providerId: 'anthropic' })
  })

  /**
   * GUARD — the retry belongs to a turn this failure actually killed.
   *
   * A host can fan one failed refresh to EVERY session attached to the
   * process, so a session that has been idle for hours hears about
   * a credential it was not using. Capturing its last prompt there meant the
   * sign-in dialog then offered to "retry" a turn that completed long ago.
   */
  it('captures retryPrompt only while the session’s turn is in flight', () => {
    const idle = fold([
      created(),
      ['session:user-message', 'rid', { id: 'u1', prompt: 'finished hours ago' }],
      ['session:status', 'rid', status({ state: 'idle' })],
      ['session:auth-required', 'rid', { providerId: 'chatgpt', message: 'rejected' }]
    ])
    expect(idle.sessions['rid'].authRequired).toEqual({
      providerId: 'chatgpt',
      message: 'rejected'
    })

    const running = fold([
      created(),
      ['session:user-message', 'rid', { id: 'u1', prompt: 'the killed prompt' }],
      ['session:status', 'rid', status({ state: 'running' })],
      ['session:auth-required', 'rid', { providerId: 'chatgpt', message: 'rejected' }]
    ])
    expect(running.sessions['rid'].authRequired!.retryPrompt).toBe('the killed prompt')
  })

  it('a snapshot round-trip carries all five fields', () => {
    const owed = fold([
      created(),
      ['session:user-message', 'rid', { id: 'u1', prompt: 'retry me' }],
      ['session:status', 'rid', status({ state: 'running' })],
      [
        'session:auth-required',
        'rid',
        { providerId: 'chatgpt', accountId: 'acct-a', message: 'Token expired' }
      ],
      ['provider:auth-resolved', { providerId: 'chatgpt' }]
    ])
    const expected = {
      providerId: 'chatgpt',
      accountId: 'acct-a',
      message: 'Token expired',
      retryPrompt: 'retry me',
      resolved: true
    }
    expect(owed.sessions['rid'].authRequired).toEqual(expected)
    // The widening is worthless if a resync drops three of the five.
    expect(fromSnapshot(toSnapshot(owed, 9)).sessions['rid'].authRequired).toEqual(expected)
  })
})

describe('provider:auth-resolved — the one resolution signal (ADR-070 §2)', () => {
  /** Two sessions owing DIFFERENT providers, plus one owing nothing. */
  const owedByThree = (): CanonicalState =>
    fold([
      created('r-chatgpt'),
      created('r-anthropic'),
      created('r-fine'),
      ['session:user-message', 'r-chatgpt', { id: 'u1', prompt: 'the killed prompt' }],
      ['session:status', 'r-chatgpt', status({ state: 'running' })],
      ['session:auth-required', 'r-chatgpt', { providerId: 'chatgpt', message: 'Token expired' }],
      ['session:auth-required', 'r-anthropic', { providerId: 'anthropic', message: '401' }]
    ])

  it('marks only the sessions blaming THAT provider, keeping everything else', () => {
    const before = owedByThree()
    const after = fold([['provider:auth-resolved', { providerId: 'chatgpt' }]], before)

    expect(after.sessions['r-chatgpt'].authRequired).toEqual({
      providerId: 'chatgpt',
      message: 'Token expired',
      // Lifetime 2 keeps the retry: it is what makes closing the dialog safe.
      retryPrompt: 'the killed prompt',
      resolved: true
    })
    // A different provider is untouched, by identity — not merely equal.
    expect(after.sessions['r-anthropic']).toBe(before.sessions['r-anthropic'])
    expect(after.sessions['r-fine']).toBe(before.sessions['r-fine'])
  })

  it('returns the IDENTICAL state object when nothing matched', () => {
    // `replica.ts` identity-diffs the projection ("Projection is identity-diffed,
    // and that is load-bearing"), so a fresh object here would re-write every
    // session — and revert any in-flight local write — on a sign-in that fixed
    // nothing. `toBe`, deliberately, not `toEqual`.
    const before = owedByThree()
    expect(fold([['provider:auth-resolved', { providerId: 'pi:anthropic' }]], before)).toBe(before)
    expect(fold([['provider:auth-resolved', {}]], before)).toBe(before)
    // Idempotent: a second signal for an already-resolved provider changes nothing.
    const resolved = fold([['provider:auth-resolved', { providerId: 'chatgpt' }]], before)
    expect(fold([['provider:auth-resolved', { providerId: 'chatgpt' }]], resolved)).toBe(resolved)
  })

  /**
   * GUARD — a provider can hold several accounts (ADR-068 §2). Without the id on
   * the signal, ADDING ChatGPT account B announced "chatgpt works now" and every
   * session broken on account A was marked resolved — a fixed-credential row for
   * a credential nobody touched.
   */
  it('skips a session whose broken account is not the one that was stored', () => {
    const before = fold([
      created('r-a'),
      created('r-b'),
      created('r-either'),
      ['session:auth-required', 'r-a', { providerId: 'chatgpt', accountId: 'acct-a' }],
      ['session:auth-required', 'r-b', { providerId: 'chatgpt', accountId: 'acct-b' }],
      ['session:auth-required', 'r-either', { providerId: 'chatgpt' }]
    ])

    const after = fold(
      [['provider:auth-resolved', { providerId: 'chatgpt', accountId: 'acct-b' }]],
      before
    )

    expect(after.sessions['r-b'].authRequired!.resolved).toBe(true)
    // Identity, not equality: account A was never in question.
    expect(after.sessions['r-a']).toBe(before.sessions['r-a'])
    // An absent id on EITHER side matches — today's behaviour, and Anthropic's,
    // which names no account at all.
    expect(after.sessions['r-either'].authRequired!.resolved).toBe(true)
  })

  it('an account-less signal still resolves every session for that provider', () => {
    const before = fold([
      created('r-a'),
      created('r-b'),
      ['session:auth-required', 'r-a', { providerId: 'chatgpt', accountId: 'acct-a' }],
      ['session:auth-required', 'r-b', { providerId: 'chatgpt', accountId: 'acct-b' }]
    ])

    const after = fold([['provider:auth-resolved', { providerId: 'chatgpt' }]], before)

    expect(after.sessions['r-a'].authRequired!.resolved).toBe(true)
    expect(after.sessions['r-b'].authRequired!.resolved).toBe(true)
  })

  it('a running turn still nulls the WHOLE field, resolved or not', () => {
    // Lifetime 3 (`reducer.ts`'s status rule) is unchanged by the other two: a
    // turn that runs is the proof, and it settles the resolved state as well.
    const resolved = fold([['provider:auth-resolved', { providerId: 'chatgpt' }]], owedByThree())
    const ran = fold([['session:status', 'r-chatgpt', status({ state: 'running' })]], resolved)
    expect(ran.sessions['r-chatgpt'].authRequired).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Slice 1a — held inbox count, host-instruction marker
// ---------------------------------------------------------------------------

describe('reducer — session:held-changed (held inbox size)', () => {
  it('replaces the count, replicates it in the snapshot, and survives a conversation clear', () => {
    const held = fold([created(), ['session:held-changed', 'rid', { count: 2 }]])
    expect(held.sessions['rid'].heldCount).toBe(2)
    expect(toSnapshot(held, 1).sessions['rid'].heldCount).toBe(2)
    expect(fromSnapshot(toSnapshot(held, 1)).sessions['rid'].heldCount).toBe(2)

    // The inbox belongs to the session, not to its conversation.
    const cleared = fold([['session:conversation-cleared', 'rid', {}]], held)
    expect(cleared.sessions['rid'].heldCount).toBe(2)

    expect(
      fold([['session:held-changed', 'rid', { count: 0 }]], held).sessions['rid'].heldCount
    ).toBe(0)
  })

  it('is a ringed replicated channel that canonical folds', () => {
    expect(channelSpec('session:held-changed')).toMatchObject({
      cls: 'replicated',
      canonical: true
    })
  })

  it('ignores a malformed count', () => {
    const base = fold([created(), ['session:held-changed', 'rid', { count: 1 }]])
    expect(fold([['session:held-changed', 'rid', { count: 'many' }]], base)).toBe(base)
    expect(fold([['session:held-changed', 'rid', {}]], base)).toBe(base)
  })
})

// ---------------------------------------------------------------------------
// Slice 4 — the context-pressure banner
// ---------------------------------------------------------------------------

describe('reducer — session:context-pressure (the banner above the composer)', () => {
  const ask = { kind: 'ask', percent: 72 } as const

  it('replaces the banner, clears it on null, and replicates it in the snapshot', () => {
    const shown = fold([created(), ['session:context-pressure', 'rid', ask]])
    expect(shown.sessions['rid'].contextPressure).toEqual(ask)
    expect(toSnapshot(shown, 1).sessions['rid'].contextPressure).toEqual(ask)
    expect(fromSnapshot(toSnapshot(shown, 1)).sessions['rid'].contextPressure).toEqual(ask)

    const failed = fold(
      [['session:context-pressure', 'rid', { kind: 'failed', percent: 80 }]],
      shown
    )
    expect(failed.sessions['rid'].contextPressure).toEqual({ kind: 'failed', percent: 80 })

    const cleared = fold([['session:context-pressure', 'rid', null]], shown)
    expect(cleared.sessions['rid'].contextPressure).toBeNull()
    // `null` on the wire when there is none, and an older server's snapshot (no key) hydrates to none.
    expect(toSnapshot(cleared, 1).sessions['rid'].contextPressure).toBeNull()
    const { contextPressure: _omitted, ...older } = toSnapshot(cleared, 1).sessions['rid']
    void _omitted
    expect(
      fromSnapshot({ ...toSnapshot(cleared, 1), sessions: { rid: older } }).sessions['rid']
        .contextPressure
    ).toBeNull()
    expect(fromSnapshot(toSnapshot(cleared, 1)).sessions['rid'].contextPressure).toBeNull()
  })

  it('a late joiner reads the same banner from the snapshot as an earlier client folded', () => {
    const live = fold([created(), ['session:context-pressure', 'rid', ask]])
    const restored = fromSnapshot(toSnapshot(live, 7))
    expect(restored.sessions['rid'].contextPressure).toEqual(live.sessions['rid'].contextPressure)
  })

  it('goes with a cleared conversation (its context is gone)', () => {
    const shown = fold([created(), ['session:context-pressure', 'rid', ask]])
    const cleared = fold([['session:conversation-cleared', 'rid', {}]], shown)
    expect(cleared.sessions['rid'].contextPressure).toBeNull()
  })

  it('is a ringed replicated channel that canonical folds', () => {
    expect(channelSpec('session:context-pressure')).toMatchObject({
      cls: 'replicated',
      canonical: true
    })
  })

  it('ignores a malformed banner and a session it does not know', () => {
    const base = fold([created(), ['session:context-pressure', 'rid', ask]])
    expect(fold([['session:context-pressure', 'rid', { kind: 'ask' }]], base)).toBe(base)
    expect(fold([['session:context-pressure', 'rid', 'ask']], base)).toBe(base)
    expect(fold([['session:context-pressure', 'ghost', ask]], base)).toBe(base)
  })
})

describe('reducer — host-instruction prompts (slice 1a)', () => {
  it('marks a user row built from a host-instruction, and only that one', () => {
    const s = fold([
      created(),
      ['session:user-message', 'rid', { id: 'u1', timestamp: 1, prompt: 'typed' }],
      [
        'session:user-message',
        'rid',
        { id: 'u2', timestamp: 2, prompt: 'wrap up', origin: 'host-instruction' }
      ]
    ])
    const [typed, hosted] = s.sessions['rid'].messages
    expect(typed).not.toHaveProperty('hostInstruction')
    expect(hosted).toMatchObject({ id: 'u2', role: 'user', hostInstruction: true })
  })

  it('keeps the marker on the row a consumed queue item becomes', () => {
    const s = fold([
      created(),
      [
        'session:queue-changed',
        'rid',
        {
          items: [
            { itemId: 'q1', text: 'wrap up', state: 'consumed', origin: 'host-instruction' },
            { itemId: 'q2', text: 'typed', state: 'consumed' }
          ]
        }
      ]
    ])
    const [hosted, typed] = s.sessions['rid'].messages
    expect(hosted).toMatchObject({ id: 'steer-q1', hostInstruction: true })
    expect(typed).not.toHaveProperty('hostInstruction')
  })
})

describe('reducer — session:link-changed (parent/child links, slice 1b)', () => {
  const payload = {
    links: {
      's-child1': {
        parentRef: 's-parent',
        kind: 'handoff',
        state: 'live',
        createdBy: 'agent',
        grouped: true,
        createdAt: 1
      }
    },
    refs: { 'rid-child': 's-child1', 'rid-parent': 's-parent' }
  }

  it('replaces the link table and the ref map, and replicates both in the snapshot', () => {
    const s = fold([['session:link-changed', payload]])
    expect(s.sessionLinks).toEqual(payload.links)
    expect(s.sessionRefs).toEqual(payload.refs)
    const restored = fromSnapshot(toSnapshot(s, 1))
    expect(restored.sessionLinks).toEqual(payload.links)
    expect(restored.sessionRefs).toEqual(payload.refs)
    // A replace: a later payload is the whole table, not an addition to the first.
    const later = fold([['session:link-changed', { links: {}, refs: {} }]], s)
    expect(later.sessionLinks).toEqual({})
    expect(later.sessionRefs).toEqual({})
  })

  it('is a ringed replicated channel that canonical folds', () => {
    expect(channelSpec('session:link-changed')).toMatchObject({
      cls: 'replicated',
      canonical: true
    })
  })

  it('ignores a malformed payload', () => {
    const base = fold([['session:link-changed', payload]])
    expect(fold([['session:link-changed']], base)).toBe(base)
    expect(fold([['session:link-changed', { links: {} }]], base)).toBe(base)
    expect(fold([['session:link-changed', 'nope']], base)).toBe(base)
  })

  it('moves a session’s ref with it when the status rekeys it', () => {
    let s = fold([
      created('temp-1'),
      ['session:link-changed', { links: {}, refs: { 'temp-1': 's-aaaaaa' } }]
    ])
    s = applyEvent(s, {
      channel: 'session:status',
      args: ['temp-1', status({ sessionId: 'uuid-9' })],
      seq: 3
    })
    expect(s.sessionRefs).toEqual({ 'uuid-9': 's-aaaaaa' })
  })

  it('drops a deleted session’s ref, cold sessions included, and nothing else', () => {
    const s = fold([
      ['session:link-changed', payload],
      ['session:removed', 'rid-child']
    ])
    expect(s.sessionRefs).toEqual({ 'rid-parent': 's-parent' })
    // The link table is the host's to update; the reducer leaves it alone.
    expect(s.sessionLinks).toEqual(payload.links)
  })
})

describe('reducer — session:goal (goal mode, ADR-123)', () => {
  const goal = {
    objective: 'all tests pass',
    status: 'active',
    checks: 2,
    setAt: 1000,
    actions: ['stop']
  } as const

  it('replaces the goal, clears on null, replicates in the snapshot, and reads none from an older server', () => {
    const shown = fold([created(), ['session:goal', 'rid', goal]])
    expect(shown.sessions['rid'].goal).toEqual(goal)
    expect(fromSnapshot(toSnapshot(shown, 1)).sessions['rid'].goal).toEqual(goal)
    const cleared = fold([['session:goal', 'rid', null]], shown)
    expect(cleared.sessions['rid'].goal).toBeNull()
    const { goal: _omitted, ...older } = toSnapshot(cleared, 1).sessions['rid']
    void _omitted
    expect(
      fromSnapshot({ ...toSnapshot(cleared, 1), sessions: { rid: older } }).sessions['rid'].goal
    ).toBeNull()
  })

  it('ignores a malformed goal and keeps the one it had', () => {
    const shown = fold([created(), ['session:goal', 'rid', goal]])
    const after = fold([['session:goal', 'rid', { objective: 'x', status: 'bogus' }]], shown)
    expect(after.sessions['rid'].goal).toEqual(goal)
  })

  it('goes with a cleared conversation', () => {
    const shown = fold([created(), ['session:goal', 'rid', goal]])
    const cleared = fold([['session:conversation-cleared', 'rid', {}]], shown)
    expect(cleared.sessions['rid'].goal).toBeNull()
  })

  it('is a replicated canonical channel', () => {
    expect(channelSpec('session:goal')).toMatchObject({ cls: 'replicated', canonical: true })
  })
})
