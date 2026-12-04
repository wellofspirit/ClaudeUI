/**
 * EngineLogo — a small inline SVG mark identifying a session's engine.
 *
 * Claude: simplified Anthropic logomark, tinted #D97757 (Claude orange)
 * opencode / pi: monochrome marks that inherit currentColor (theme-adaptive)
 * Antigravity: a generic monochrome glyph, not Google's artwork (ADR-124)
 *
 * Sizes: 'sm' (12px, sidebar rows), 'md' (14px, TopBar), 'lg' (16px, other uses)
 */

import type { EngineId } from '../../../../shared/types'
import { engineLabelOf, isEngineId } from '../../../../shared/engine-label'

interface EngineLogoProps {
  /** A stored value may name an engine that no longer exists: it gets a generic mark. */
  engineId: string
  /** Tailwind/inline class passthrough for positioning, margin, etc. */
  className?: string
  /** px size of the icon. Default: 12 */
  size?: number
  /** data-testid override (ADR-027). Defaults to "EngineLogo"; carries data-engine. */
  testid?: string
}

export function EngineLogo({
  engineId,
  className = '',
  size = 12,
  testid = 'EngineLogo'
}: EngineLogoProps): React.JSX.Element {
  if (!isEngineId(engineId)) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={className}
        aria-label={engineLabelOf(engineId)}
        data-testid={testid}
        data-engine={engineId}
        style={{ flexShrink: 0 }}
      >
        <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2" />
      </svg>
    )
  }
  const Mark = ENGINE_MARK[engineId]
  return <Mark size={size} className={className} testid={testid} engineId={engineId} />
}

// ── Claude mark ───────────────────────────────────────────────────────────────
// The Claude sunburst logomark (canonical path from Simple Icons), tinted with
// Claude orange (#D97757).

function ClaudeMark({
  size,
  className,
  testid,
  engineId
}: {
  size: number
  className: string
  testid: string
  engineId: EngineId
}): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="Claude"
      data-testid={testid}
      data-engine={engineId}
      style={{ flexShrink: 0 }}
    >
      <path
        d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"
        fill="#D97757"
      />
    </svg>
  )
}

// ── opencode mark ─────────────────────────────────────────────────────────────
// Monochrome geometric logomark: an outer frame with a centred inset block.
// Uses currentColor so it inherits the parent's text color (theme-adaptive).

function OpencodeMark({
  size,
  className,
  testid,
  engineId
}: {
  size: number
  className: string
  testid: string
  engineId: EngineId
}): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="opencode"
      data-testid={testid}
      data-engine={engineId}
      style={{ flexShrink: 0 }}
    >
      {/* Outer frame with square cutout */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z"
        fill="currentColor"
      />
      {/* Inset block — dimmed to create depth */}
      <path d="M320 224V352H192V224H320Z" fill="currentColor" fillOpacity={0.45} />
    </svg>
  )
}

// ── pi mark ───────────────────────────────────────────────────────────────────
// Official block-form mark, adapted from pi-logo-on-dark.svg. The source uses
// white; currentColor keeps it legible across all application themes.

function PiMark({
  size,
  className,
  testid,
  engineId
}: {
  size: number
  className: string
  testid: string
  engineId: EngineId
}): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 800 800"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="pi"
      data-testid={testid}
      data-engine={engineId}
      style={{ flexShrink: 0 }}
    >
      <path
        fill="currentColor"
        fillRule="evenodd"
        d="M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z"
      />
      <path fill="currentColor" d="M517.36 400H634.72V634.72H517.36Z" />
    </svg>
  )
}

// ── Antigravity mark ──────────────────────────────────────────────────────────
// A neutral glyph drawn here (a ring around an upward chevron), not Antigravity's
// or Google's artwork: ClaudeUI does not present itself with their branding.

function AntigravityMark({
  size,
  className,
  testid,
  engineId
}: {
  size: number
  className: string
  testid: string
  engineId: EngineId
}): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="Antigravity"
      data-testid={testid}
      data-engine={engineId}
      style={{ flexShrink: 0 }}
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" />
      <path
        d="M8 14.5L12 10.5L16 14.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

// Engine → SVG mark. `satisfies Record<EngineId, …>` makes a new engine a
// compile error until its mark is added (rather than silently rendering Claude).
type EngineMarkProps = { size: number; className: string; testid: string; engineId: EngineId }
const ENGINE_MARK = {
  claude: ClaudeMark,
  opencode: OpencodeMark,
  pi: PiMark,
  antigravity: AntigravityMark
} satisfies Record<EngineId, (props: EngineMarkProps) => React.JSX.Element>
