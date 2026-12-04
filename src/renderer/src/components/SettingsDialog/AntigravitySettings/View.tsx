/**
 * Settings › Antigravity, one pure body per group (S7 Part C). Props in, DOM out: the containers
 * in `AntigravitySettings.tsx` read the shared status, the harness snapshot and the catalog.
 *
 * Test ids (ADR-027): every body's outermost element is `AntigravitySettings`, told apart by
 * `data-id` (its group); parts are `AntigravitySettings.<part>`.
 */
import type { AuthStatus, ModelInfo } from '../../../../../shared/types'
import type { HarnessRowLine } from '../harness-view'
import { Button, SettingRow } from '../settings-controls'

const ROOT = 'AntigravitySettings'

const TONE_CLASS: Record<HarnessRowLine['tone'], string> = {
  normal: 'text-text-secondary',
  warning: 'text-warning',
  danger: 'text-danger'
}

// ── Harness ──────────────────────────────────────────────────────────

export interface AntigravityHarnessViewProps {
  /** Null while the harness snapshot has not loaded. */
  line: HarnessRowLine | null
  onManage: () => void
}

/** Which agy runs (version, source) or why none does, with a link to Harnesses › Installed. */
export function AntigravityHarnessView({
  line,
  onManage
}: AntigravityHarnessViewProps): React.JSX.Element {
  return (
    <div data-testid={ROOT} data-id="harness" className="divide-y divide-border/55">
      <SettingRow label="Antigravity CLI">
        <span
          data-testid={`${ROOT}.version`}
          data-state={line?.state ?? 'loading'}
          title={line?.title}
          className={`text-[12px] tabular-nums truncate ${line ? TONE_CLASS[line.tone] : 'text-text-secondary'}`}
        >
          {line?.text ?? 'Loading…'}
        </span>
        <Button variant="link" testid={`${ROOT}.manage`} onClick={onManage}>
          Manage
        </Button>
      </SettingRow>
    </div>
  )
}

// ── Sign-in ──────────────────────────────────────────────────────────

export type AgySignInState = 'signed-in' | 'signed-out' | 'unknown' | 'not-installed' | 'loading'

export function agySignInState(signIn: AuthStatus | undefined): AgySignInState {
  if (!signIn) return 'loading'
  if (signIn.notInstalled) return 'not-installed'
  if (signIn.authState === 'authenticated') return 'signed-in'
  if (signIn.authState === 'unauthenticated') return 'signed-out'
  return 'unknown'
}

function signInText(
  state: AgySignInState,
  signIn: AuthStatus | undefined
): {
  label: string
  description?: string
} {
  switch (state) {
    case 'signed-in':
      return {
        label: signIn?.label ? `Signed in · ${signIn.label}` : 'Signed in',
        description: 'Antigravity keeps its own sign-in; ClaudeUI never reads it.'
      }
    case 'signed-out':
      return { label: 'Signed out', description: signIn?.error }
    case 'not-installed':
      return { label: 'Antigravity is not installed' }
    case 'loading':
      return { label: 'Checking…' }
    case 'unknown':
      return {
        label: 'Not known',
        description: signIn?.error ?? 'ClaudeUI has not asked Antigravity yet.'
      }
  }
}

export interface AntigravitySignInViewProps {
  /** Undefined until the first status answer. */
  signIn: AuthStatus | undefined
  /** The status could not be read. */
  error: string | null
  /** Open Models & providers › Subscriptions, where the sign-in and Check again live. */
  onOpenSubscriptions: () => void
}

/**
 * One line: the sign-in as agy last answered it, and the way to Subscriptions, where Sign in and
 * Check again are (owner ruling 2026-12-04: agy's sign-in sits with Claude's and ChatGPT's).
 */
export function AntigravitySignInView({
  signIn,
  error,
  onOpenSubscriptions
}: AntigravitySignInViewProps): React.JSX.Element {
  const state = agySignInState(signIn)
  const { label, description } = signInText(state, signIn)
  return (
    <div data-testid={ROOT} data-id="account" className="divide-y divide-border/55">
      <SettingRow
        testid={`${ROOT}.signInState`}
        dataId={state}
        label={label}
        description={description}
        error={error ?? undefined}
        errorTestid={`${ROOT}.error`}
      >
        <Button variant="link" testid={`${ROOT}.openSubscriptions`} onClick={onOpenSubscriptions}>
          Sign-in in Subscriptions
        </Button>
      </SettingRow>
    </div>
  )
}

// ── Models ───────────────────────────────────────────────────────────

export interface AntigravityModelsViewProps {
  /** Null while loading. */
  models: ModelInfo[] | null
  signedOut: boolean
  checking: boolean
  onRefresh: () => void
}

export function AntigravityModelsView({
  models,
  signedOut,
  checking,
  onRefresh
}: AntigravityModelsViewProps): React.JSX.Element {
  const empty =
    models === null
      ? 'Loading…'
      : signedOut
        ? 'Sign in to Antigravity to see its models.'
        : 'Antigravity has not listed its models yet.'
  return (
    <div data-testid={ROOT} data-id="models" className="divide-y divide-border/55">
      <SettingRow
        label="Models Antigravity offers"
        description="As Antigravity last listed them for this account."
      >
        <Button testid={`${ROOT}.refreshModels`} onClick={onRefresh} disabled={checking}>
          {checking ? 'Refreshing…' : 'Refresh'}
        </Button>
      </SettingRow>
      {models !== null && models.length > 0 ? (
        <ul data-testid={`${ROOT}.modelsList`} className="divide-y divide-border/55">
          {models.map((model) => (
            <li
              key={model.value}
              data-testid={`${ROOT}.model`}
              data-id={model.value}
              className="flex items-baseline gap-2 px-3.5 py-2 text-[13px]"
            >
              <span className="text-text-primary truncate">{model.displayName}</span>
              <span className="text-[11.5px] text-text-muted font-mono truncate">
                {model.value}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <SettingRow testid={`${ROOT}.modelsEmpty`} dimmed description={empty} />
      )}
    </div>
  )
}

// ── Conversations ────────────────────────────────────────────────────

export interface AntigravityConversationsViewProps {
  /** Undefined until the first status answer. */
  listProblem: string | null | undefined
}

export function AntigravityConversationsView({
  listProblem
}: AntigravityConversationsViewProps): React.JSX.Element {
  return (
    <div data-testid={ROOT} data-id="conversations" className="divide-y divide-border/55">
      {listProblem ? (
        <SettingRow
          testid={`${ROOT}.listProblem`}
          label="Conversations are not listed"
          error={listProblem}
        />
      ) : (
        <SettingRow
          testid={`${ROOT}.listOk`}
          label="Conversation list"
          description={
            listProblem === undefined
              ? 'Loading…'
              : "Listed from Antigravity's own conversations, in the sidebar."
          }
        />
      )}
    </div>
  )
}

// ── Approval hook ────────────────────────────────────────────────────

export interface AntigravityHookViewProps {
  /** Undefined until the first status answer; null when the gemini dir cannot be resolved. */
  hooksFile: string | null | undefined
}

export function AntigravityHookView({ hooksFile }: AntigravityHookViewProps): React.JSX.Element {
  const file = hooksFile ?? "Antigravity's config/hooks.json"
  return (
    <div data-testid={ROOT} data-id="hook" className="divide-y divide-border/55">
      <SettingRow
        label="Approval hook"
        description={
          <>
            ClaudeUI adds an inert entry to{' '}
            <code data-testid={`${ROOT}.hookFile`} className="font-mono text-[11.5px] break-all">
              {hooksFile === undefined ? '…' : file}
            </code>
            ; outside ClaudeUI it does nothing.
          </>
        }
      />
    </div>
  )
}
