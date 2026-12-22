/**
 * useThrottledValue: while enabled the value changes at most once per interval and
 * the latest one always lands; disabled, it is the value itself at once.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useThrottledValue } from '../useThrottledValue'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const INTERVAL = 100

function setup(initial: string, enabled: boolean) {
  return renderHook(
    ({ value, on }: { value: string; on: boolean }) => useThrottledValue(value, INTERVAL, on),
    { initialProps: { value: initial, on: enabled } }
  )
}

describe('useThrottledValue', () => {
  it('passes every value through when disabled', () => {
    const { result, rerender } = setup('a', false)
    rerender({ value: 'ab', on: false })
    expect(result.current).toBe('ab')
    rerender({ value: 'abc', on: false })
    expect(result.current).toBe('abc')
  })

  it('shows at most one new value per interval while enabled, then the latest', () => {
    const { result, rerender } = setup('', true)
    const seen = new Set<string>([result.current])
    let text = ''
    // 60 appends 5 ms apart = 300 ms of a fast stream.
    for (let i = 0; i < 60; i++) {
      text += 'x'
      rerender({ value: text, on: true })
      seen.add(result.current)
      act(() => {
        vi.advanceTimersByTime(5)
      })
      seen.add(result.current)
    }
    act(() => {
      vi.advanceTimersByTime(INTERVAL)
    })
    expect(result.current).toBe(text)
    // Leading change + one per 100 ms over 300 ms + the trailing one, not 60.
    expect(seen.size).toBeLessThanOrEqual(6)
    expect(seen.size).toBeGreaterThanOrEqual(3)
  })

  it('shows the final value at once when it stops being enabled (the seal)', () => {
    const { result, rerender } = setup('a', true)
    rerender({ value: 'ab', on: true })
    rerender({ value: 'abc', on: true })
    expect(result.current).not.toBe('abc')
    rerender({ value: 'abc!', on: false })
    expect(result.current).toBe('abc!')
  })

  it('never paints a stale value when it starts throttling', () => {
    const { result, rerender } = setup('old', false)
    rerender({ value: 'new', on: false })
    rerender({ value: 'newer', on: true })
    expect(result.current).toBe('newer')
  })
})
