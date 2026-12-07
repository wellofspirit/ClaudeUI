/**
 * Removing one agy conversation's `brain/<id>/` folder (Antigravity delete, ADR-025): the plaintext
 * transcript, the agent's `scratch/` and agy's own logs, which `agy conversations clean` leaves
 * behind (P-D3). The caller (`antigravity-session-delete.ts`) removes it only after agy itself has
 * dropped the conversation; this module decides only WHAT may be removed, and never follows a link.
 *
 * Containment, in order (S6 spec §4.5 with the design review's m5 and m6):
 *  1. The id is a canonical conversation id again (the function is exported).
 *  2. `antigravity-cli/` and `brain/` are real directories, not links: agy makes both itself, so
 *     a link there is not agy's layout and nothing is removed. The gemini dir above them MAY be a
 *     link (a dotfiles `~/.gemini`).
 *  3. The target is `realpath(brain)/<id>`, and must sit directly in it; the resolved `brain/` must
 *     be the directory step 2 checked (same device and inode), and `brain/<id>` is re-checked the
 *     same way just before the removal (a swap in between is refused).
 *  4. `brain/<id>` that is a link, or not a directory, is unlinked itself (never followed). One on
 *     another device than `brain/` (a mount) is refused.
 *  5. A no-follow pre-walk refuses the whole removal when it finds any `.git` that is not a real
 *     directory (a `.git` FILE marks a linked git worktree: removing it loses uncommitted work and
 *     leaves the repository a stale registration, ADR-112 "What can be removed"; a `.git` link is refused the same
 *     way), any entry inside a real `.system_generated/worktrees/` (subagent checkouts agy should
 *     have removed itself), a directory on another device, or anything it could not read (what
 *     was not seen cannot be proven removable). The pre-walk changes nothing (no `chmod`).
 *  6. `removeTreeLinkSafe` with the device check on: every link is unlinked and never entered, so
 *     a `/fork` pointing at the original's files and any link the agent made keep their targets.
 *
 * `antigravity-cli/worktrees/` (where agy keeps subagent worktrees now) is never touched.
 * Residual (ADR-112's): Node has no no-follow `openat`, so a link swapped in between an `lstat` and
 * the unlink is not closed; agy is stopped first, so only a deliberately backgrounded job remains.
 */
import * as fs from 'node:fs'
import path from 'node:path'
import { isPathInside } from '../services/path-containment'
import {
  errorCode,
  removeTreeLinkSafe,
  scanTreeLinkSafe,
  type TreeFailure,
  type TreeFs
} from '../services/worktree-fs'
import { isAgyConversationId } from './agy-ids'
import type { AgyDataDirs } from './agy-data-dirs'

export type AgyBrainRemoval =
  /** `brain/<id>` no longer exists (or never did). */
  | { outcome: 'removed'; path: string }
  /** Nothing was removed: `reason` says why. */
  | { outcome: 'refused'; path: string; reason: string }
  /** The walk removed what it could; these entries (and the folders holding them) stay. */
  | { outcome: 'partial'; path: string; failures: TreeFailure[] }

export interface AgyBrainDeps {
  /** The filesystem calls (tests inject a foreign `st.dev` or a failure). */
  fs?: Partial<TreeFs> & { realpath?: (p: string) => Promise<string> }
  /** Test seam: the id check, so a forged id can reach the containment check behind it. */
  isConversationId?: (value: unknown) => boolean
}

/** How many unreadable or refused paths a refusal names. */
const NAMED_PATHS = 3

/**
 * Remove `brain/<cid>` of `dirs` link-safely, or refuse. Never throws: a filesystem error is a
 * refusal (before the walk) or a `partial` (during it).
 */
export async function removeAgyBrainDir(
  dirs: Pick<AgyDataDirs, 'appDir' | 'brainDir'>,
  cid: string,
  deps: AgyBrainDeps = {}
): Promise<AgyBrainRemoval> {
  const lstat = deps.fs?.lstat ?? ((p: string) => fs.promises.lstat(p))
  const realpath = deps.fs?.realpath ?? ((p: string) => fs.promises.realpath(p))
  const unlink = deps.fs?.unlink ?? ((p: string) => fs.promises.unlink(p))
  const nominal = path.join(dirs.brainDir, String(cid))
  const refuse = (reason: string, at = nominal): AgyBrainRemoval => ({
    outcome: 'refused',
    path: at,
    reason
  })

  if (!(deps.isConversationId ?? isAgyConversationId)(cid)) {
    return refuse(`not an Antigravity conversation id: ${JSON.stringify(cid)}`)
  }

  // 2. agy's own folders, as agy makes them.
  let brainSt: fs.Stats | undefined
  for (const dir of [dirs.appDir, dirs.brainDir]) {
    let st: fs.Stats
    try {
      st = await lstat(dir)
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return { outcome: 'removed', path: nominal }
      return refuse(`could not read ${dir} (${errorCode(err)})`)
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return refuse(`${dir} is not a real directory (a link or a file): not agy's layout`)
    }
    brainSt = st
  }

  // 3. The target sits directly in the real brain folder, the very one step 2 checked: a
  // `brain/` swapped for a link between the two is a different directory (review N1).
  let root: string
  let rootSt: fs.Stats
  try {
    root = await realpath(dirs.brainDir)
    rootSt = await lstat(root)
  } catch (err) {
    return refuse(`could not resolve ${dirs.brainDir} (${errorCode(err)})`)
  }
  if (!brainSt || !sameDirectory(brainSt, rootSt)) {
    return refuse(`${dirs.brainDir} changed while it was being checked`)
  }
  const rootDevice = rootSt.dev
  const target = path.join(root, cid)
  if (path.dirname(target) !== root || !isPathInside(root, target)) {
    return refuse(`${target} is not directly inside ${root}`, target)
  }

  // 4. What the target itself is.
  let st: fs.Stats
  try {
    st = await lstat(target)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { outcome: 'removed', path: target }
    return refuse(`could not read it (${errorCode(err)})`, target)
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    try {
      await unlink(target)
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') {
        return {
          outcome: 'partial',
          path: target,
          failures: [{ path: target, code: errorCode(err) }]
        }
      }
    }
    return { outcome: 'removed', path: target }
  }
  if (st.dev !== rootDevice) return refuse('it is a mount point (another device)', target)

  // 5. The pre-walk.
  const worktrees = path.join(target, '.system_generated', 'worktrees')
  const checkouts: string[] = []
  const failures = await scanTreeLinkSafe(
    target,
    (p, entry) => {
      const gitMarker =
        path.basename(p) === '.git' && (entry.isSymbolicLink() || !entry.isDirectory())
      if (gitMarker || path.dirname(p) === worktrees) checkouts.push(p)
    },
    { device: rootDevice, fs: deps.fs }
  )
  if (checkouts.length > 0) {
    return refuse(
      `it holds what may be a git worktree with uncommitted work: ${checkouts.slice(0, NAMED_PATHS).join(', ')}`,
      target
    )
  }
  if (failures.length > 0) {
    const named = failures
      .slice(0, NAMED_PATHS)
      .map((f) => `${f.path} (${f.code === 'EXDEV' ? 'another device' : f.code})`)
    return refuse(`not every entry could be checked: ${named.join(', ')}`, target)
  }

  // 6. The removal, of the very directory checked and scanned.
  try {
    if (!sameDirectory(st, await lstat(target))) {
      return refuse('it changed while it was being checked', target)
    }
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { outcome: 'removed', path: target }
    return refuse(`could not read it (${errorCode(err)})`, target)
  }
  const removal = await removeTreeLinkSafe(target, { device: rootDevice, fs: deps.fs })
  return removal.removed
    ? { outcome: 'removed', path: target }
    : { outcome: 'partial', path: target, failures: removal.failures }
}

/** Read only a child's first inbox message (cap 181). Never trust an artifact path from the hook.
 * As for removal, the gemini dir itself may be a link; nothing below it may be one. The file
 * is opened no-follow, checked by inode, and read with a byte cap rather than readFile. */
export async function readAgyChildInvokeId(
  dirs: Pick<AgyDataDirs, 'appDir' | 'brainDir'>,
  root: string,
  child: string
): Promise<string | null> {
  if (!isAgyConversationId(root) || !isAgyConversationId(child) || root === child) return null
  try {
    if (dirs.brainDir !== path.join(dirs.appDir, 'brain')) return null
    const childDir = path.join(dirs.brainDir, child)
    const generated = path.join(childDir, '.system_generated')
    const inbox = path.join(generated, 'messages')
    const chain = new Map<string, fs.Stats>()
    for (const dir of [dirs.appDir, dirs.brainDir, childDir, generated, inbox]) {
      const st = await fs.promises.lstat(dir)
      if (
        !st.isDirectory() ||
        (chain.has(dirs.brainDir) && st.dev !== chain.get(dirs.brainDir)!.dev)
      )
        return null
      chain.set(dir, st)
    }

    // Names are random UUIDs, not sequence numbers. read.json is an acknowledgement index,
    // not a message. An ambiguous earliest file or an oversized listing gives no link.
    let first: { path: string; stat: fs.Stats; time: number } | undefined
    let tied = false
    let entries = 0
    for await (const entry of await fs.promises.opendir(inbox)) {
      if (++entries > 128) return null
      if (!entry.name.endsWith('.json') || !isAgyConversationId(entry.name.slice(0, -5))) continue
      const file = path.join(inbox, entry.name)
      const stat = await fs.promises.lstat(file)
      if (!stat.isFile() || stat.dev !== chain.get(inbox)!.dev || stat.nlink !== 1) return null
      const time = stat.birthtimeMs || stat.mtimeMs
      if (!first || time < first.time) {
        first = { path: file, stat, time }
        tied = false
      } else if (time === first.time) tied = true
    }
    // Windows has no O_NOFOLLOW: the lstat above (a link is not a file), the inode and link-count
    // comparison after the open and the directory chain re-check below stand in for it there.
    const noFollow = fs.constants.O_NOFOLLOW ?? 0
    if (!first || tied || first.stat.size > 256 * 1024) return null
    if (!noFollow && process.platform !== 'win32') return null
    const fh = await fs.promises.open(
      first.path,
      fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0)
    )
    try {
      const opened = await fh.stat()
      if (
        !opened.isFile() ||
        opened.dev !== first.stat.dev ||
        opened.ino !== first.stat.ino ||
        opened.size !== first.stat.size ||
        opened.nlink !== 1
      )
        return null
      for (const [dir, stat] of chain) {
        if (!sameDirectory(stat, await fs.promises.lstat(dir))) return null
      }
      const bytes = Buffer.alloc(opened.size + 1)
      const { bytesRead } = await fh.read(bytes, 0, bytes.length, 0)
      if (bytesRead !== opened.size) return null
      const message = JSON.parse(bytes.toString('utf8', 0, bytesRead))
      const call = message?.sourceMetadata?.tool?.toolCall
      return message?.sender === root &&
        message.recipient === child &&
        call?.name === 'invoke_subagent' &&
        typeof call.id === 'string' &&
        call.id.length > 0
        ? call.id
        : null
    } finally {
      await fh.close()
    }
  } catch {
    // Missing/partial while agy writes it, refused layout, or malformed JSON: no attribution.
    return null
  }
}

function sameDirectory(before: fs.Stats, after: fs.Stats): boolean {
  return (
    after.isDirectory() &&
    !after.isSymbolicLink() &&
    after.dev === before.dev &&
    after.ino === before.ino
  )
}
