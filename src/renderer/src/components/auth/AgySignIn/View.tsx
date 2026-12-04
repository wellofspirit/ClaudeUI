/**
 * AgySignInView — the screens of Antigravity's sign-in (S7), pure: props in, clicks out.
 *
 * agy's `--login` prints a Google link, and Google's page shows a one-time code to paste back
 * (`OAuthPasteBackFlow`'s `code` variant, the same panel Claude's remote sign-in uses). The
 * screens: `confirm` (the click that starts it, ADR-070 Ruling 1), `starting`, `code` (open the
 * link, paste the code), `finishing` (agy checks it; no Cancel), `done`, `failed`. Shell, rows and the done
 * state are the dialog's own (`../sign-in/shared`, `DoneStage`), so this reads as the same dialog
 * as Claude's and ChatGPT's.
 */

import { useEffect, useRef, useState } from 'react'
import type { AuthRetry } from '../../../stores/auth-issues'
import { Button, SettingRow } from '../../SettingsDialog/settings-controls'
import { SheetGroup } from '../../SettingsDialog/SheetFrame'
import { OAuthOutcomeNotice, OAuthPasteBackFlow } from '../OAuthPasteBackFlow'
import { DoneStage } from '../sign-in/DoneStage'
import { DialogFrame, ProviderHeading, type EngineFeed } from '../sign-in/shared'

/** Testid namespace (ADR-027 tier 1). */
export const AGY = 'AgySignIn'
/** The one provider this view signs in to. */
const PROVIDER = 'antigravity:google'
/** The one engine the sign-in feeds, and only that one (ADR-124). */
export const AGY_FEEDS: readonly EngineFeed[] = [{ engineId: 'antigravity' }]
/** How long `Copied` stays on the button. */
const COPIED_MS = 1500

export type AgySignInStage =
  | { kind: 'confirm' }
  | { kind: 'starting' }
  | { kind: 'code'; url: string }
  /** The code was sent; agy is finishing (no Cancel: it may be writing the keyring). */
  | { kind: 'finishing'; since: number }
  | { kind: 'done'; plan: string | null }
  | { kind: 'failed'; error: string }

export interface AgySignInViewProps {
  stage: AgySignInStage
  /** A web client: nothing opens on its own, the user opens or copies the link. */
  isWeb: boolean
  /** A code is being handed to the host. */
  submitting: boolean
  /** A refusal that leaves the flow running (a bad paste): shown under the field. */
  inputError: string | null
  retries: AuthRetry[]
  onStart: () => void
  onSubmit: (code: string) => void
  onCancel: () => void
  onRetry: () => void
  onClose: () => void
}

function Spinner({ label, testid }: { label: string; testid: string }): React.JSX.Element {
  return (
    <div data-testid={testid} className="flex items-center gap-3">
      <span className="w-3 h-3 shrink-0 rounded-full border-2 border-accent border-t-transparent animate-spin-slow" />
      <span className="flex-1 text-[13px] text-text-primary">{label}</span>
    </div>
  )
}

/** Copy the link: for a phone or another computer, where "open here" is the wrong device. */
function CopyLink({ url }: { url: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    []
  )
  const copy = (): void => {
    // `navigator.clipboard` is undefined on an insecure origin (a LAN client on plain http):
    // the Sign-in page button still works there.
    void navigator.clipboard
      ?.writeText(url)
      .then(() => {
        setCopied(true)
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), COPIED_MS)
      })
      .catch(() => {})
  }
  return (
    <Button variant="link" testid={`${AGY}.copyLink`} onClick={copy}>
      {copied ? 'Copied' : 'Copy link'}
    </Button>
  )
}

export function AgySignInView({
  stage,
  isWeb,
  submitting,
  inputError,
  retries,
  onStart,
  onSubmit,
  onCancel,
  onRetry,
  onClose
}: AgySignInViewProps): React.JSX.Element {
  const body = (): React.JSX.Element => {
    switch (stage.kind) {
      case 'confirm':
        return (
          <SheetGroup testid={`${AGY}.group`} id="confirm" label="Sign in">
            <SettingRow
              testid={`${AGY}.confirm`}
              label="Your Google account"
              description={
                isWeb
                  ? 'You’ll open a Google page and paste the code it shows back here.'
                  : 'Your browser opens at Google; paste the code it shows back here.'
              }
            >
              <Button variant="primary" testid={`${AGY}.start`} onClick={onStart}>
                {isWeb ? 'Get a sign-in link' : 'Open browser'}
              </Button>
            </SettingRow>
          </SheetGroup>
        )
      case 'starting':
        return <Spinner testid={`${AGY}.starting`} label="Starting Antigravity’s sign-in…" />
      case 'code':
        return (
          <div className="space-y-2">
            <OAuthPasteBackFlow
              variant="code"
              id="antigravity"
              url={stage.url}
              error={inputError}
              busy={submitting}
              onSubmit={onSubmit}
              onCancel={onCancel}
            />
            <CopyLink url={stage.url} />
          </div>
        )
      case 'finishing':
        return (
          <div className="space-y-2">
            <Spinner testid={`${AGY}.finishing`} label="Antigravity is finishing the sign-in…" />
            <div className="text-[11px] text-text-muted">
              You can close this; Antigravity finishes on its own.
            </div>
          </div>
        )
      case 'done':
        return (
          <DoneStage
            signedInAs={null}
            plan={stage.plan}
            feeds={AGY_FEEDS}
            retries={retries}
            onRetry={onRetry}
          />
        )
      case 'failed':
        return (
          <div className="space-y-3">
            <OAuthOutcomeNotice kind="error" message={stage.error} id="antigravity" />
            <Button variant="primary" testid={`${AGY}.restart`} onClick={onStart}>
              Start again
            </Button>
          </div>
        )
    }
  }

  return (
    <DialogFrame
      dataId={PROVIDER}
      onClose={onClose}
      heading={<ProviderHeading providerId={PROVIDER} feeds={AGY_FEEDS} />}
    >
      <div data-testid={AGY} data-stage={stage.kind}>
        {body()}
      </div>
    </DialogFrame>
  )
}
