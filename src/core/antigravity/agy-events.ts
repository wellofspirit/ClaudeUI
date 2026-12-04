/**
 * Antigravity's sign-in and model-catalog signals as host events (S6 Parts D and E), wired by
 * boot for both hosts (`src/core/boot/core-services.ts`). Kept here, free of the sync layer, so
 * the wiring has a spec; `emit` is boot's `emitEvent`.
 *
 * - The catalog filled after a client was answered an empty one, or changed under clients holding
 *   another (`onAgyCatalogRecovered`) → `engine:models-changed {engineId:'antigravity'}`: every
 *   client reloads its models (ADR-092, "A degraded catalog heals itself and says so").
 * - agy is signed in again after it said signed out (`onAgySignInResolved`) →
 *   `provider:auth-resolved {providerId:'antigravity:google'}`, ADR-070 §2's one resolution
 *   signal (ClaudeUI stored nothing: agy holds its own sign-in). A sign-in may be another account,
 *   so the catalog is asked again at its next read (a live session's own answer refills it first).
 * - A harness change (`harness/catalog-invalidation.ts`): the catalog is asked again, and both
 *   failure back-offs restart; a believed sign-in or sign-out stands.
 */
import type { EmitEvent } from '../shared/sync/events'
import { onAgySignInResolved, resetAgyProbeBackoff } from './agy-probe'
import { AGY_AUTH_PROVIDER_ID } from './agy-session-config'
import { invalidateAgyModelCache, onAgyCatalogRecovered } from './model-discovery'

/** Subscribe boot's emitter to the two signals; returns the unsubscribe function (tests). */
export function startAgyAccountEvents(emit: EmitEvent): () => void {
  const send: EmitEvent = (channel, args) => {
    try {
      emit(channel, args)
    } catch {
      // No subscriber can take it (shutdown): the next read is the truth.
    }
  }
  const offCatalog = onAgyCatalogRecovered(() =>
    send('engine:models-changed', [{ engineId: 'antigravity' }])
  )
  const offSignIn = onAgySignInResolved(() => {
    send('provider:auth-resolved', [{ providerId: AGY_AUTH_PROVIDER_ID }])
    invalidateAgyModelCache()
  })
  return () => {
    offCatalog()
    offSignIn()
  }
}

/** The agy ClaudeUI runs changed (`startCatalogInvalidation`'s `antigravity` entry). */
export function agyHarnessChanged(): void {
  invalidateAgyModelCache()
  resetAgyProbeBackoff()
}
