/**
 * @vitest-environment node
 *
 * What ships (ADR-082 §8, amending ADR-061): Claude Code is the one bundled
 * harness — its Bun binary and version metadata, and since ADR-098 no loose
 * native addons (voice captures in the renderer). opencode, pi and
 * Antigravity are downloaded into ClaudeUI's managed store, so no package,
 * release zip or server tarball may carry their `vendor/<id>-cli` directories,
 * and `postinstall` installs their tested versions for development on supported hosts.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import pkg from '../../../../package.json'

const ROOT = join(__dirname, '..', '..', '..', '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')
const UNBUNDLED = /\b(?:opencode|pi|antigravity)-cli\b/

interface ExtraResource {
  from: string
  to: string
  filter?: string[]
}

describe('electron-builder.yml', () => {
  const config = parse(read('electron-builder.yml')) as {
    extraResources: ExtraResource[]
    asarUnpack: string[]
  }

  it('ships Claude Code — binary and version metadata only — and no other harness', () => {
    const froms = config.extraResources.map((r) => r.from)
    expect(froms.filter((from) => from.startsWith('vendor/'))).toEqual(['vendor/claude-cli'])
    expect(froms.filter((from) => UNBUNDLED.test(from))).toEqual([])
    const claude = config.extraResources.find((r) => r.from === 'vendor/claude-cli')!
    expect(claude.to).toBe('claude-cli')
    expect(claude.filter).toEqual(expect.arrayContaining(['bun-claude*', 'version.json']))
    // ADR-098: nothing loads a loose `.node` addon — cli.js loads its own from
    // inside the Bun binary, and voice capture moved into the renderer.
    expect(claude.filter?.some((pattern) => pattern.includes('.node'))).toBe(false)
  })

  it("unpacks resources/, so opencode can load ClaudeUI's directory plugin from disk (ADR-097 §4)", () => {
    // opencode 2.x reads a plugin DIRECTORY (index.js + package.json); a path
    // inside app.asar is not a directory to the external process.
    expect(config.asarUnpack).toContain('resources/**')
    expect(() => read('resources/opencode/claudeui-xeng/index.js')).not.toThrow()
    expect(() => read('resources/opencode/claudeui-xeng/package.json')).not.toThrow()
  })

  it('ships the one UI build inside the asar, with no separate web copy', () => {
    // RemoteServer serves web.html + assets/ out of out/renderer, read through the
    // asar (remote-server getWebClientDir) — a second copy would be dead weight.
    expect(config.extraResources.map((r) => r.to)).not.toContain('web')
  })

  it('keeps a stale pre-one-bundle out/web build out of the asar', () => {
    const files = (parse(read('electron-builder.yml')) as { files: string[] }).files
    expect(files).toContain('!out/web/**')
  })

  it('names no unbundled harness directory anywhere', () => {
    const text = read('electron-builder.yml')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n')
    expect(text).not.toMatch(UNBUNDLED)
  })
})

describe('release workflows', () => {
  it.each([
    '.github/workflows/ci.yml',
    '.github/workflows/pre-release.yml',
    '.github/workflows/release.yml'
  ])('%s copies or caches no vendored opencode, pi or Antigravity', (file) => {
    expect(read(file)).not.toMatch(/vendor\/(?:opencode|pi|antigravity)-cli/)
  })
})

describe('postinstall', () => {
  it('runs the postinstall build target, which installs the three unbundled harnesses into the managed store', async () => {
    expect(pkg.scripts.postinstall).toBe('node scripts/build.mjs postinstall')
    const { targets }: any = await import('../../../../scripts/lib/build-targets.mjs')
    const built = targets({ quiet: true, childEnv: {} })
    const group = built.postinstall.find((s: any) => s.parallel)
    for (const id of ['opencode', 'pi', 'antigravity'] as const) {
      const ensure = `ensure-${id}` as const
      const update = `update-${id}` as const
      const member = group.parallel.find((m: any) => m.label === ensure)
      expect(member.steps).toEqual([['bun', [`scripts/${ensure}.mjs`, '--quiet']]])
      expect(built[ensure]).toEqual([member])
      expect(built[update][0].steps).toEqual([
        ['bun', [`scripts/${ensure}.mjs`, '--quiet', '--force']]
      ])
      expect(pkg.scripts[ensure]).toBe(`node scripts/build.mjs ${ensure}`)
      expect(pkg.scripts[update]).toBe(`node scripts/build.mjs ${update}`)
    }
  })
})
