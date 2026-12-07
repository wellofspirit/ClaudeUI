/**
 * Layer 1: Unit tests for EngineLogo.
 *
 * Asserts that the correct SVG mark is rendered for each engineId:
 * - 'claude' → svg with aria-label="Claude"
 * - 'opencode' → svg with aria-label="opencode"
 * - 'pi' → svg with aria-label="pi"
 *
 * The mark is selected via the ENGINE_MARK table keyed by engineId.
 */

import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { EngineLogo } from '../EngineLogo'

describe('EngineLogo', () => {
  it('renders the Claude mark for engineId="claude"', () => {
    const { container } = render(<EngineLogo engineId="claude" size={12} className="" />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg!.getAttribute('aria-label')).toBe('Claude')
  })

  it('renders the opencode mark for engineId="opencode"', () => {
    const { container } = render(<EngineLogo engineId="opencode" size={12} className="" />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg!.getAttribute('aria-label')).toBe('opencode')
  })

  it('renders the pi mark for engineId="pi"', () => {
    const { container } = render(<EngineLogo engineId="pi" size={12} className="" />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg!.getAttribute('aria-label')).toBe('pi')
  })

  it('renders a neutral monochrome mark for engineId="antigravity", not the unknown-engine ring', () => {
    const { container } = render(<EngineLogo engineId="antigravity" size={12} className="" />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg!.getAttribute('aria-label')).toBe('Antigravity')
    expect(svg!.getAttribute('data-engine')).toBe('antigravity')
    // Its own glyph (the chevron), drawn in currentColor only.
    expect(container.querySelectorAll('path')).toHaveLength(1)
    for (const el of container.querySelectorAll('path, circle')) {
      expect(el.getAttribute('stroke')).toBe('currentColor')
    }
  })

  it('uses the provided size for all marks', () => {
    const { container: claudeContainer } = render(
      <EngineLogo engineId="claude" size={20} className="" />
    )
    const { container: opencodeContainer } = render(
      <EngineLogo engineId="opencode" size={20} className="" />
    )
    const { container: piContainer } = render(<EngineLogo engineId="pi" size={20} className="" />)
    expect(claudeContainer.querySelector('svg')!.getAttribute('width')).toBe('20')
    expect(opencodeContainer.querySelector('svg')!.getAttribute('width')).toBe('20')
    expect(piContainer.querySelector('svg')!.getAttribute('width')).toBe('20')
  })

  it('passes className through to the svg element', () => {
    const { container } = render(
      <EngineLogo engineId="opencode" size={12} className="my-custom-class" />
    )
    expect(container.querySelector('svg')!.getAttribute('class')).toContain('my-custom-class')
  })

  it('opencode mark uses currentColor (no hardcoded fill color)', () => {
    const { container } = render(<EngineLogo engineId="opencode" size={12} className="" />)
    const paths = container.querySelectorAll('path')
    // Both paths must reference currentColor, not a hex/named color
    for (const path of paths) {
      const fill = path.getAttribute('fill')
      expect(fill).toBe('currentColor')
    }
  })

  it('opencode svg has viewBox 0 0 512 512', () => {
    const { container } = render(<EngineLogo engineId="opencode" size={12} className="" />)
    expect(container.querySelector('svg')!.getAttribute('viewBox')).toBe('0 0 512 512')
  })

  it('pi mark uses currentColor (no hardcoded fill color)', () => {
    const { container } = render(<EngineLogo engineId="pi" size={12} className="" />)
    const paths = container.querySelectorAll('path')
    expect(paths).toHaveLength(2)
    for (const path of paths) {
      expect(path.getAttribute('fill')).toBe('currentColor')
    }
  })

  it('pi svg preserves the supplied logo viewBox', () => {
    const { container } = render(<EngineLogo engineId="pi" size={12} className="" />)
    expect(container.querySelector('svg')!.getAttribute('viewBox')).toBe('0 0 800 800')
  })
})

describe('EngineLogo — an engine this build no longer has', () => {
  it('renders a generic mark labelled "Codex (removed)" for a stored engineId="codex"', () => {
    const { container } = render(<EngineLogo engineId="codex" size={12} className="" />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg!.getAttribute('aria-label')).toBe('Codex (removed)')
    expect(svg!.getAttribute('data-engine')).toBe('codex')
  })

  it('does not throw for an empty id', () => {
    const { container } = render(<EngineLogo engineId="" size={12} className="" />)
    expect(container.querySelector('svg')!.getAttribute('aria-label')).toBe('Unknown engine')
  })
})
