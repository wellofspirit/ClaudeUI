/**
 * The Antigravity block in Models & providers › Subscriptions (S7, owner ruling 2026-12-04): shown
 * while agy runs, read from `antigravity:status` (never a provider-registry entry), Sign in opens
 * the SignInDialog on `antigravity:google`, Check again is `antigravity:recheck`, and the host's
 * sign-in resolution re-reads it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { bootTestApp, type TestApp } from '@test/helpers/boot-test-app'
import { emitSync } from '@test/helpers/replica-seed'
import { harnessSnapshot } from '@test/helpers/harness-snapshot'
import { useSessionStore } from '../../../../stores/session-store'
import { SubscriptionsSection } from '../../SubscriptionsSection'
import { harnessStore } from '../../harness-store'
import { resetAntigravityStatusForTests } from '../../AntigravitySettings/antigravity-status'
import type { AntigravityStatus } from '../../../../../../shared/types/api/antigravity'
import type { HarnessId } from '../../../../../../shared/harness-types'

vi.mock('electron', async () => await import('../../../../../../test/stubs/electron-shim'))

const SIGNED_OUT: AntigravityStatus = {
  signIn: {
    authState: 'unauthenticated',
    billingType: 'unknown',
    requiresLogin: true,
    error: 'Authentication required'
  },
  listProblem: null,
  hooksFile: null
}
const SIGNED_IN: AntigravityStatus = {
  signIn: { authState: 'authenticated', billingType: 'subscription', label: 'Google AI Pro' },
  listProblem: null,
  hooksFile: null
}

const tid = (part: string): HTMLElement => screen.getByTestId(`AntigravitySubscription.${part}`)

describe('Subscriptions › Google (Antigravity)', () => {
  let app: TestApp
  let status: AntigravityStatus
  let missing: HarnessId[]
  const calls: string[] = []

  beforeEach(async () => {
    app = await bootTestApp()
    calls.length = 0
    status = SIGNED_OUT
    missing = []
    useSessionStore.setState({
      providerRegistry: { entries: [], opencodeInstalled: true },
      signInDialog: null
    })
    app.bridge.ipcMain.handle('provider-registry:list', async () => ({
      entries: [],
      opencodeInstalled: true
    }))
    app.bridge.ipcMain.handle('antigravity:status', async () => {
      calls.push('status')
      return status
    })
    app.bridge.ipcMain.handle('antigravity:recheck', async () => {
      calls.push('recheck')
      status = SIGNED_IN
      return status
    })
    app.bridge.ipcMain.handle('session:get-engine-models', async () => [])
    app.bridge.ipcMain.handle('harness:state', async () => harnessSnapshot(missing))
  })

  afterEach(() => {
    cleanup()
    resetAntigravityStatusForTests()
    harnessStore.resetForTests()
    app.teardown()
  })

  async function renderSection(): Promise<void> {
    await act(async () => {
      render(<SubscriptionsSection />)
    })
  }

  it('shows while agy runs, with the state agy last reported', async () => {
    await renderSection()
    await waitFor(() => expect(tid('status')).toHaveAttribute('data-id', 'signed-out'))
    expect(tid('account')).toHaveTextContent('Authentication required')
    expect(calls).toContain('status')
  })

  it('is absent while agy does not run (ADR-082 §8)', async () => {
    missing = ['antigravity']
    await renderSection()
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.queryByTestId('AntigravitySubscription')).toBeNull()
  })

  it('Sign in opens the sign-in dialog on Antigravity’s own sign-in', async () => {
    await renderSection()
    await waitFor(() => expect(tid('status')).toHaveAttribute('data-id', 'signed-out'))
    fireEvent.click(tid('signIn'))
    expect(useSessionStore.getState().signInDialog).toEqual({
      providerId: 'antigravity:google',
      mode: 'reauth'
    })
  })

  it('Check again asks agy and shows the new state and plan', async () => {
    await renderSection()
    await waitFor(() => expect(tid('status')).toHaveAttribute('data-id', 'signed-out'))
    await act(async () => {
      fireEvent.click(tid('checkAgain'))
    })
    await waitFor(() => expect(tid('status')).toHaveAttribute('data-id', 'signed-in'))
    expect(tid('account')).toHaveTextContent('Google AI Pro')
    expect(calls.filter((c) => c === 'recheck')).toHaveLength(1)
  })

  it("the host's resolution for agy re-reads the block", async () => {
    await renderSection()
    await waitFor(() => expect(tid('status')).toHaveAttribute('data-id', 'signed-out'))
    status = SIGNED_IN
    act(() => emitSync('provider:auth-resolved', [{ providerId: 'antigravity:google' }]))
    await waitFor(() => expect(tid('status')).toHaveAttribute('data-id', 'signed-in'))
  })
})
