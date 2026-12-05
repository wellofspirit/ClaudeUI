import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { McpServerConfig } from '../../../shared/types'
import type { CatalogEntry } from '../../services/claude-mcp-catalog'
import { PERSISTED_SESSIONS_DIR } from '../../services/persisted-sessions-dir'
import { collectClaudeMcpForAgy } from '../agy-mcp-bridge'

const resolveCatalog = (servers: Record<string, McpServerConfig>, disabled?: string) => () => ({
  servers: Object.fromEntries(
    Object.entries(servers).map(([name, config]): [string, CatalogEntry] => [
      name,
      { name, claudeName: name, config, source: 'user', disabled: name === disabled }
    ])
  ),
  skipped: []
})

describe('collectClaudeMcpForAgy: no persisted credential-bearing catalog entries', () => {
  afterEach(() => vi.unstubAllEnvs())
  it.each<[string, string[]]>([
    ['npx', ['-y', '@modelcontextprotocol/server-sequential-thinking']],
    ['node', ['/Users/daniel/work/my-mcp-server/dist/index.js']],
    ['uv', ['--directory', '/Users/daniel/work/mcp-servers/weather', 'run', 'weather.py']],
    ['npx', ['-y', '--package=task-master-ai', 'task-master-ai']],
    ['node', ['server.js', '--disk-cache']],
    ['node', ['server.js', '--max-tokens', '4096']],
    ['npx', ['-y', 'mcp-keyboard']],
    ['npx', ['-y', '@modelcontextprotocol/server-filesystem', '/project']],
    ['npx', ['@playwright/mcp@latest']],
    ['npx', ['-y', '@modelcontextprotocol/server-memory']],
    ['node', [String.raw`C:\Users\developer\node_modules\my-server\dist\index.js`]]
  ])('passes ordinary literal config: %s %j', (command, args) => {
    const m = collectClaudeMcpForAgy('/project', {
      globalNames: [],
      resolve: resolveCatalog({ sample: { command, args } })
    })
    expect(m.servers).toEqual([{ name: 'sample', command, args, env: [] }])
    expect(m.skipped).toEqual([])
  })

  it('passes a long path with digits only when present, resolving relative to the session cwd', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'agy-catalog-'))
    try {
      const path = './Projects2026/weatherServers/LocalInstallations/bin'
      const collect = () =>
        collectClaudeMcpForAgy(cwd, {
          globalNames: [],
          resolve: resolveCatalog({
            weather: { command: 'uv', args: ['--directory', path, 'run', 'weather.py'] }
          })
        })
      expect(collect().servers).toEqual([])
      await mkdir(join(cwd, path), { recursive: true })
      expect(collect().names).toEqual(['weather'])
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it.each(
    [
      ['--header', 'X-API-Key: abcd1234'],
      ['--header', 'x-api-key:abcd1234'],
      ['api_key:abcd1234'],
      ['--header', 'X-Goog-Api-Key: AIza' + 'x'.repeat(35)],
      ['Server=db;Password=x;'],
      ['mode=safe,x-api-key :short'],
      ['--api-key', 'v'],
      ['--api-key=v'],
      ['--apikey', 'v'],
      ['--token', 'v'],
      ['ghp_example'],
      ['sk-proj-example'],
      ['aG5hQ8u9'.repeat(6)],
      ['Az9+/'.repeat(10)],
      ['a3'.repeat(16)],
      ['GITHUB_TOKEN=v'],
      ['https://localhost/path?api_key=v'],
      ['https://user:pw@localhost'],
      ['Authorization: Bearer v'],
      ['/local/ghp_example/file'],
      ['/local/' + 'z3Q'.repeat(16) + '/file'],
      ['postgresql://user:pw@localhost/db'],
      ['xoxb-example'],
      ['ya29.example'],
      ['--model-key=sk-ant-example'],
      ['wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
      ['AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'],
      ['--auth', 'v'],
      ['--pass', 'v'],
      ['--pat', 'v'],
      ['--bearer', 'v'],
      ['--credentials', 'v'],
      ['/' + 'bCd1/eFg2/'.repeat(5) + 'hIj2']
    ].map((args) => ({ args }))
  )('does not persist credential-bearing argv: $args', ({ args }) => {
    const result = collectClaudeMcpForAgy('/project', {
      globalNames: [],
      resolve: resolveCatalog({ sample: { command: 'node', args } })
    })
    expect(result.servers).toEqual([])
    expect(result.skipped).toEqual([
      { name: 'sample', reason: 'command or arguments may contain credentials' }
    ])
  })

  it.each(['123e4567-e89b-12d3-a456-426614174000', 'AKIAIOSFODNN7EXAMPLE'])(
    'does not reject an identifier (%s) by itself',
    (id) => {
      expect(
        collectClaudeMcpForAgy('/project', {
          globalNames: [],
          resolve: resolveCatalog({ sample: { command: 'node', args: [id] } })
        }).names
      ).toEqual(['sample'])
    }
  )

  it('passes only the unmodified path bindings the catalog injected for a plugin', () => {
    vi.stubEnv('CLAUDE_CODE_PLUGIN_CACHE_DIR', resolve('plugin-cache'))
    const cwd = resolve('project'),
      root = join(cwd, 'plugin')
    const env = {
      CLAUDE_PLUGIN_ROOT: root,
      CLAUDE_PROJECT_DIR: cwd,
      CLAUDE_PLUGIN_DATA: resolve('plugin-cache', 'data', 'sample-market')
    }
    const collect = (bindings: Record<string, string>, source: CatalogEntry['source'] = 'plugin') =>
      collectClaudeMcpForAgy(cwd, {
        globalNames: [],
        resolve: () => ({
          servers: {
            sample: {
              name: 'sample',
              claudeName: 'plugin:sample:sample',
              source,
              plugin: { root, id: 'sample@market' },
              config: { command: 'node', env: bindings }
            }
          },
          skipped: []
        })
      })
    expect(collect(env).servers).toEqual([
      {
        name: 'sample',
        command: 'node',
        args: [],
        env: Object.entries(env).map(([name, value]) => ({ name, value }))
      }
    ])
    for (const result of [
      collect(env, 'user'),
      collect({ ...env, CLAUDE_PLUGIN_OTHER: cwd }),
      collect({ ...env, OTHER: '' }),
      ...Object.keys(env).map((key) => collect({ ...env, [key]: join(cwd, 'overridden') })),
      collect({ ...env, CLAUDE_PLUGIN_DATA: '${OVERRIDE}' })
    ]) {
      expect(result.servers).toEqual([])
      expect(result.skipped).toEqual([
        {
          name: 'sample',
          reason: 'has environment variables other than ClaudeUI-injected plugin paths'
        }
      ])
    }
  })
  it.each<[string, McpServerConfig]>([
    ['withEnv', { command: 'node', env: { KEY: 'short' } }],
    ['expandCommand', { command: '${DIR}/node' }],
    ['expandArg', { command: 'node', args: ['--x=${DIR:-default}'] }],
    ...[
      'sk-short',
      'ghp_short',
      'xoxb-short',
      'a'.repeat(32),
      'AqX1'.repeat(11),
      '--value=ghp_short',
      '--env=MY_API_KEY=short',
      '--auth-token',
      'x7y2'.repeat(11),
      '--value=' + 'AqX1/'.repeat(11),
      '/tmp/sk-short',
      '--password',
      '--api-key=x',
      'MY_SECRET=x',
      'TOKEN=x',
      '--token=short',
      '--secret',
      'https://user:pass@host'
    ].map((arg): [string, McpServerConfig] => ['secret', { command: 'node', args: [arg, 'arg'] }]),
    ['http', { type: 'http', url: 'https://example.org' }],
    ['sse', { type: 'sse', url: 'https://example.org' }],
    ['claudeui', { command: 'node' }],
    ['claude-ui.evil', { command: 'node' }],
    ['space name', { command: 'node' }],
    ['$name', { command: 'node' }],
    ['disabled', { command: 'node' }]
  ])('skips %s (%j) without echoing values', (name, cfg) => {
    const result = collectClaudeMcpForAgy('/project', {
      globalNames: [],
      resolve: resolveCatalog({ [name]: cfg }, 'disabled')
    })
    expect(result.servers).toEqual([])
    expect(result.names).toEqual([])
    expect(result.skipped).toEqual([{ name, reason: expect.any(String) }])
    expect(result.skipped[0].reason).not.toContain('short')
  })
  it('preserves case, accepts empty env, skips aliases but admits proper prefixes; records global collisions separately', () => {
    const raw = { command: 'node', args: ['./server.js'], env: {} }
    const m = collectClaudeMcpForAgy('/project', {
      globalNames: ['Remote_1', 'exact'],
      resolve: resolveCatalog(
        Object.fromEntries(
          ['A.B', 'A_B', 'Remote.1', 'exact', 'A', 'a', 'plugin_foo_bar'].map((n) => [n, raw])
        )
      )
    })
    expect(m.names).toEqual(['A.B', 'A', 'a', 'plugin_foo_bar'])
    expect(m.globalCollisions).toEqual(['Remote.1', 'exact'])
    expect(m.servers).toEqual(
      m.names.map((name) => ({ name, command: 'node', args: ['./server.js'], env: [] }))
    )
    expect(m.skipped.map((s) => s.name)).toEqual(['A_B', 'Remote.1', 'exact'])
  })
  it('skips the housekeeping cwd without resolving any catalog', () => {
    const resolve = vi.fn(resolveCatalog({}))
    expect(
      collectClaudeMcpForAgy(PERSISTED_SESSIONS_DIR, { globalNames: [], resolve }).servers
    ).toEqual([])
    expect(resolve).not.toHaveBeenCalled()
  })
})
