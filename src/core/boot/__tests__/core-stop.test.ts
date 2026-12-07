import { describe, expect, it, vi } from 'vitest'
import { createCoreStop, type CoreStopDeps } from '../core-stop'

function harness(
  prepareQuit: () => Promise<void> = () => Promise.resolve(),
  agyPrepareQuit: () => Promise<void> = () => Promise.resolve()
): {
  deps: CoreStopDeps
  calls: string[]
  onPrepareError: ReturnType<typeof vi.fn>
} {
  const calls: string[] = []
  const rec = (name: string) => (): void => void calls.push(name)
  const onPrepareError = vi.fn()
  return {
    calls,
    onPrepareError,
    deps: {
      credentialSync: {
        prepareQuit: () => {
          calls.push('credentialSync.prepareQuit')
          return prepareQuit()
        },
        stop: rec('credentialSync.stop')
      },
      automationManager: { stopAll: rec('automationManager.stopAll') },
      hostAnchor: { stop: rec('hostAnchor.stop') },
      usageHubClient: { stop: rec('usageHubClient.stop') },
      appUpdater: { stop: rec('appUpdater.stop') },
      releaseDispatchParents: rec('releaseDispatchParents'),
      mediaJobs: { stop: rec('mediaJobs.stop') },
      serviceSession: { stop: rec('serviceSession.stop') },
      opencodeServerManager: { dispose: rec('opencodeServerManager.dispose') },
      agyAux: { stop: rec('agyAux.stop') },
      agySignIn: {
        prepareQuit: () => {
          calls.push('agySignIn.prepareQuit')
          return agyPrepareQuit()
        },
        stop: rec('agySignIn.stop')
      },
      localVoiceServer: {
        stop: () => {
          calls.push('localVoiceServer.stop')
          return Promise.resolve()
        }
      },
      onPrepareError
    }
  }
}

describe('createCoreStop', () => {
  it('stop() runs the host-neutral steps in the desktop teardown order', () => {
    const { deps, calls } = harness()
    createCoreStop(deps).stop()
    expect(calls).toEqual([
      'automationManager.stopAll',
      'credentialSync.stop',
      'hostAnchor.stop',
      'usageHubClient.stop',
      'appUpdater.stop',
      'releaseDispatchParents',
      'mediaJobs.stop',
      'serviceSession.stop',
      'opencodeServerManager.dispose',
      'agyAux.stop',
      'agySignIn.stop',
      'localVoiceServer.stop'
    ])
  })

  it('prepareStop() runs credentialSync.prepareQuit() and the Antigravity sign-in’s, together', async () => {
    const { deps, calls } = harness()
    await createCoreStop(deps).prepareStop()
    expect(calls).toEqual(['credentialSync.prepareQuit', 'agySignIn.prepareQuit'])
  })

  it('a failing Antigravity sign-in quit is reported and does not stop the other step', async () => {
    const err = new Error('agy')
    const { deps, calls, onPrepareError } = harness(undefined, () => Promise.reject(err))
    await expect(createCoreStop(deps).prepareStop()).resolves.toBeUndefined()
    expect(calls).toContain('credentialSync.prepareQuit')
    expect(onPrepareError).toHaveBeenCalledWith(err)
  })

  it('prepareStop() resolves and reports when prepareQuit rejects', async () => {
    const err = new Error('boom')
    const { deps, onPrepareError } = harness(() => Promise.reject(err))
    await expect(createCoreStop(deps).prepareStop()).resolves.toBeUndefined()
    expect(onPrepareError).toHaveBeenCalledWith(err)
  })
})
