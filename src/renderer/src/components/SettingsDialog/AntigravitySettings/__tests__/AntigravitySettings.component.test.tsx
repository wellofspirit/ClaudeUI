/**
 * Settings › Antigravity against the test bridge: the groups load the shared status and the
 * catalog, Check again updates every group and re-reads the models, the host's resolution signal
 * re-loads, and the harness row follows `harness:state`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_SETTINGS, type AppSettings } from '../../../../stores/session-store'
import { bootTestApp, type TestApp } from '@test/helpers/boot-test-app'
import { emitSync } from '@test/helpers/replica-seed'
import { harnessSnapshot } from '@test/helpers/harness-snapshot'
import { pageOf } from '../../settings-pages'
import { harnessStore } from '../../harness-store'
import type { SettingsRenderContext } from '../../settings-target'
import { resetAntigravityStatusForTests } from '../antigravity-status'
import type { AntigravityStatus } from '../../../../../../shared/types/api/antigravity'
import type { EngineModelGroup } from '../../../../../../shared/types'

vi.mock('electron', async () => await import('../../../../../../test/stubs/electron-shim'))

const HOOKS = '/Users/u/.gemini/config/hooks.json'

const SIGNED_OUT: AntigravityStatus = {
  signIn: {
    authState: 'unauthenticated',
    billingType: 'unknown',
    requiresLogin: true,
    error: 'Authentication required'
  },
  listProblem: 'Sign in to Antigravity to list its conversations',
  hooksFile: HOOKS
}
const SIGNED_IN: AntigravityStatus = {
  signIn: { authState: 'authenticated', billingType: 'subscription', label: 'Google AI Pro' },
  listProblem: null,
  hooksFile: HOOKS
}
const CATALOG: EngineModelGroup[] = [
  {
    engineId: 'antigravity',
    vendorId: 'google',
    vendorName: 'Google',
    models: [{ value: 'google/gemini-4-neon', displayName: 'Gemini 4 Neon', description: '' }]
  }
]

type Body = (
  s: AppSettings,
  u: () => void,
  e: unknown,
  ue: unknown,
  v: unknown,
  uv: unknown,
  ctx?: SettingsRenderContext
) => React.JSX.Element

function mountPage(ctx: SettingsRenderContext): void {
  const bodies = pageOf('antigravity').groups.flatMap((g) => g.items ?? [])
  render(
    <>
      {bodies.map((item) => (
        <div key={item.key}>
          {(item.render as unknown as Body)(
            DEFAULT_SETTINGS,
            () => {},
            {},
            () => {},
            {},
            () => {},
            ctx
          )}
        </div>
      ))}
    </>
  )
}

const tid = (part: string): HTMLElement => screen.getByTestId(`AntigravitySettings.${part}`)

describe('Settings › Antigravity', () => {
  let app: TestApp
  let status: AntigravityStatus
  let catalog: EngineModelGroup[]
  const calls: string[] = []
  const navigate = vi.fn()

  beforeEach(async () => {
    app = await bootTestApp()
    calls.length = 0
    navigate.mockReset()
    status = SIGNED_OUT
    catalog = []
    app.bridge.ipcMain.handle('antigravity:status', async () => {
      calls.push('status')
      return status
    })
    app.bridge.ipcMain.handle('antigravity:recheck', async () => {
      calls.push('recheck')
      status = SIGNED_IN
      catalog = CATALOG
      return status
    })
    app.bridge.ipcMain.handle('session:get-engine-models', async (_e, engineId: unknown) => {
      calls.push(`models:${String(engineId)}`)
      return catalog
    })
    app.bridge.ipcMain.handle('harness:state', async () => harnessSnapshot())
  })

  afterEach(() => {
    cleanup()
    resetAntigravityStatusForTests()
    harnessStore.resetForTests()
    app.teardown()
  })

  it('loads one status for every group, and the catalog', async () => {
    mountPage({ versionInfo: null, navigate })
    await waitFor(() => expect(tid('signInState')).toHaveAttribute('data-id', 'signed-out'))
    expect(tid('signInState')).toHaveTextContent('Authentication required')
    expect(tid('listProblem')).toHaveTextContent('Sign in to Antigravity to list')
    expect(tid('hookFile')).toHaveTextContent(HOOKS)
    expect(tid('modelsEmpty')).toHaveTextContent('Sign in to Antigravity')
    expect(calls.filter((c) => c === 'status')).toHaveLength(1)
    expect(calls).toContain('models:antigravity')
    await waitFor(() => expect(tid('version')).toHaveAttribute('data-state', 'running'))
    expect(tid('version')).toHaveTextContent("ClaudeUI's copy · 1.5.22")
    fireEvent.click(tid('manage'))
    expect(navigate).toHaveBeenCalledWith({ page: 'harnesses' })
  })

  it('the Sign-in row links to Models & providers › Subscriptions, where Sign in lives', async () => {
    mountPage({ versionInfo: null, navigate })
    await waitFor(() => expect(tid('signInState')).toHaveAttribute('data-id', 'signed-out'))
    fireEvent.click(tid('openSubscriptions'))
    expect(navigate).toHaveBeenCalledWith({ page: 'models', group: 'subscriptions' })
  })

  it('a re-check (Refresh) updates every group and re-reads the models', async () => {
    mountPage({ versionInfo: null, navigate })
    await waitFor(() => expect(tid('signInState')).toHaveAttribute('data-id', 'signed-out'))
    fireEvent.click(tid('refreshModels'))
    await waitFor(() => expect(tid('signInState')).toHaveAttribute('data-id', 'signed-in'))
    expect(tid('signInState')).toHaveTextContent('Signed in · Google AI Pro')
    expect(tid('listOk')).toBeInTheDocument()
    await waitFor(() => expect(tid('modelsList')).toHaveTextContent('Gemini 4 Neon'))
    expect(calls.filter((c) => c === 'recheck')).toHaveLength(1)
  })

  it("the models group's Refresh is the same re-check", async () => {
    mountPage({ versionInfo: null, navigate })
    await waitFor(() => expect(tid('signInState')).toHaveAttribute('data-id', 'signed-out'))
    fireEvent.click(tid('refreshModels'))
    await waitFor(() => expect(tid('modelsList')).toHaveTextContent('Gemini 4 Neon'))
    expect(tid('signInState')).toHaveAttribute('data-id', 'signed-in')
  })

  it("the host's sign-in resolution for agy re-loads the status; another provider's does not", async () => {
    mountPage({ versionInfo: null, navigate })
    await waitFor(() => expect(tid('signInState')).toHaveAttribute('data-id', 'signed-out'))
    status = SIGNED_IN
    act(() => emitSync('provider:auth-resolved', [{ providerId: 'chatgpt' }]))
    await new Promise((r) => setTimeout(r, 20))
    expect(tid('signInState')).toHaveAttribute('data-id', 'signed-out')
    act(() => emitSync('provider:auth-resolved', [{ providerId: 'antigravity:google' }]))
    await waitFor(() => expect(tid('signInState')).toHaveAttribute('data-id', 'signed-in'))
  })

  it('a status the host cannot answer shows the error, not a sign-in state', async () => {
    app.bridge.ipcMain.removeHandler('antigravity:status')
    app.bridge.ipcMain.handle('antigravity:status', async () => {
      throw new Error('no handler for antigravity:status')
    })
    mountPage({ versionInfo: null, navigate })
    await waitFor(() => expect(tid('error')).toHaveTextContent('antigravity:status'))
    expect(tid('signInState')).toHaveAttribute('data-id', 'loading')
  })
})
