/**
 * AgySignIn — the SignInDialog body for Antigravity's own Google sign-in (S7, owner ruling
 * 2026-12-04; ADR-124).
 *
 * The host runs agy's `agy acp --login` in the background (`engine-auth:sign-in`); this shows the
 * Google link agy printed, takes the one-time code Google's page shows, and hands it to the host
 * once (`engine-auth:submit-code`), which writes it to agy's stdin and forgets it. The code lives
 * only in the paste field's own state until then. Success is agy exiting 0; the host re-checks the
 * sign-in, and its resolution signal (`provider:auth-resolved`) unblocks the sessions that failed.
 *
 * The flow's state is the HOST's (one agy at a time); this body only mirrors the answers, and
 * names the flow it started (`flowId`) on every later call. While agy finishes past one invoke (a
 * keychain prompt can hold it), it polls `engine-auth:sign-in-status`; there is no Cancel then. On a desktop the browser opens from the Start click's
 * continuation, as ChatGPT's desktop flow does (`window.open`, which the main process hands to
 * the OS after its scheme check); a web client opens or copies the link itself (ADR-057).
 *
 * Closing the dialog while agy waits for a code cancels this dialog's flow: nothing else shows it.
 * Once the code is sent agy is finishing, and closing leaves it to finish (killing it mid-write
 * could leave a half-written keyring entry); the host refuses that cancel too.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { AuthFlowState } from '../../../../../shared/types'
import { useSessionStore, type SignInProviderRequest } from '../../../stores/session-store'
import { ipcErrorMessage } from '../../../utils/ipc-error'
import { retryPrompts, useOwedRetries } from '../sign-in/retries'
import { loadAntigravityStatus } from '../../SettingsDialog/AntigravitySettings/antigravity-status'
import { AgySignInView, type AgySignInStage } from './View'

const ENGINE = 'antigravity'
/** How often the dialog asks the host while agy finishes after the code. */
export const AGY_STATUS_POLL_MS = 1500
/** How long the dialog keeps asking: past the host's own 10-minute bound, with slack. */
export const AGY_FINISH_BOUND_MS = 11 * 60_000

export function AgySignIn({
  request,
  pollMs = AGY_STATUS_POLL_MS
}: {
  request: SignInProviderRequest
  /** Test seam. */
  pollMs?: number
}): React.JSX.Element {
  const closeSignIn = useSessionStore((s) => s.closeSignIn)
  const isWeb = window.api.platform === 'web'
  const [stage, setStage] = useState<AgySignInStage>({ kind: 'confirm' })
  const [submitting, setSubmitting] = useState(false)
  const [inputError, setInputError] = useState<string | null>(null)
  const retries = useOwedRetries('antigravity:google', request.retry)
  /** The stage as of the last render, for the unmount cleanup. */
  const stageRef = useRef(stage)
  stageRef.current = stage
  /**
   * The host flow this dialog drives (`AuthFlowState.flowId`): submit, status and cancel name it,
   * so this dialog never answers or ends another client's flow.
   */
  const flowRef = useRef<string | null>(null)
  // Set in the effect, not at the ref's creation: StrictMode runs setup, cleanup, setup again in
  // development, and a ref only cleared would stay false (review M1).
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /** The plan agy last named, for the done screen (never a credential). */
  const readPlan = useCallback(async (): Promise<string | null> => {
    try {
      const status = await window.api.antigravityStatus()
      return status.signIn.authState === 'authenticated' ? (status.signIn.label ?? null) : null
    } catch {
      return null
    }
  }, [])

  /** Fold a host answer into the screen. `open`: open the browser at a link (the Start click). */
  const apply = useCallback(
    async (state: AuthFlowState, opts: { open?: boolean } = {}): Promise<void> => {
      if (!mounted.current) return
      if (state.flowId) flowRef.current = state.flowId
      switch (state.status) {
        case 'authorizing':
          if (state.manualUrl) {
            if (opts.open && !isWeb) window.open(state.manualUrl, '_blank', 'noopener,noreferrer')
            setStage({ kind: 'code', url: state.manualUrl })
          } else setStage({ kind: 'finishing', since: Date.now() })
          return
        case 'success': {
          // Settings' Antigravity status (the Subscriptions block) reads the new sign-in too.
          void loadAntigravityStatus()
          const plan = await readPlan()
          if (mounted.current) setStage({ kind: 'done', plan })
          return
        }
        case 'error':
          setStage({ kind: 'failed', error: state.error ?? 'The sign-in did not complete.' })
          return
        case 'idle':
          setStage({ kind: 'confirm' })
      }
    },
    [isWeb, readPlan]
  )

  const cancelFlow = useCallback((): void => {
    const flowId = flowRef.current
    flowRef.current = null
    if (flowId) void window.api.engineAuthCancel(ENGINE, flowId).catch(() => {})
  }, [])

  const start = useCallback(async (): Promise<void> => {
    setInputError(null)
    setStage({ kind: 'starting' })
    try {
      const state = await window.api.engineAuthSignIn(ENGINE)
      if (!mounted.current) {
        // Closed while agy started: end the flow this start made, now that its id is known.
        if (state.flowId && state.status === 'authorizing' && state.manualUrl)
          void window.api.engineAuthCancel(ENGINE, state.flowId).catch(() => {})
        return
      }
      await apply(state, { open: true })
    } catch (err) {
      if (mounted.current) setStage({ kind: 'failed', error: ipcErrorMessage(err) })
    }
  }, [apply])

  const submit = useCallback(
    async (code: string): Promise<void> => {
      setSubmitting(true)
      setInputError(null)
      try {
        await apply(await window.api.engineAuthSubmitCode(ENGINE, code, flowRef.current ?? ''))
      } catch (err) {
        // A refusal (a bad paste, a flow that ended): the flow, if any, still waits.
        if (mounted.current) setInputError(ipcErrorMessage(err))
      } finally {
        if (mounted.current) setSubmitting(false)
      }
    },
    [apply]
  )

  const cancel = useCallback((): void => {
    cancelFlow()
    setInputError(null)
    setStage({ kind: 'confirm' })
  }, [cancelFlow])

  // agy is finishing after the code: ask the host until it has the outcome, for as long as the
  // host's own bound could keep it finishing (a dead transport must not spin for ever, review n2).
  const finishingSince = stage.kind === 'finishing' ? stage.since : null
  useEffect(() => {
    if (finishingSince === null) return
    let stopped = false
    const timer = setInterval(() => {
      if (Date.now() - finishingSince > AGY_FINISH_BOUND_MS) {
        stopped = true
        clearInterval(timer)
        setStage({
          kind: 'failed',
          error: 'Antigravity did not report back. Check its sign-in again in Subscriptions.'
        })
        return
      }
      void window.api
        .engineAuthSignInStatus(ENGINE, flowRef.current ?? undefined)
        .then((state) => {
          if (!stopped && state.status !== 'authorizing') void apply(state)
        })
        .catch(() => {})
    }, pollMs)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [finishingSince, apply, pollMs])

  // Closing while agy waits for its code ends THIS dialog's flow (see the module comment); one
  // that is finishing is left to finish.
  useEffect(
    () => () => {
      if (stageRef.current.kind === 'code') cancelFlow()
    },
    [cancelFlow]
  )

  return (
    <AgySignInView
      stage={stage}
      isWeb={isWeb}
      submitting={submitting}
      inputError={inputError}
      retries={retries}
      onStart={() => void start()}
      onSubmit={(code) => void submit(code)}
      onCancel={cancel}
      onRetry={() => retryPrompts(retries)}
      onClose={closeSignIn}
    />
  )
}
