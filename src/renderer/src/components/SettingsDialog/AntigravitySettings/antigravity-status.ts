/**
 * The one `antigravity:status` answer Settings › Antigravity's groups share: Sign-in,
 * Conversations and Approval hook read it, and Check again (from Sign-in or Models' Refresh)
 * updates every group at once. The first mounted group loads it and follows the host's
 * `provider:auth-resolved` for agy and `engine:models-changed` for agy (a sign-in seen in a session
 * or a catalog that filled); the last one unmounted stops following.
 */
import { useSyncExternalStore } from 'react'
import { onSyncEvent } from '../../../../../core/shared/sync/client-registry'
import type { AntigravityStatus } from '../../../../../shared/types/api/antigravity'
import { useSessionStore } from '../../../stores/session-store'
import { ipcErrorMessage } from '../../../utils/ipc-error'

export interface AntigravityPageState {
  /** Null until the first answer. */
  status: AntigravityStatus | null
  /** Check again is in flight. */
  checking: boolean
  /** The last read or re-check could not be made (the channel failed, not agy). */
  error: string | null
}

const INITIAL: AntigravityPageState = { status: null, checking: false, error: null }

let state: AntigravityPageState = INITIAL
const listeners = new Set<() => void>()
let stopFollowing: (() => void) | null = null
/** Bumped by every read: an older answer never overwrites a newer one. */
let readSeq = 0

function set(patch: Partial<AntigravityPageState>): void {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

/** Re-read the status (never starts agy). */
export async function loadAntigravityStatus(): Promise<void> {
  const seq = ++readSeq
  try {
    const status = await window.api.antigravityStatus()
    if (seq === readSeq) set({ status, error: null })
  } catch (err) {
    if (seq === readSeq) set({ error: ipcErrorMessage(err) })
  }
}

/**
 * Check again: the host asks agy for the sign-in, the catalog and the list, and answers the new
 * status. The models are re-read after it, here and in this client's model picker.
 */
export async function recheckAntigravity(): Promise<void> {
  if (state.checking) return
  set({ checking: true })
  const seq = ++readSeq
  try {
    const status = await window.api.antigravityRecheck()
    if (seq === readSeq) set({ status, error: null })
  } catch (err) {
    if (seq === readSeq) set({ error: ipcErrorMessage(err) })
  } finally {
    set({ checking: false })
    useSessionStore.getState().reloadEngineModels('antigravity')
  }
}

function follow(): () => void {
  void loadAntigravityStatus()
  const offs = [
    onSyncEvent('provider:auth-resolved', ({ providerId }) => {
      if (providerId.startsWith('antigravity:')) void loadAntigravityStatus()
    }),
    onSyncEvent('engine:models-changed', ({ engineId }) => {
      if (engineId === 'antigravity') void loadAntigravityStatus()
    })
  ]
  return () => {
    for (const off of offs) off()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (listeners.size === 1) stopFollowing = follow()
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      stopFollowing?.()
      stopFollowing = null
    }
  }
}

const snapshot = (): AntigravityPageState => state

/** The shared state; mounting the first user loads it. */
export function useAntigravityStatus(): AntigravityPageState {
  return useSyncExternalStore(subscribe, snapshot)
}

/** Test seam: back to nothing known, no listeners. */
export function resetAntigravityStatusForTests(): void {
  stopFollowing?.()
  stopFollowing = null
  listeners.clear()
  state = INITIAL
  readSeq = 0
}
