/**
 * The app theme on `<html data-theme>`, plus a per-client copy of the last one
 * applied.
 *
 * The theme is a host setting that reaches a remote browser only with the
 * full-state snapshot, which needs a signed-in connection. The screens before
 * that (sign-in, enrolment, "connecting") would otherwise render in the default
 * dark tokens on a fresh load but in the real theme after a reconnect, because
 * `data-theme` outlives the app unmounting. The copy lets the web entry apply
 * the theme before the first paint, so both paths look the same.
 *
 * localStorage, per origin: the theme is not sensitive, and a stale copy only
 * lasts until the snapshot applies the real one. Storage that is missing or
 * throws means the default theme until then.
 */
import type { ThemeId } from '../../../shared/app-settings'

const KEY = 'claudeui.theme'

/** Every theme, so a value read back from storage can be checked. */
const KNOWN: Record<ThemeId, true> = { dark: true, light: true, monokai: true }

function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && Object.hasOwn(KNOWN, value)
}

function setThemeAttribute(theme: ThemeId): void {
  if (theme === 'dark') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = theme
}

export function applyTheme(theme: ThemeId): void {
  setThemeAttribute(theme)
  try {
    localStorage.setItem(KEY, theme)
  } catch {
    /* private window or blocked storage: the next fresh load starts on the default */
  }
}

/** Applies the last theme this client saw, if any. Call before the first render. */
export function restoreCachedTheme(): void {
  let cached: string | null
  try {
    cached = localStorage.getItem(KEY)
  } catch {
    return
  }
  if (isThemeId(cached)) setThemeAttribute(cached)
}
