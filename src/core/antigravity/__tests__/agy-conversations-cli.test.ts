/**
 * @vitest-environment node
 *
 * `agy conversations clean` as Antigravity's delete runs it (ADR-025, design review M2, M3, m1,
 * m4, m10): the argv and environment, the bounded runner (separate capped streams, ANSI, the
 * kill and the wait for close), the table parser on the probes' real output and on the shapes
 * a title can forge, the "who else has it open" check, and the private HOME. No agy is run: the
 * runner is driven by fake children, and once by a plain `sh` to prove the process-group kill.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, spawn as realSpawn } from 'node:child_process'

const logger = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn()
}))
vi.mock('../../services/logger', () => ({ logger }))

import { AGY_NO_CWD_IN_PATH_ENV } from '../agy-hook-source'
import {
  AGY_CLEAN_OUTPUT_CAP,
  AgyCleanRefusal,
  agyCleanArgs,
  agyCleanSpawnSpec,
  findFileHolders,
  isCleanNotFound,
  openAgyCleanHome,
  parseAgyCleanOutput,
  previewNamesOnly,
  runAgyClean,
  runBounded,
  structuralChildren,
  sweepStaleAgyCleanHomes,
  AGY_CLEAN_HOME_STALE_MS,
  type BoundedRun
} from '../agy-conversations-cli'
import {
  AMBIGUOUS_STDERR,
  CHILD,
  DELETED_ROOT_WITH_CHILD,
  DELETED_SEED,
  DRY_RUN_ROOT_WITH_CHILD,
  DRY_RUN_SEED,
  NO_YES_STDERR,
  NO_YES_STDOUT,
  ROOT,
  SEED,
  UNKNOWN,
  childRow,
  notFoundStderr,
  rootTable
} from './agy-clean-fixtures'

const OTHER = '3e462673-1111-4222-8333-444455556666'
const GRANDCHILD = 'b1b2b3b4-0000-4000-8000-00000000c0de'

let base: string
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'agy-clean-cli-')))
  vi.clearAllMocks()
})
afterEach(() => {
  // Links in `base` point inside it; rmSync never follows them.
  fs.rmSync(base, { recursive: true, force: true })
})

// ── A fake child process ──────────────────────────────────────────────────────────────────────

interface FakeChild extends EventEmitter {
  pid: number | undefined
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
}

function fakeSpawn(pid: number | null = 4321): {
  spawnFn: typeof realSpawn
  child: FakeChild
  calls: Array<{ command: string; args: string[]; opts: Record<string, unknown> }>
} {
  const child = new EventEmitter() as FakeChild
  child.pid = pid ?? undefined
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn()
  const calls: Array<{ command: string; args: string[]; opts: Record<string, unknown> }> = []
  const spawnFn = ((command: string, args: string[], opts: Record<string, unknown>) => {
    calls.push({ command, args, opts })
    return child as unknown as ChildProcess
  }) as unknown as typeof realSpawn
  return { spawnFn, child, calls }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('the command line', () => {
  it('is `conversations clean --dry-run|--yes <one exact id>`', () => {
    expect(agyCleanArgs(ROOT, 'yes')).toEqual(['conversations', 'clean', '--yes', ROOT])
    expect(agyCleanArgs(ROOT, 'dry-run')).toEqual(['conversations', 'clean', '--dry-run', ROOT])
  })

  it.each([
    ['a flag', '-rf'],
    ['a prefix (35 characters)', ROOT.slice(0, 35)],
    ['an uppercase uuid', ROOT.toUpperCase()],
    ['a traversal', '../x'],
    ['empty', ''],
    ['two ids', `${ROOT} ${SEED}`]
  ])('refuses %s', (_label, id) => {
    expect(() => agyCleanArgs(id, 'yes')).toThrow(AgyCleanRefusal)
  })

  it('composes through the launch, then lays ClaudeUI’s keys last and drops every ANTIGRAVITY_*', () => {
    const spec = agyCleanSpawnSpec(
      {
        command: '/store/antigravity',
        args: ['--x'],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ANTIGRAVITY_FROM_LAUNCH: '1', HOME: '/real' }
      },
      ROOT,
      'yes',
      { geminiDir: '/data/agy', home: '/priv/h-1' },
      {
        PATH: '/usr/bin',
        HOME: '/me',
        NO_COLOR: '0',
        ANTIGRAVITY_GEMINI_DIR: '/elsewhere',
        ANTIGRAVITY_APP_DATA_DIR: '/elsewhere/app'
      }
    )
    expect(spec.command).toBe('/store/antigravity')
    expect(spec.args).toEqual(['--x', 'conversations', 'clean', '--yes', ROOT])
    // A launch that carries HOME cannot point agy at the real store under the override.
    expect(spec.env.HOME).toBe('/priv/h-1')
    expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(spec.env.NO_COLOR).toBe('1')
    expect(spec.env.PATH).toBe('/usr/bin')
    expect(Object.keys(spec.env).filter((k) => k.startsWith('ANTIGRAVITY_'))).toEqual([])
    expect(spec.env[AGY_NO_CWD_IN_PATH_ENV]).toBe(process.platform === 'win32' ? '1' : undefined)
  })

  it('under the private HOME no XDG data folder can point agy elsewhere; without it they stay', () => {
    const xdg = {
      XDG_CONFIG_HOME: '/real/.config',
      XDG_DATA_HOME: '/real/.local/share',
      XDG_STATE_HOME: '/real/.local/state',
      XDG_CACHE_HOME: '/real/.cache',
      XDG_RUNTIME_DIR: '/run/user/1'
    }
    const priv = agyCleanSpawnSpec(
      { command: '/bin/agy', args: [], env: { XDG_DATA_HOME: '/from/launch' } },
      ROOT,
      'yes',
      { geminiDir: '/data/.gemini', home: '/priv/h-1' },
      { HOME: '/me', ...xdg },
      'linux'
    )
    expect(Object.keys(priv.env).filter((k) => k.startsWith('XDG_'))).toEqual(['XDG_RUNTIME_DIR'])
    const plain = agyCleanSpawnSpec(
      { command: '/bin/agy', args: [] },
      ROOT,
      'yes',
      { geminiDir: path.join(base, '.gemini') },
      { HOME: base, ...xdg },
      'linux'
    )
    expect(plain.env).toMatchObject(xdg)
  })

  it('without the override adds no HOME: agy reads $HOME/.gemini, which must be the snapshot’s', () => {
    const geminiDir = path.join(base, '.gemini')
    const spec = agyCleanSpawnSpec(
      { command: '/bin/agy', args: [] },
      ROOT,
      'dry-run',
      { geminiDir },
      { HOME: base },
      'linux'
    )
    expect(spec.env.HOME).toBe(base)
    expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(() =>
      agyCleanSpawnSpec(
        { command: '/bin/agy', args: [] },
        ROOT,
        'yes',
        { geminiDir },
        { HOME: path.join(base, 'someone-else') },
        'linux'
      )
    ).toThrow(AgyCleanRefusal)
    // A launch that moves HOME is refused too, rather than cleaning another store.
    expect(() =>
      agyCleanSpawnSpec(
        { command: '/bin/agy', args: [], env: { HOME: '/real' } },
        ROOT,
        'yes',
        { geminiDir },
        { HOME: base },
        'linux'
      )
    ).toThrow(AgyCleanRefusal)
    expect(() =>
      agyCleanSpawnSpec(
        { command: '/bin/agy', args: [] },
        ROOT,
        'yes',
        { geminiDir: '/x' },
        {},
        'linux'
      )
    ).toThrow(AgyCleanRefusal)
  })

  // agy 1.5.25 on Windows resolves its home through USERPROFILE: a HOME-only private folder made
  // `clean` look at the real profile ("agy has no conversation …", the integration run).
  describe('on Windows', () => {
    const spec = (
      target: { geminiDir: string; home?: string },
      env: NodeJS.ProcessEnv,
      launchEnv?: Record<string, string>
    ) =>
      agyCleanSpawnSpec(
        {
          command: 'C:\\store\\antigravity.exe',
          args: [],
          ...(launchEnv ? { env: launchEnv } : {})
        },
        ROOT,
        'yes',
        target,
        env,
        'win32'
      )

    it('sets USERPROFILE with HOME to the private folder, whatever the case of the inherited keys', () => {
      const { env } = spec(
        { geminiDir: 'C:\\data\\.gemini', home: 'C:\\priv\\h-1' },
        { USERPROFILE: 'C:\\Users\\me', UserProfile: 'C:\\Users\\me', Home: 'C:\\Users\\me' },
        { USERPROFILE: 'C:\\Users\\launch' }
      )
      expect(env.HOME).toBe('C:\\priv\\h-1')
      expect(env.USERPROFILE).toBe('C:\\priv\\h-1')
      expect(
        Object.keys(env)
          .filter((k) => /^(home|userprofile)$/i.test(k))
          .sort()
      ).toEqual(['HOME', 'USERPROFILE'])
    })

    it('without the override reads USERPROFILE (HOME is not what agy uses), compared case-insensitively', () => {
      const geminiDir = 'C:\\Users\\Me\\.gemini'
      expect(spec({ geminiDir }, { UserProfile: 'c:\\users\\me' }).env.UserProfile).toBe(
        'c:\\users\\me'
      )
      expect(() => spec({ geminiDir }, { HOME: 'C:\\Users\\Me' })).toThrow(AgyCleanRefusal)
      expect(() => spec({ geminiDir }, { USERPROFILE: 'C:\\Users\\Other' })).toThrow(
        AgyCleanRefusal
      )
    })

    it('leaves HOME alone on POSIX: no USERPROFILE is added', () => {
      const { env } = agyCleanSpawnSpec(
        { command: '/bin/agy', args: [] },
        ROOT,
        'yes',
        { geminiDir: '/d/.gemini', home: '/priv/h-1' },
        { HOME: '/me' },
        'linux'
      )
      expect(env.USERPROFILE).toBeUndefined()
    })

    it('drops an ANTIGRAVITY_* key in any case on Windows, and keeps a lower-case one on POSIX', () => {
      const spawn = (platform: NodeJS.Platform) =>
        agyCleanSpawnSpec(
          { command: 'agy', args: [], env: { Antigravity_From_Launch: '1' } },
          ROOT,
          'yes',
          { geminiDir: 'C:\\d\\.gemini', home: 'C:\\priv' },
          { PATH: 'x', antigravity_gemini_dir: 'C:\\elsewhere' },
          platform
        ).env
      const win = spawn('win32')
      expect(Object.keys(win).filter((k) => /^antigravity_/i.test(k))).toEqual([])
      expect(spawn('linux')).toMatchObject({ antigravity_gemini_dir: 'C:\\elsewhere' })
    })
  })

  it('runAgyClean refuses without spawning when the target does not match', async () => {
    const { spawnFn, calls } = fakeSpawn()
    const run = await runAgyClean(
      { command: '/bin/agy', args: [] },
      ROOT,
      'yes',
      { geminiDir: '/a/.gemini' },
      { cwd: base },
      { spawnFn, baseEnv: { HOME: '/b' } }
    )
    expect(calls).toEqual([])
    expect(run.error).toMatch(/not \/a\/\.gemini/)
    expect(run.code).toBeNull()
  })

  it('spawns with no shell, stdin ignored, its own group, the neutral cwd and the composed env', async () => {
    const { spawnFn, child, calls } = fakeSpawn()
    const pending = runAgyClean(
      { command: '/bin/agy', args: [], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
      ROOT,
      'yes',
      { geminiDir: path.join(base, '.gemini') },
      { cwd: '/neutral' },
      { spawnFn, baseEnv: { HOME: base, ANTIGRAVITY_GEMINI_DIR: '/x' }, platform: 'darwin' }
    )
    child.emit('close', 0, null)
    await pending
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe('/bin/agy')
    expect(calls[0].args).toEqual(['conversations', 'clean', '--yes', ROOT])
    expect(calls[0].opts).toMatchObject({
      cwd: '/neutral',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true
    })
    const env = calls[0].opts.env as NodeJS.ProcessEnv
    expect(env).toMatchObject({ HOME: base, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', NO_COLOR: '1' })
    expect(env.ANTIGRAVITY_GEMINI_DIR).toBeUndefined()
  })
})

describe('the bounded runner', () => {
  it('keeps stdout and stderr apart, strips ANSI and \\r, and decodes a character split across chunks', async () => {
    const { spawnFn, child } = fakeSpawn()
    const pending = runBounded('/x', [], { cwd: base, env: {} }, { spawnFn })
    const row = Buffer.from(`\u001b[1m  └─ ${CHILD}\u001b[0m\r\n`)
    const cut = row.indexOf(Buffer.from('└')) + 1 // inside the 3-byte character
    child.stdout.write(row.subarray(0, cut))
    child.stdout.write(row.subarray(cut))
    child.stderr.write('\u001b[31mError: boom\u001b[0m\n')
    await tick()
    child.emit('close', 1, null)
    const run = await pending
    expect(run.stdout).toBe(`  └─ ${CHILD}\n`)
    expect(run.stderr).toBe('Error: boom\n')
    expect(run).toMatchObject({ code: 1, timedOut: false, closed: true, truncated: false })
  })

  it('keeps each stream up to 1 MB (far past the 8 KB that dropped agy’s verdict) and flags the cut', async () => {
    const { spawnFn, child } = fakeSpawn()
    const pending = runBounded('/x', [], { cwd: base, env: {} }, { spawnFn })
    child.stderr.write('Error: the verdict\n')
    const block = 'x'.repeat(64 * 1024)
    for (let i = 0; i < 17; i++) child.stdout.write(block)
    await tick()
    child.emit('close', 0, null)
    const run = await pending
    expect(run.stdout.length).toBe(AGY_CLEAN_OUTPUT_CAP)
    expect(run.truncated).toBe(true)
    expect(run.stderr).toBe('Error: the verdict\n')
  })

  it('on timeout kills the tree and answers only once the process has closed (m10)', async () => {
    const { spawnFn, child } = fakeSpawn()
    const killTree = vi.fn()
    let answered = false
    const pending = runBounded(
      '/x',
      [],
      { cwd: base, env: {} },
      { spawnFn, killTree, timeoutMs: 20, closeWaitMs: 5_000 }
    ).then((run) => {
      answered = true
      return run
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(killTree).toHaveBeenCalledTimes(1)
    expect(answered).toBe(false)
    child.emit('close', null, 'SIGKILL')
    const run = await pending
    expect(run).toMatchObject({ timedOut: true, closed: true, code: null, signal: 'SIGKILL' })
  })

  it('a kill whose close never comes answers at the bound with closed=false; `done` settles later', async () => {
    const { spawnFn, child } = fakeSpawn()
    const run = await runBounded(
      '/x',
      [],
      { cwd: base, env: {} },
      { spawnFn, killTree: () => {}, timeoutMs: 10, closeWaitMs: 20 }
    )
    expect(run).toMatchObject({ timedOut: true, closed: false })
    let done = false
    void run.done.then(() => (done = true))
    await tick()
    expect(done).toBe(false)
    child.emit('close', null, 'SIGKILL')
    await tick()
    expect(done).toBe(true)
  })

  it('a spawn that throws, or errors with no pid, is an error result', async () => {
    const throwing = (() => {
      throw new Error('EACCES')
    }) as unknown as typeof realSpawn
    expect(await runBounded('/x', [], { cwd: base, env: {} }, { spawnFn: throwing })).toMatchObject(
      { error: 'EACCES', closed: true, code: null }
    )
    const { spawnFn, child } = fakeSpawn(null)
    const pending = runBounded('/x', [], { cwd: base, env: {} }, { spawnFn })
    child.emit('error', new Error('spawn /x ENOENT'))
    expect(await pending).toMatchObject({ error: 'spawn /x ENOENT', closed: true })
  })

  it.skipIf(process.platform === 'win32')(
    'a real timeout SIGKILLs the whole process group, a background child included',
    async () => {
      const pidFile = path.join(base, 'bg.pid')
      const run = await runBounded(
        '/bin/sh',
        ['-c', `sleep 30 & echo $! > "${pidFile}"; sleep 30`],
        { cwd: base, env: { PATH: '/usr/bin:/bin' } },
        { timeoutMs: 300, closeWaitMs: 5_000 }
      )
      expect(run).toMatchObject({ timedOut: true, closed: true })
      const bg = Number(fs.readFileSync(pidFile, 'utf8').trim())
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(() => process.kill(bg, 0)).toThrow()
    }
  )
})

// ── The table ─────────────────────────────────────────────────────────────────────────────────

describe('the table parser (real output)', () => {
  it('reads the root and its subagent from the dry run (cap 138)', () => {
    const out = parseAgyCleanOutput(DRY_RUN_ROOT_WITH_CHILD)
    expect(out).toMatchObject({
      header: { mains: 1, subagents: 1 },
      mains: [ROOT],
      children: [CHILD],
      firstMain: ROOT,
      stray: 0,
      footer: { dryRun: true }
    })
    expect(previewNamesOnly(out, ROOT)).toBe(true)
    expect(structuralChildren(out, ROOT, 'dry-run')).toEqual([CHILD])
    expect(structuralChildren(out, ROOT, 'yes')).toBeNull()
  })

  it('reads the delete’s table and its count (cap 144)', () => {
    const out = parseAgyCleanOutput(DELETED_ROOT_WITH_CHILD)
    expect(out.footer).toEqual({ deleted: 2 })
    expect(structuralChildren(out, ROOT, 'yes')).toEqual([CHILD])
    expect(previewNamesOnly(out, ROOT)).toBe(false) // not a preview
  })

  it('reads a conversation with no subagent (caps 135, 146)', () => {
    const dry = parseAgyCleanOutput(DRY_RUN_SEED)
    expect(dry.header).toEqual({ mains: 1, subagents: 0 })
    expect(previewNamesOnly(dry, SEED)).toBe(true)
    expect(structuralChildren(dry, SEED, 'dry-run')).toEqual([])
    expect(structuralChildren(parseAgyCleanOutput(DELETED_SEED), SEED, 'yes')).toEqual([])
  })

  it('a preview of another id is not one of ours', () => {
    expect(previewNamesOnly(parseAgyCleanOutput(DRY_RUN_SEED), ROOT)).toBe(false)
    expect(structuralChildren(parseAgyCleanOutput(DRY_RUN_ROOT_WITH_CHILD), SEED, 'dry-run')).toBe(
      null
    )
  })

  it('the refusal without --yes has no footer: neither a preview nor a delete (cap 142)', () => {
    const out = parseAgyCleanOutput(NO_YES_STDOUT)
    expect(out.footer).toBeNull()
    expect(previewNamesOnly(out, SEED)).toBe(false)
    expect(structuralChildren(out, SEED, 'yes')).toBeNull()
  })

  it('anything that is not agy’s table names nothing', () => {
    for (const stdout of ['', 'Saved conversations: 1 (total 416.0 KB)\n', 'garbage\n']) {
      const out = parseAgyCleanOutput(stdout)
      expect(out.header).toBeNull()
      expect(out.mains).toEqual([])
      expect(out.children).toEqual([])
    }
  })
})

describe('the table parser (what a title can forge, M2)', () => {
  it('reads ids only from the ID column: a uuid or a `└─` in a title is not a child', () => {
    const title = `compare with ${OTHER} └─ ${OTHER}  1 KB  2026-12-03  subagent  x`
    const out = parseAgyCleanOutput(rootTable(ROOT, [CHILD], { title }))
    expect(out.children).toEqual([CHILD])
    expect(structuralChildren(out, ROOT, 'dry-run')).toEqual([CHILD])
  })

  it('a title with a newline that forges a subagent row breaks agy’s count: no child is named', () => {
    const title = `innocent\n${childRow(OTHER)}`
    const out = parseAgyCleanOutput(rootTable(ROOT, [CHILD], { title }))
    expect(out.children).toEqual([OTHER, CHILD]) // seen (the delete refuses a visible one) …
    expect(structuralChildren(out, ROOT, 'dry-run')).toBeNull() // … but never trusted
    expect(previewNamesOnly(out, ROOT)).toBe(true) // the root itself is still agy's first row
  })

  it('a title with a newline that forges a main row is refused as a preview', () => {
    const title = `innocent\n  ${OTHER}     1.0 KB  2026-12-03  main      forged`
    const out = parseAgyCleanOutput(rootTable(ROOT, [], { title }))
    expect(out.mains).toEqual([ROOT, OTHER])
    expect(previewNamesOnly(out, ROOT)).toBe(false)
  })

  it('a stray line (a title’s newline with no row shape) names no child', () => {
    const out = parseAgyCleanOutput(rootTable(ROOT, [CHILD], { title: 'two\nlines' }))
    expect(out.stray).toBe(1)
    expect(structuralChildren(out, ROOT, 'dry-run')).toBeNull()
  })

  it('ANSI colour does not change what is read', () => {
    const coloured = DRY_RUN_ROOT_WITH_CHILD.replace(ROOT, `\u001b[1;32m${ROOT}\u001b[0m`)
      .replace('subagent', '\u001b[2msubagent\u001b[22m')
      .replace('Matched', '\u001b]0;title\u0007Matched')
    expect(structuralChildren(parseAgyCleanOutput(coloured), ROOT, 'dry-run')).toEqual([CHILD])
  })

  it('a header count that does not match the rows names no child', () => {
    const out = parseAgyCleanOutput(rootTable(ROOT, [CHILD], { header: 2 }))
    expect(structuralChildren(out, ROOT, 'dry-run')).toBeNull()
  })

  it('a `Deleted N` that is not 1 + the rows names no child', () => {
    const ok = parseAgyCleanOutput(rootTable(ROOT, [CHILD], { mode: 'yes' }))
    expect(structuralChildren(ok, ROOT, 'yes')).toEqual([CHILD])
    const off = parseAgyCleanOutput(rootTable(ROOT, [CHILD], { mode: 'yes', deleted: 1 }))
    expect(structuralChildren(off, ROOT, 'yes')).toBeNull()
  })

  it('reads several subagents (`├─`) and a grandchild’s indentation', () => {
    const grand = childRow(GRANDCHILD, '  │  └─ ')
    const out = parseAgyCleanOutput(
      rootTable(ROOT, [CHILD, OTHER], { header: 3, extraRows: [grand] })
    )
    expect(out.children).toEqual([CHILD, OTHER, GRANDCHILD])
    expect(structuralChildren(out, ROOT, 'dry-run')).toEqual([CHILD, OTHER, GRANDCHILD])
    const deep = parseAgyCleanOutput(
      rootTable(ROOT, [CHILD], { header: 2, extraRows: [childRow(GRANDCHILD, '     └─ ')] })
    )
    expect(structuralChildren(deep, ROOT, 'dry-run')).toEqual([CHILD, GRANDCHILD])
  })

  it('the root named as its own subagent, or a repeated child, names no child', () => {
    expect(
      structuralChildren(parseAgyCleanOutput(rootTable(ROOT, [ROOT])), ROOT, 'dry-run')
    ).toBeNull()
    expect(
      structuralChildren(parseAgyCleanOutput(rootTable(ROOT, [CHILD, CHILD])), ROOT, 'dry-run')
    ).toBeNull()
  })

  it('a table far past the old 8 KB cap is read whole', () => {
    const many = Array.from(
      { length: 200 },
      (_, i) => `${i.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`
    )
    const stdout = rootTable(ROOT, many)
    expect(stdout.length).toBeGreaterThan(8 * 1024)
    expect(structuralChildren(parseAgyCleanOutput(stdout), ROOT, 'dry-run')).toEqual(many)
  })
})

describe('not found (m1)', () => {
  const run = (over: Partial<BoundedRun>): BoundedRun => ({
    code: 1,
    signal: null,
    stdout: '',
    stderr: notFoundStderr(UNKNOWN),
    truncated: false,
    timedOut: false,
    closed: true,
    done: Promise.resolve(),
    ...over
  })

  it('is exit 1, empty stdout, and exactly agy’s line for this id (cap 142)', () => {
    expect(isCleanNotFound(run({}), UNKNOWN)).toBe(true)
  })

  it('is not another id’s line, another exit, a table, a refusal or an ambiguity', () => {
    expect(isCleanNotFound(run({}), ROOT)).toBe(false)
    expect(isCleanNotFound(run({ code: 0 }), UNKNOWN)).toBe(false)
    expect(isCleanNotFound(run({ code: 2 }), UNKNOWN)).toBe(false)
    expect(isCleanNotFound(run({ stdout: NO_YES_STDOUT }), UNKNOWN)).toBe(false)
    expect(isCleanNotFound(run({ stdout: NO_YES_STDOUT, stderr: NO_YES_STDERR }), SEED)).toBe(false)
    expect(isCleanNotFound(run({ stderr: AMBIGUOUS_STDERR }), UNKNOWN)).toBe(false)
    expect(isCleanNotFound(run({ stderr: `x ${notFoundStderr(UNKNOWN)}` }), UNKNOWN)).toBe(false)
  })
})

// ── Who else has it open ──────────────────────────────────────────────────────────────────────

describe('findFileHolders', () => {
  const lsofRun = (stdout: string, code: number, stderr = ''): BoundedRun => ({
    code,
    signal: null,
    stdout,
    stderr,
    truncated: false,
    timedOut: false,
    closed: true,
    done: Promise.resolve()
  })
  const lsofPath = (): string => {
    const p = path.join(base, 'lsof')
    fs.writeFileSync(p, '')
    return p
  }

  it('a missing file is free, and nothing is run', async () => {
    const run = vi.fn()
    expect(await findFileHolders(path.join(base, 'nope.db'), { run })).toEqual({ state: 'free' })
    expect(run).not.toHaveBeenCalled()
  })

  it('reads `lsof -t -- <file>`: pids are holders (never this process), exit 1 and silence is free', async () => {
    const file = path.join(base, 'c.db')
    fs.writeFileSync(file, '')
    const lsofPaths = [lsofPath()]
    const run = vi.fn(async () => lsofRun('4242\n77\n', 0))
    expect(await findFileHolders(file, { lsofPaths, run, selfPid: 77 })).toEqual({
      state: 'held',
      pids: [4242]
    })
    expect(run).toHaveBeenCalledWith(lsofPaths[0], ['-t', '--', file])
    run.mockResolvedValueOnce(lsofRun('', 1))
    expect(await findFileHolders(file, { lsofPaths, run })).toEqual({ state: 'free' })
  })

  it('mi3: an lsof that ran and gave no answer (an error, a timeout, garbage) is `failed`, never a fall-through', async () => {
    const file = path.join(base, 'c.db')
    fs.writeFileSync(file, '')
    const lsofPaths = [lsofPath()]
    const proc = path.join(base, 'proc') // a /proc that would answer "free" must not be asked
    fs.mkdirSync(path.join(proc, '1', 'fd'), { recursive: true })
    for (const answer of [
      lsofRun('', 1, 'lsof: WARNING: something broke'),
      { ...lsofRun('', 0), timedOut: true },
      { ...lsofRun('', 0), code: null, error: 'spawn EACCES' },
      lsofRun('not a pid\n', 0),
      lsofRun('', 2)
    ]) {
      const res = await findFileHolders(file, {
        platform: 'linux',
        lsofPaths,
        run: vi.fn(async () => answer),
        procDir: proc
      })
      expect(res).toMatchObject({ state: 'failed' })
    }
    const timedOut = await findFileHolders(file, {
      platform: 'darwin',
      lsofPaths,
      run: vi.fn(async () => ({ ...lsofRun('', 0), timedOut: true }))
    })
    expect((timedOut as { reason: string }).reason).toMatch(/timed out/)
  })

  it('with no lsof, Linux reads /proc (device and inode, never this process); with neither, `unknown`', async () => {
    const file = path.join(base, 'c.db')
    fs.writeFileSync(file, '')
    const proc = path.join(base, 'proc')
    fs.mkdirSync(path.join(proc, '4242', 'fd'), { recursive: true })
    fs.mkdirSync(path.join(proc, '99', 'fd'), { recursive: true })
    fs.mkdirSync(path.join(proc, 'self', 'fd'), { recursive: true })
    fs.symlinkSync(file, path.join(proc, '4242', 'fd', '7'))
    fs.symlinkSync(file, path.join(proc, '99', 'fd', '3')) // this process: never a holder
    fs.writeFileSync(path.join(base, 'other.db'), '')
    fs.symlinkSync(path.join(base, 'other.db'), path.join(proc, '4242', 'fd', '8'))
    const noLsof = { platform: 'linux' as const, lsofPaths: [], procDir: proc, selfPid: 99 }
    expect(await findFileHolders(file, noLsof)).toEqual({ state: 'held', pids: [4242] })
    fs.unlinkSync(path.join(proc, '4242', 'fd', '7'))
    expect(await findFileHolders(file, noLsof)).toEqual({ state: 'free' })
    expect(await findFileHolders(file, { ...noLsof, procDir: path.join(base, 'no-proc') })).toEqual(
      { state: 'unknown', reason: 'no lsof and no /proc' }
    )
    expect(await findFileHolders(file, { platform: 'darwin', lsofPaths: [] })).toMatchObject({
      state: 'unknown'
    })
  })

  it('a database it cannot even stat is `failed`', async () => {
    // Simulate an ACL refusal without relying on chmod (ineffective on Windows or as root).
    const stat = vi
      .spyOn(fs.promises, 'stat')
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
    try {
      expect(await findFileHolders(path.join(base, 'c.db'))).toMatchObject({
        state: 'failed',
        reason: expect.stringContaining('EACCES')
      })
    } finally {
      stat.mockRestore()
    }
  })

  it.skipIf(!fs.existsSync('/usr/sbin/lsof') && !fs.existsSync('/usr/bin/lsof'))(
    'the real lsof sees a process holding the file, and nothing once it is gone',
    async () => {
      const { spawn } = await import('node:child_process')
      const file = path.join(base, 'held.db')
      fs.writeFileSync(file, 'x')
      const holder = spawn('/bin/sh', ['-c', `exec 3<"${file}"; echo ready; exec sleep 30`], {
        stdio: ['ignore', 'pipe', 'ignore']
      })
      await new Promise<void>((resolve) => holder.stdout!.once('data', () => resolve()))
      try {
        const held = await findFileHolders(file)
        expect(held).toMatchObject({ state: 'held' })
        expect((held as { pids: number[] }).pids).toContain(holder.pid)
      } finally {
        holder.kill('SIGKILL')
        await new Promise((resolve) => holder.once('exit', resolve))
      }
      expect(await findFileHolders(file)).toEqual({ state: 'free' })
    },
    20_000
  )
})

// ── The private HOME (M3) ─────────────────────────────────────────────────────────────────────

describe('the private HOME', () => {
  const store = (): string => {
    const gemini = path.join(base, 'store', '.gemini')
    fs.mkdirSync(path.join(gemini, 'antigravity-cli', 'conversations'), { recursive: true })
    fs.writeFileSync(path.join(gemini, 'antigravity-cli', 'conversations', `${ROOT}.db`), 'db')
    fs.writeFileSync(path.join(gemini, 'precious.txt'), 'keep')
    return gemini
  }
  const intact = (gemini: string): boolean =>
    fs.readFileSync(path.join(gemini, 'precious.txt'), 'utf8') === 'keep' &&
    fs.existsSync(path.join(gemini, 'antigravity-cli', 'conversations', `${ROOT}.db`))

  // agy clean protects its private HOME with POSIX mode 0700, not a Windows ACL.
  it.skipIf(process.platform === 'win32')(
    'is a fresh 0700 folder under ClaudeUI’s own base whose `.gemini` resolves to the snapshot',
    async () => {
      const gemini = store()
      const homes = path.join(base, 'homes')
      const a = await openAgyCleanHome(gemini, homes)
      const b = await openAgyCleanHome(gemini, homes)
      expect(a.home).not.toBe(b.home)
      expect(path.dirname(a.home)).toBe(homes)
      expect(fs.statSync(homes).mode & 0o777).toBe(0o700)
      expect(fs.statSync(a.home).mode & 0o777).toBe(0o700)
      expect(fs.readdirSync(a.home)).toEqual(['.gemini'])
      expect(fs.lstatSync(path.join(a.home, '.gemini')).isSymbolicLink()).toBe(true)
      expect(fs.realpathSync(path.join(a.home, '.gemini'))).toBe(fs.realpathSync(gemini))
      await a.dispose()
      await b.dispose()
    }
  )

  it('dispose unlinks the link first and never enters it: the data folder survives whole', async () => {
    const gemini = store()
    const h = await openAgyCleanHome(gemini, path.join(base, 'homes'))
    fs.writeFileSync(path.join(h.home, 'left-by-agy'), 'x') // agy wrote under HOME
    await h.dispose()
    expect(fs.existsSync(h.home)).toBe(false)
    expect(intact(gemini)).toBe(true)
    expect(logger.warn).toHaveBeenCalledWith(
      'AgyConversationsCli',
      expect.stringContaining('left-by-agy')
    )
  })

  // Without Developer Mode a directory symlink is EPERM on Windows: a junction needs no privilege.
  it.skipIf(process.platform !== 'win32')(
    'falls back to a junction when a directory symlink is refused, and still disposes link-safely',
    async () => {
      const gemini = store()
      const real = fs.promises.symlink.bind(fs.promises)
      const spy = vi
        .spyOn(fs.promises, 'symlink')
        .mockImplementation(async (target, link, type) => {
          if (type === 'dir') throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
          return real(target, link, type)
        })
      try {
        const h = await openAgyCleanHome(gemini, path.join(base, 'homes'))
        expect(spy.mock.calls.map((c) => c[2])).toEqual(['dir', 'junction'])
        expect(fs.realpathSync(path.join(h.home, '.gemini'))).toBe(fs.realpathSync(gemini))
        await h.dispose()
        expect(fs.existsSync(h.home)).toBe(false)
        expect(intact(gemini)).toBe(true)
      } finally {
        spy.mockRestore()
      }
    }
  )

  it('a `.gemini` that is no longer a link is left alone with its folder', async () => {
    const gemini = store()
    const h = await openAgyCleanHome(gemini, path.join(base, 'homes'))
    fs.unlinkSync(path.join(h.home, '.gemini'))
    fs.mkdirSync(path.join(h.home, '.gemini'))
    fs.writeFileSync(path.join(h.home, '.gemini', 'f'), 'x')
    await h.dispose()
    expect(fs.existsSync(path.join(h.home, '.gemini', 'f'))).toBe(true)
    expect(intact(gemini)).toBe(true)
  })

  it('a linked gemini dir is allowed; a missing one fails to open and leaves nothing behind', async () => {
    const gemini = store()
    const linked = path.join(base, 'dotfiles-gemini')
    fs.symlinkSync(gemini, linked)
    const homes = path.join(base, 'homes')
    const h = await openAgyCleanHome(linked, homes)
    expect(fs.realpathSync(path.join(h.home, '.gemini'))).toBe(fs.realpathSync(gemini))
    await h.dispose()
    await expect(openAgyCleanHome(path.join(base, 'absent'), homes)).rejects.toThrow()
    expect(fs.readdirSync(homes)).toEqual([])
    expect(intact(gemini)).toBe(true)
  })

  it('refuses a base that is a link', async () => {
    const real = path.join(base, 'real-homes')
    fs.mkdirSync(real)
    const linkedBase = path.join(base, 'homes-link')
    fs.symlinkSync(real, linkedBase)
    await expect(openAgyCleanHome(store(), linkedBase)).rejects.toThrow(/not a real directory/)
  })
})

describe('the crash sweep of private HOMEs (review mi4)', () => {
  const homes = (): string => path.join(base, 'homes')
  const store = (): string => {
    const gemini = path.join(base, 'store', '.gemini')
    fs.mkdirSync(path.join(gemini, 'antigravity-cli', 'conversations'), { recursive: true })
    fs.writeFileSync(path.join(gemini, 'precious.txt'), 'keep')
    return gemini
  }
  const leftover = (name: string, gemini: string, ageMs: number): string => {
    const dir = path.join(homes(), name)
    fs.mkdirSync(dir, { recursive: true })
    fs.symlinkSync(gemini, path.join(dir, '.gemini'))
    const when = new Date(Date.now() - ageMs)
    fs.utimesSync(dir, when, when)
    return dir
  }

  it('unlinks a stale `.gemini` (never entering it) and removes its folder; the store survives', async () => {
    const gemini = store()
    const old = leftover('h-crash1', gemini, AGY_CLEAN_HOME_STALE_MS + 60_000)
    await sweepStaleAgyCleanHomes(homes())
    expect(fs.existsSync(old)).toBe(false)
    expect(fs.readFileSync(path.join(gemini, 'precious.txt'), 'utf8')).toBe('keep')
    expect(fs.existsSync(path.join(gemini, 'antigravity-cli', 'conversations'))).toBe(true)
  })

  it('leaves a young one (another host’s delete in flight) and anything it does not recognise', async () => {
    const gemini = store()
    const young = leftover('h-inflight', gemini, 60_000)
    const notOurs = path.join(homes(), 'something-else')
    fs.mkdirSync(notOurs)
    // A stale one whose `.gemini` is a real folder, and one holding more than the link.
    const realDir = path.join(homes(), 'h-realdir')
    fs.mkdirSync(path.join(realDir, '.gemini'), { recursive: true })
    fs.writeFileSync(path.join(realDir, '.gemini', 'f'), 'x')
    const extra = leftover('h-extra', gemini, AGY_CLEAN_HOME_STALE_MS + 60_000)
    fs.writeFileSync(path.join(extra, 'left-by-agy'), 'x')
    const hourAgo = new Date(Date.now() - 60 * 60_000)
    fs.utimesSync(realDir, hourAgo, hourAgo)
    fs.utimesSync(extra, hourAgo, hourAgo)

    await sweepStaleAgyCleanHomes(homes())

    expect(fs.realpathSync(path.join(young, '.gemini'))).toBe(fs.realpathSync(gemini))
    expect(fs.existsSync(notOurs)).toBe(true)
    expect(fs.existsSync(path.join(realDir, '.gemini', 'f'))).toBe(true)
    // Never recursive: the link went, the unexpected entry (and so its folder) stayed.
    expect(fs.existsSync(path.join(extra, '.gemini'))).toBe(false)
    expect(fs.existsSync(path.join(extra, 'left-by-agy'))).toBe(true)
    expect(fs.readFileSync(path.join(gemini, 'precious.txt'), 'utf8')).toBe('keep')
  })

  it('a missing base is nothing to do; a base that is a link is not swept', async () => {
    await expect(sweepStaleAgyCleanHomes(path.join(base, 'absent'))).resolves.toBeUndefined()
    const gemini = store()
    const real = path.join(base, 'real-homes')
    fs.mkdirSync(real)
    const old = path.join(real, 'h-old')
    fs.mkdirSync(old)
    fs.symlinkSync(gemini, path.join(old, '.gemini'))
    const hourAgo = new Date(Date.now() - 60 * 60_000)
    fs.utimesSync(old, hourAgo, hourAgo)
    fs.symlinkSync(real, homes())
    await sweepStaleAgyCleanHomes(homes())
    expect(fs.lstatSync(path.join(old, '.gemini')).isSymbolicLink()).toBe(true)
  })
})
