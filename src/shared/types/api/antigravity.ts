import type { AuthStatus } from '../auth'

/**
 * What Settings › Antigravity shows about agy that the harness snapshot and the model catalog do
 * not (`antigravity:status`). Version and install source come from `harness:state`; the models
 * from `session:get-engine-models`.
 */
export interface AntigravityStatus {
  /**
   * The sign-in as last known (`agyAuthStatus` over the believed probe answer and the plan agy
   * last named). `unknown` with no `error` when nothing has been asked yet.
   */
  signIn: AuthStatus
  /** Why agy's conversations are not listed right now; null when the last listing answered. */
  listProblem: string | null
  /**
   * agy's global hooks file, `<gemini-dir>/config/hooks.json` (the `CLAUDEUI_AGY_GEMINI_DIR`
   * override when set), where ClaudeUI keeps its inert entry; null when the gemini dir cannot be
   * resolved (a relative override).
   */
  hooksFile: string | null
}

/** Settings › Antigravity (`config`, both transports). */
export interface AntigravityAPI {
  /** The page's status. Never starts agy: it reads what ClaudeUI already knows. */
  antigravityStatus(): Promise<AntigravityStatus>
  /**
   * "Check again": forget a believed sign-out and every back-off, then ask agy for the sign-in,
   * the model catalog and the conversation list (one auxiliary agy serves all three), and answer
   * the new status. Re-read the models afterwards.
   */
  antigravityRecheck(): Promise<AntigravityStatus>
}
