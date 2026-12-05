/** @vitest-environment node */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { AgyKnownServers, agyMcpConfigPath, readAgyGlobalMcpNames } from '../agy-mcp-config'
import { resolveAgyMcpName } from '../agy-ladder-adapter'

it('reads only keys, including disabled/remote entries, with a hard byte bound', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-known-'))
  try {
    mkdirSync(path.join(dir, 'config'))
    const file = agyMcpConfigPath(dir)
    expect(readAgyGlobalMcpNames(dir)).toEqual([])
    // agy's first-run config has zero bytes; a blank config is not a read failure.
    for (const empty of ['', ' \t\r\n', '{}']) {
      writeFileSync(file, empty)
      expect(readAgyGlobalMcpNames(dir)).toEqual([])
    }
    const refusal = new Error(
      `Antigravity's MCP config ${file} can't be read: fix or remove it to start an Antigravity session.`
    )
    // Catalog preparation must not proceed with [] on an unknown identity; never quote secrets.
    for (const bad of [
      'SECRET credential from malformed config',
      '[]',
      'null',
      '{"mcpServers":[]}',
      '{"mcpServers":"bad"}',
      ' '.repeat(1024 * 1024) + '{}'
    ]) {
      writeFileSync(file, bad)
      expect(() => readAgyGlobalMcpNames(dir)).toThrow(refusal)
    }
    rmSync(file)
    mkdirSync(file)
    expect(() => readAgyGlobalMcpNames(dir)).toThrow(refusal)
    rmSync(file, { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          old: { disabled: true },
          remote: { serverUrl: 'https://example.org' },
          normal: { command: 'server' }
        }
      })
    )
    expect(readAgyGlobalMcpNames(dir)).toEqual(['old', 'remote', 'normal'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
it('remembers origins monotonically; stored names block ambiguous matches, but cannot grant one', () => {
  const known = new AgyKnownServers()
  const resolve = (name: string) => resolveAgyMcpName(name, known.list())
  known.add([
    { name: 'a', origin: 'claudeui' },
    { name: 'a_b', origin: 'stored' }
  ])
  expect(resolve('mcp_a_b_x')).toBeUndefined()
  expect(resolve('mcp_a_x')?.origin).toBe('claudeui')
  known.add([
    { name: 'a', origin: 'stored' },
    { name: 'old', origin: 'stored' }
  ])
  expect(resolve('mcp_a_x')?.origin).toBe('claudeui')
  expect(resolve('mcp_old_x')).toBeUndefined()
  known.add([{ name: 'a', origin: 'agy' }])
  known.add([{ name: 'a', origin: 'claudeui' }])
  expect(resolve('mcp_a_x')).toBeUndefined()
  known.add([
    { name: 'plugin_foo_bar', origin: 'claudeui' },
    { name: 'plugin_foo', origin: 'claudeui' }
  ])
  expect(resolve('mcp_plugin_foo_bar_x')).toBeUndefined()
  for (const [server, tool] of [
    ['a_', 'x'],
    ['a__b', 'x'],
    ['a', '_b']
  ])
    expect(
      resolveAgyMcpName(`mcp_${server}_${tool}`, [{ name: server, origin: 'claudeui' }])
    ).toBeUndefined()
})
