import { useEffect, useRef, useState } from 'react'

/**
 * `value`, changing at most once per `intervalMs` while `enabled`: a trailing-edge
 * throttle, so the latest value always lands within one interval. With `enabled`
 * false it is `value` itself, at once — which is how a streaming block shows its
 * final text the moment it seals. For a render too costly to repeat per token
 * (a markdown re-parse of a growing message).
 */
export function useThrottledValue<T>(value: T, intervalMs: number, enabled: boolean): T {
  const [shown, setShown] = useState(value)
  const [wasEnabled, setWasEnabled] = useState(enabled)
  const lastShownAt = useRef(0)

  // Adjusted during render, not in an effect: a block that starts throttling must
  // not paint a value left over from before.
  if (enabled !== wasEnabled) {
    setWasEnabled(enabled)
    if (enabled) setShown(value)
  }

  useEffect(() => {
    if (!enabled || Object.is(shown, value)) return
    const show = (): void => {
      lastShownAt.current = Date.now()
      setShown(value)
    }
    const wait = intervalMs - (Date.now() - lastShownAt.current)
    if (wait <= 0) {
      show()
      return
    }
    const id = setTimeout(show, wait)
    return () => clearTimeout(id)
  }, [value, shown, enabled, intervalMs])

  return enabled ? shown : value
}
