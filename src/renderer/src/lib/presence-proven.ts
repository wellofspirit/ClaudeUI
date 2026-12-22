/**
 * "The host just accepted a fresh presence proof", said once to whoever cares.
 *
 * A proof arms the CONNECTION, not the surface that asked for it, but only that
 * surface sees the verdict. Any other one gating on an availability answer taken
 * earlier would keep its prompt up and ask for a second proof of the same thing.
 * `StepUpPrompt` runs every ceremony, so it is the one place that announces.
 *
 * A cue to ask the host again, never a grant: listeners re-query.
 */
const listeners = new Set<() => void>()

export function onPresenceProven(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export function announcePresenceProven(): void {
  for (const cb of [...listeners]) cb()
}
