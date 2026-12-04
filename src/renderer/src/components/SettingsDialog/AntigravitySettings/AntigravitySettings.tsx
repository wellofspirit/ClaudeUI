/**
 * Settings › Antigravity (S7 Part C): one container per group, each a thin reader over shared
 * state, so Check again in one group updates them all.
 *
 * - The harness row reads the `harness:state` snapshot (as Installed does).
 * - Sign-in, Conversations and Approval hook read `antigravity:status`
 *   (`antigravity-status.ts`), which never starts agy.
 * - Models reads `session:get-engine-models` for agy (the picker's own read), again whenever this
 *   client's agy models are reloaded (`engineModelReloadNonces.antigravity`: a Check again, or the
 *   host's `engine:models-changed`).
 *
 * Sign in and Check again for the sign-in live in Models & providers › Subscriptions (owner
 * ruling 2026-12-04), beside Claude's and ChatGPT's; the Sign-in row here is one line of status
 * with a link there.
 */
import { useEffect, useState } from 'react'
import type { ModelInfo } from '../../../../../shared/types'
import { useSessionStore } from '../../../stores/session-store'
import { useHarnessStore } from '../harness-store'
import { rowLine } from '../harness-view'
import { AGY_SIGN_IN_TARGET, type SettingsRenderContext } from '../settings-target'
import { recheckAntigravity, useAntigravityStatus } from './antigravity-status'
import {
  AntigravityConversationsView,
  AntigravityHarnessView,
  AntigravityHookView,
  AntigravityModelsView,
  AntigravitySignInView
} from './View'

export function AntigravityHarness({ ctx }: { ctx?: SettingsRenderContext }): React.JSX.Element {
  const harness = useHarnessStore()
  const entry = harness.snapshot?.harnesses.antigravity
  const versions = harness.versions.antigravity
  const line = entry ? rowLine(entry, versions?.status === 'ok' ? versions : undefined) : null
  return (
    <AntigravityHarnessView line={line} onManage={() => ctx?.navigate({ page: 'harnesses' })} />
  )
}

export function AntigravitySignIn({ ctx }: { ctx?: SettingsRenderContext }): React.JSX.Element {
  const { status, error } = useAntigravityStatus()
  return (
    <AntigravitySignInView
      signIn={status?.signIn}
      error={error}
      onOpenSubscriptions={() => ctx?.navigate(AGY_SIGN_IN_TARGET)}
    />
  )
}

export function AntigravityModels(): React.JSX.Element {
  const { status, checking } = useAntigravityStatus()
  const nonce = useSessionStore((s) => s.engineModelReloadNonces.antigravity)
  const [models, setModels] = useState<ModelInfo[] | null>(null)

  useEffect(() => {
    let live = true
    window.api
      .getEngineModels('antigravity')
      .then((groups) => {
        if (!live) return
        setModels(groups.filter((g) => g.engineId === 'antigravity').flatMap((g) => g.models))
      })
      .catch(() => {
        if (live) setModels((current) => current ?? [])
      })
    return () => {
      live = false
    }
  }, [nonce])

  return (
    <AntigravityModelsView
      models={models}
      signedOut={status?.signIn.authState === 'unauthenticated'}
      checking={checking}
      onRefresh={() => void recheckAntigravity()}
    />
  )
}

export function AntigravityConversations(): React.JSX.Element {
  const { status } = useAntigravityStatus()
  return <AntigravityConversationsView listProblem={status?.listProblem} />
}

export function AntigravityHook(): React.JSX.Element {
  const { status } = useAntigravityStatus()
  return <AntigravityHookView hooksFile={status?.hooksFile} />
}
