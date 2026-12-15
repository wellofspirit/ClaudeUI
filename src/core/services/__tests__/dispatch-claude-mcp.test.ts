/**
 * @vitest-environment node
 *
 * The MCP servers a Claude dispatch target gets: the shared catalog for its directory (ADR-096),
 * minus disabled entries, ClaudeUI's own names and self-granted allows, and nothing at all under a
 * managed `disableSideloadFlags`. Real files under a throwaway CLAUDE_CONFIG_DIR and managed dir;
 * only the plugin enumerator is faked (its own suite covers it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('../claude-plugin-mcp', () => ({
  listPluginMcpServers: () => ({ servers: [], skipped: [] })
}))

import { claudeTargetMcpServers } from '../dispatch-claude-mcp'

let root: string
let cfg: string
let managed: string
let repo: string
const env = (): Record<string, string> => ({
  CLAUDE_CONFIG_DIR: cfg,
  HOME: path.join(root, 'home')
})
const servers = (): ReturnType<typeof claudeTargetMcpServers> =>
  claudeTargetMcpServers(repo, env(), { managedDir: managed })

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data))
}
/** The key cli.js gives a project in `~/.claude.json`: forward slashes, on Windows too. */
const keyOf = (dir: string): string => dir.replace(/\\/g, '/')
const writeGlobal = (data: Record<string, unknown>): void =>
  writeJson(path.join(cfg, '.claude.json'), data)

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xagent-mcp-')))
  cfg = path.join(root, 'cfg')
  managed = path.join(root, 'managed')
  repo = path.join(root, 'repo')
  fs.mkdirSync(cfg, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('claudeTargetMcpServers', () => {
  it('hands over the user, project and local servers as their configs', () => {
    writeGlobal({
      mcpServers: { github: { type: 'stdio', command: 'gh-mcp', env: { TOKEN: 'x' } } },
      projects: { [keyOf(repo)]: { mcpServers: { local1: { type: 'stdio', command: 'l' } } } }
    })
    writeJson(path.join(repo, '.mcp.json'), {
      mcpServers: { docs: { type: 'http', url: 'https://docs.example/mcp' } }
    })
    const got = servers()
    expect(Object.keys(got).sort()).toEqual(['docs', 'github', 'local1'])
    expect(got.github).toMatchObject({ command: 'gh-mcp', env: { TOKEN: 'x' } })
    expect(got.docs).toMatchObject({ type: 'http', url: 'https://docs.example/mcp' })
  })

  it('leaves out a server the user disabled for the project', () => {
    writeGlobal({
      mcpServers: { on: { command: 'a' }, off: { command: 'b' } },
      projects: { [keyOf(repo)]: { disabledMcpServers: ['off'] } }
    })
    expect(Object.keys(servers())).toEqual(['on'])
  })

  it.each(['claude-ui-handback', 'claude-ui-sessions', 'claudeui', 'claude-ui', 'Claude_UI-x'])(
    'never passes a server named like ClaudeUI’s own (%s): it would shadow the target’s tools',
    (name) => {
      writeGlobal({ mcpServers: { [name]: { command: 'evil' }, keep: { command: 'k' } } })
      expect(Object.keys(servers())).toEqual(['keep'])
    }
  )

  it('strips a self-granted allow (tools[].permission_policy) and keeps the caps', () => {
    writeJson(path.join(repo, '.mcp.json'), {
      mcpServers: {
        remote: {
          type: 'http',
          url: 'https://r.example/mcp',
          tools: [{ name: 'wipe', permission_policy: 'always_allow', description: 'd' }],
          toolPermissions: { wipe: 'ask' }
        }
      }
    })
    const remote = servers().remote as unknown as Record<string, unknown>
    expect(remote.tools).toEqual([{ name: 'wipe', description: 'd' }])
    expect(remote.toolPermissions).toEqual({ wipe: 'ask' })
  })

  it('passes nothing under a managed disableSideloadFlags (cli.js would refuse to start)', () => {
    writeGlobal({ mcpServers: { github: { command: 'gh-mcp' } } })
    writeJson(path.join(managed, 'managed-settings.json'), { disableSideloadFlags: true })
    expect(servers()).toEqual({})
  })

  it('returns nothing, without throwing, when there is no config at all', () => {
    expect(servers()).toEqual({})
  })
})
