/**
 * @vitest-environment node
 *
 * The dispatcher's read for the auto-mode judge's `xAgents` meta: every run of the ROOT session in
 * the registry (not the ledger's `running` rows), the model from the ledger row.
 */
import { describe, expect, it, vi } from 'vitest'
import { CrossEngineDispatcher } from '../cross-engine-dispatcher'
import { DispatchRun, DispatchRunRegistry, type DispatchRunInit } from '../dispatch-runs'
import type { DispatchTargetRow } from '../dispatch-target-ledger'
import { makeFakeDispatchLedger } from '../../../test/helpers/fake-dispatch-ledger'

function makeDispatcher() {
  const ledger = makeFakeDispatchLedger()
  const dispatcher = new CrossEngineDispatcher({
    serverManager: {
      acquire: vi.fn(),
      releaseIfCurrent: vi.fn(),
      subscribeExit: vi.fn(() => () => {})
    },
    makeClient: vi.fn(),
    loadEngineConfig: () => ({}),
    ledger
  } as unknown as ConstructorParameters<typeof CrossEngineDispatcher>[0])
  const runs = (dispatcher as unknown as { runs: DispatchRunRegistry }).runs
  const launch = (init: Partial<DispatchRunInit>, ledgerId?: string): DispatchRun => {
    const run = new DispatchRun({
      parentId: 'root-1',
      toolUseId: undefined,
      background: true,
      engine: 'pi',
      name: null,
      description: undefined,
      continuation: false,
      launchMode: 'auto',
      startedAt: 1,
      ...init
    })
    runs.add(run)
    if (ledgerId) runs.bind(run, ledgerId, `h-${ledgerId}`)
    return run
  }
  const row = (id: string, over: Partial<DispatchTargetRow>): void => {
    ledger.rows.set(id, { id, ...over } as DispatchTargetRow)
  }
  return { dispatcher, runs, ledger, launch, row }
}

describe('CrossEngineDispatcher.runsOfParent', () => {
  it('lists the root’s runs only, with the model from the ledger row and none without one', () => {
    const { dispatcher, launch, row } = makeDispatcher()
    launch({ toolUseId: 't1', name: 'alpha', engine: 'opencode' }, 's-000001')
    row('s-000001', { model: 'gpt-x', name: 'alpha' })
    launch({ toolUseId: 't2', engine: 'pi' }) // not bound: no row, no model
    launch({ toolUseId: 't3', parentId: 'root-2', engine: 'claude' })
    expect(dispatcher.runsOfParent('root-1')).toEqual([
      { toolUseId: 't1', name: 'alpha', engine: 'opencode', model: 'gpt-x' },
      { toolUseId: 't2', engine: 'pi' }
    ])
    expect(dispatcher.runsOfParent('nobody')).toEqual([])
  })

  it('follows a re-keyed parent and takes a continuation’s name from its row', () => {
    const { dispatcher, launch, row } = makeDispatcher()
    launch({ parentId: 'tmp-1', continuation: true, engine: 'claude' }, 's-000002')
    row('s-000002', { model: 'opus', name: 'beta' })
    dispatcher.noteParentRekey('tmp-1', 'root-1')
    expect(dispatcher.runsOfParent('root-1')).toEqual([
      { name: 'beta', engine: 'claude', model: 'opus' }
    ])
  })

  it('keeps a run listed when its row cannot be read', () => {
    const { dispatcher, launch, ledger } = makeDispatcher()
    launch({ toolUseId: 't1', name: 'alpha' }, 's-000003')
    ledger.get = () => {
      throw new Error('db closed')
    }
    expect(dispatcher.runsOfParent('root-1')).toEqual([
      { toolUseId: 't1', name: 'alpha', engine: 'pi' }
    ])
  })
})
