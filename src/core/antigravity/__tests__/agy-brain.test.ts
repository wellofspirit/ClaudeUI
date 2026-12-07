/**
 * @vitest-environment node
 *
 * `removeAgyBrainDir`: what of agy's `brain/<id>/` ClaudeUI may remove (ADR-025, S6 spec §4.5,
 * design review m5, m6). Real temp trees in the style of `worktree-fs.test.ts`: every test has a
 * sentinel folder OUTSIDE the data folder that links point at, and the point of most of them is
 * that the sentinel survives. Nothing outside os.tmpdir() is named.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { removeAgyBrainDir, readAgyChildInvokeId } from '../agy-brain'
import { agyDataDirs, type AgyDataDirs } from '../agy-data-dirs'

const ID = 'd70772f8-5e7b-4425-9280-6b25f15e1585'
const OTHER = 'a8075414-9925-4b31-b037-d493c6a8dbbd'

let base: string
let gemini: string
let dirs: AgyDataDirs
let sentinel: string

const write = (p: string, content = 'x'): void => {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}
const brain = (id = ID): string => path.join(dirs.brainDir, id)
/** A brain as agy leaves it (P-D3): transcript, scratch, logs. */
const seedBrain = (id = ID): void => {
  write(path.join(brain(id), '.system_generated', 'logs', 'transcript.jsonl'), '{"t":1}\n')
  write(path.join(brain(id), '.system_generated', 'steps', '1.json'), '{}')
  write(path.join(brain(id), 'scratch', 'notes.md'), 'n')
  fs.mkdirSync(path.join(brain(id), '.user_uploaded'), { recursive: true })
}
const sentinelIntact = (): boolean =>
  fs.readFileSync(path.join(sentinel, 'keep.txt'), 'utf8') === 'precious' &&
  fs.readFileSync(path.join(sentinel, 'sub', 'deep.txt'), 'utf8') === 'precious too'

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'agy-brain-')))
  gemini = path.join(base, 'gemini')
  dirs = agyDataDirs(gemini)
  fs.mkdirSync(dirs.brainDir, { recursive: true })
  fs.mkdirSync(dirs.conversationsDir, { recursive: true })
  sentinel = path.join(base, 'sentinel')
  write(path.join(sentinel, 'keep.txt'), 'precious')
  write(path.join(sentinel, 'sub', 'deep.txt'), 'precious too')
  seedBrain(ID)
  seedBrain(OTHER)
})
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

describe('readAgyChildInvokeId', () => {
  const inbox = () => path.join(brain(OTHER), '.system_generated', 'messages')
  const message = () => path.join(inbox(), `${ID}.json`)
  const seedMessage = () =>
    write(
      message(),
      JSON.stringify({
        sender: ID,
        recipient: OTHER,
        sourceMetadata: { tool: { toolCall: { name: 'invoke_subagent', id: 'call_2' } } }
      })
    )
  const read = () => readAgyChildInvokeId(dirs, ID, OTHER)
  // Windows has no O_NOFOLLOW (the reader checks the file by lstat and inode instead): this runs
  // there too. A POSIX host without the flag is refused by design.
  it.skipIf(!fs.constants.O_NOFOLLOW && process.platform !== 'win32')(
    'reads the first inbox file, not read.json; allows the gemini-dir symlink',
    async () => {
      expect(await read()).toBeNull()
      write(path.join(inbox(), 'read.json'), '{}')
      seedMessage()
      const link = path.join(base, 'gemini-link')
      fs.symlinkSync(gemini, link)
      expect(await readAgyChildInvokeId(agyDataDirs(link), ID, OTHER)).toBe('call_2')
      expect(await readAgyChildInvokeId(dirs, OTHER, ID)).toBeNull()
      expect(await readAgyChildInvokeId(dirs, ID, '../outside')).toBeNull()
    }
  )
  it.each(['app', 'brain', 'child', 'generated', 'messages', 'file'])(
    'refuses a link at %s even with a valid message behind it',
    async (component) => {
      seedMessage()
      const at = {
        app: dirs.appDir,
        brain: dirs.brainDir,
        child: brain(OTHER),
        generated: path.dirname(inbox()),
        messages: inbox(),
        file: message()
      }[component]!
      const elsewhere = path.join(sentinel, 'moved')
      fs.renameSync(at, elsewhere)
      fs.symlinkSync(elsewhere, at)
      expect(await read()).toBeNull()
    }
  )
  it('refuses malformed, oversized and wrong-sender messages', async () => {
    write(message(), '{')
    expect(await read()).toBeNull()
    seedMessage()
    fs.appendFileSync(message(), ' '.repeat(256 * 1024))
    expect(await read()).toBeNull()
    seedMessage()
    expect(
      await readAgyChildInvokeId(dirs, '00000000-0000-4000-8000-000000000000', OTHER)
    ).toBeNull()
  })
})

describe('removeAgyBrainDir', () => {
  it('removes a whole brain and nothing beside it', async () => {
    const res = await removeAgyBrainDir(dirs, ID)
    expect(res).toEqual({ outcome: 'removed', path: brain(ID) })
    expect(fs.existsSync(brain(ID))).toBe(false)
    expect(fs.existsSync(path.join(brain(OTHER), 'scratch', 'notes.md'))).toBe(true)
    expect(fs.existsSync(dirs.brainDir)).toBe(true)
  })

  it.each([
    ['a traversal', '../x'],
    ['an uppercase uuid', ID.toUpperCase()],
    ['a 35-character prefix', ID.slice(0, 35)],
    ['a flag', '-rf'],
    ['empty', '']
  ])('refuses %s and removes nothing', async (_label, cid) => {
    const res = await removeAgyBrainDir(dirs, cid)
    expect(res.outcome).toBe('refused')
    expect(fs.existsSync(brain(ID))).toBe(true)
    expect(fs.existsSync(brain(OTHER))).toBe(true)
  })

  it('refuses a target outside the brain folder even past the id check (a forged id)', async () => {
    write(path.join(dirs.appDir, 'victim', 'file.txt'))
    const res = await removeAgyBrainDir(dirs, '../victim', { isConversationId: () => true })
    expect(res).toMatchObject({ outcome: 'refused' })
    expect(fs.existsSync(path.join(dirs.appDir, 'victim', 'file.txt'))).toBe(true)
    const nested = await removeAgyBrainDir(dirs, `${OTHER}/scratch`, {
      isConversationId: () => true
    })
    expect(nested).toMatchObject({ outcome: 'refused' })
    expect(fs.existsSync(path.join(brain(OTHER), 'scratch', 'notes.md'))).toBe(true)
  })

  it('a missing brain, or a missing brain folder, is already removed', async () => {
    const absent = '00000000-0000-4000-8000-000000000000'
    expect(await removeAgyBrainDir(dirs, absent)).toEqual({
      outcome: 'removed',
      path: brain(absent)
    })
    fs.rmSync(dirs.brainDir, { recursive: true })
    expect((await removeAgyBrainDir(dirs, ID)).outcome).toBe('removed')
  })

  it('refuses when `brain/` is a link (not agy’s layout), and never touches its target', async () => {
    const realBrain = path.join(base, 'elsewhere-brain')
    fs.renameSync(dirs.brainDir, realBrain)
    fs.symlinkSync(realBrain, dirs.brainDir)
    const res = await removeAgyBrainDir(dirs, ID)
    expect(res).toMatchObject({ outcome: 'refused' })
    expect((res as { reason: string }).reason).toMatch(/not a real directory/)
    expect(fs.existsSync(path.join(realBrain, ID, 'scratch', 'notes.md'))).toBe(true)
  })

  it('refuses when `antigravity-cli/` is a link', async () => {
    const realApp = path.join(base, 'elsewhere-app')
    fs.renameSync(dirs.appDir, realApp)
    fs.symlinkSync(realApp, dirs.appDir)
    expect((await removeAgyBrainDir(dirs, ID)).outcome).toBe('refused')
    expect(fs.existsSync(path.join(realApp, 'brain', ID, 'scratch', 'notes.md'))).toBe(true)
  })

  it('allows a linked gemini dir (a dotfiles `~/.gemini`)', async () => {
    const linked = path.join(base, 'dotfiles-gemini')
    fs.symlinkSync(gemini, linked)
    const res = await removeAgyBrainDir(agyDataDirs(linked), ID)
    expect(res.outcome).toBe('removed')
    expect(fs.existsSync(brain(ID))).toBe(false)
  })

  it('unlinks a link at `brain/<id>` and never follows it', async () => {
    fs.rmSync(brain(ID), { recursive: true })
    fs.symlinkSync(sentinel, brain(ID))
    expect((await removeAgyBrainDir(dirs, ID)).outcome).toBe('removed')
    expect(fs.existsSync(brain(ID))).toBe(false)
    expect(sentinelIntact()).toBe(true)
  })

  it('unlinks a file at `brain/<id>`', async () => {
    fs.rmSync(brain(ID), { recursive: true })
    write(brain(ID))
    expect((await removeAgyBrainDir(dirs, ID)).outcome).toBe('removed')
    expect(fs.existsSync(brain(ID))).toBe(false)
  })

  it('a link in `scratch/` to a directory holding a file is unlinked; the file survives', async () => {
    fs.symlinkSync(sentinel, path.join(brain(ID), 'scratch', 'to-sentinel'))
    fs.symlinkSync(path.join(sentinel, 'keep.txt'), path.join(brain(ID), 'scratch', 'to-keep-file'))
    // A `/fork` pointing at the original's files is the same shape.
    fs.symlinkSync(brain(OTHER), path.join(brain(ID), 'scratch', 'to-other-brain'))
    expect((await removeAgyBrainDir(dirs, ID)).outcome).toBe('removed')
    expect(fs.existsSync(brain(ID))).toBe(false)
    expect(sentinelIntact()).toBe(true)
    expect(fs.existsSync(path.join(brain(OTHER), 'scratch', 'notes.md'))).toBe(true)
  })

  it('refuses a non-empty `.system_generated/worktrees`; an empty one is removed', async () => {
    const wt = path.join(brain(ID), '.system_generated', 'worktrees')
    write(path.join(wt, 'sub-1', 'README.md'))
    const res = await removeAgyBrainDir(dirs, ID)
    expect(res).toMatchObject({ outcome: 'refused' })
    expect((res as { reason: string }).reason).toContain(path.join(wt, 'sub-1'))
    expect(fs.existsSync(path.join(wt, 'sub-1', 'README.md'))).toBe(true)
    fs.rmSync(path.join(wt, 'sub-1'), { recursive: true })
    expect((await removeAgyBrainDir(dirs, ID)).outcome).toBe('removed')
  })

  it('refuses a `.git` FILE anywhere (a linked git worktree), and a `.git` link', async () => {
    const checkout = path.join(brain(ID), 'scratch', 'deep', 'checkout')
    write(path.join(checkout, '.git'), 'gitdir: /repo/.git/worktrees/checkout\n')
    write(path.join(checkout, 'uncommitted.ts'), 'work')
    const res = await removeAgyBrainDir(dirs, ID)
    expect(res).toMatchObject({ outcome: 'refused' })
    expect((res as { reason: string }).reason).toContain(path.join(checkout, '.git'))
    expect(fs.existsSync(path.join(checkout, 'uncommitted.ts'))).toBe(true)
    fs.unlinkSync(path.join(checkout, '.git'))
    fs.symlinkSync(sentinel, path.join(checkout, '.git'))
    expect((await removeAgyBrainDir(dirs, ID)).outcome).toBe('refused')
    expect(sentinelIntact()).toBe(true)
  })

  it('a real `.git` directory (a self-contained clone in scratch) is removed with the brain', async () => {
    write(path.join(brain(ID), 'scratch', 'clone', '.git', 'HEAD'), 'ref: refs/heads/main\n')
    expect((await removeAgyBrainDir(dirs, ID)).outcome).toBe('removed')
  })

  it('refuses when a directory inside is on another device (a mount), removing nothing', async () => {
    const mount = path.join(brain(ID), 'scratch', 'mnt')
    write(path.join(mount, 'remote.txt'))
    const lstat = async (p: string): Promise<fs.Stats> => {
      const st = await fs.promises.lstat(p)
      return p === mount
        ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 1 })
        : st
    }
    const res = await removeAgyBrainDir(dirs, ID, { fs: { lstat } })
    expect(res).toMatchObject({ outcome: 'refused' })
    expect((res as { reason: string }).reason).toMatch(/another device/)
    expect(fs.existsSync(path.join(mount, 'remote.txt'))).toBe(true)
    expect(fs.existsSync(path.join(brain(ID), 'scratch', 'notes.md'))).toBe(true)
  })

  it('refuses when `brain/<id>` itself is a mount point', async () => {
    const lstat = async (p: string): Promise<fs.Stats> => {
      const st = await fs.promises.lstat(p)
      return p === brain(ID)
        ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 1 })
        : st
    }
    expect(await removeAgyBrainDir(dirs, ID, { fs: { lstat } })).toMatchObject({
      outcome: 'refused',
      reason: expect.stringMatching(/mount point/)
    })
    expect(fs.existsSync(path.join(brain(ID), 'scratch', 'notes.md'))).toBe(true)
  })

  it('refuses when part of the tree cannot be read: what was not seen is not proven removable', async () => {
    const hidden = path.join(brain(ID), 'scratch')
    const readdir = async (p: string): Promise<string[]> => {
      if (p === hidden) throw Object.assign(new Error('EIO'), { code: 'EIO' })
      return fs.promises.readdir(p)
    }
    const res = await removeAgyBrainDir(dirs, ID, { fs: { readdir } })
    expect(res).toMatchObject({ outcome: 'refused' })
    expect((res as { reason: string }).reason).toContain('EIO')
    expect(fs.existsSync(path.join(hidden, 'notes.md'))).toBe(true)
  })

  it('reports a partial removal with the entries that stayed', async () => {
    const stuck = path.join(brain(ID), 'scratch', 'notes.md')
    const unlink = async (p: string): Promise<void> => {
      if (p === stuck) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return fs.promises.unlink(p)
    }
    const res = await removeAgyBrainDir(dirs, ID, { fs: { unlink } })
    expect(res).toMatchObject({
      outcome: 'partial',
      failures: [{ path: stuck, code: 'EBUSY' }]
    })
    expect(fs.existsSync(stuck)).toBe(true)
    expect(fs.existsSync(path.join(brain(ID), '.system_generated'))).toBe(false)
  })

  it('N1: a `brain/` swapped for a link between its check and its resolution is refused; the link target survives', async () => {
    const victim = path.join(base, 'victim-brain')
    write(path.join(victim, ID, 'keep.txt'), 'precious')
    let swapped = false
    const realpath = async (p: string): Promise<string> => {
      if (p === dirs.brainDir && !swapped) {
        swapped = true
        fs.renameSync(dirs.brainDir, path.join(base, 'old-brain'))
        fs.symlinkSync(victim, dirs.brainDir)
      }
      return fs.promises.realpath(p)
    }
    const res = await removeAgyBrainDir(dirs, ID, { fs: { realpath } })
    expect(res).toMatchObject({ outcome: 'refused', reason: expect.stringMatching(/changed/) })
    expect(fs.readFileSync(path.join(victim, ID, 'keep.txt'), 'utf8')).toBe('precious')
    expect(fs.existsSync(path.join(base, 'old-brain', ID, 'scratch', 'notes.md'))).toBe(true)
  })

  it('N1: a `brain/<id>` that is another directory by the time of the removal is refused', async () => {
    let first = true
    const lstat = async (p: string): Promise<fs.Stats> => {
      const st = await fs.promises.lstat(p)
      if (p !== brain(ID)) return st
      if (first) {
        first = false
        return st
      }
      // Every later look sees another inode under the same name. Not `st.ino + 1`: an NTFS file
      // id can exceed 2^53, where adding 1 yields the same number.
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        ino: st.ino === 1 ? 2 : 1
      })
    }
    const res = await removeAgyBrainDir(dirs, ID, { fs: { lstat } })
    expect(res).toMatchObject({ outcome: 'refused', reason: expect.stringMatching(/changed/) })
    expect(fs.existsSync(path.join(brain(ID), 'scratch', 'notes.md'))).toBe(true)
  })

  // POSIX mode 000 blocks traversal; Windows ACLs (and POSIX root) don't enforce this fixture.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'N3: the pre-walk changes nothing: an unreadable directory refuses and keeps its mode',
    async () => {
      const locked = path.join(brain(ID), 'scratch', 'locked')
      write(path.join(locked, 'x.txt'))
      fs.chmodSync(locked, 0o000)
      try {
        const res = await removeAgyBrainDir(dirs, ID)
        expect(res).toMatchObject({ outcome: 'refused' })
        expect((res as { reason: string }).reason).toContain('EACCES')
        expect(fs.statSync(locked).mode & 0o777).toBe(0o000)
      } finally {
        fs.chmodSync(locked, 0o755)
      }
      expect(fs.existsSync(path.join(locked, 'x.txt'))).toBe(true)
    }
  )
})
