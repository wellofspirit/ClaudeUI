/**
 * Where an X-Agent may be told to run (`dispatch_agent`'s `workdir`, ADR-033 / ADR-105): a
 * directory the dispatching session itself may work in, so naming it hands the target nothing the
 * parent did not have. That is the parent's own working directory, or one of the user's
 * `additionalDirectories` (the merge of the user, project and local Claude settings; those an
 * untrusted workspace's own settings list do not count, #331, so the dispatcher passes them only
 * while it is trusted).
 *
 * One function, called from `CrossEngineDispatcher.launchRun` before anything spawns. The
 * containment test is `session-tools`' (`withinOrEqual`, the one `session_start` applies to its
 * `cwd`): both sides are compared by real path, so a symlink or a junction inside the parent's tree
 * that leads out of it is outside.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { expandHome, resolveAdditionalDirectories } from './additional-directories'
import { uiPath, withinOrEqual } from './session-tools'

export type WorkdirResolution =
  | {
      ok: true
      /** The directory's real path, in the style a session's cwd carries (`uiPath`): where the target runs. */
      cwd: string
    }
  | { ok: false; text: string }

/**
 * Resolve `workdir` (absolute, `~`-relative, or relative to `parentCwd`) and check that it is an
 * existing directory inside `parentCwd` or one of `additionalDirectories`.
 *
 * The answer is the REAL path, not the spelling given: what was checked is what the target is
 * started in, so a link swapped in after this returns cannot redirect it. The containment verdict
 * comes before the existence one, so a refusal never tells the caller whether a path OUTSIDE its
 * reach exists. An additional directory that does not exist contains nothing and is skipped by the
 * comparison itself.
 */
export function resolveDispatchWorkdir(
  workdir: string,
  parentCwd: string,
  additionalDirectories: readonly string[] = [],
  /** A sentence appended to a containment refusal (why a listed directory does not count). */
  refusalNote?: string
): WorkdirResolution {
  const resolved = path.resolve(parentCwd, expandHome(workdir))
  const shown = workdir === resolved ? resolved : `${workdir} (${resolved})`
  const roots = [
    ...new Set([parentCwd, ...resolveAdditionalDirectories(additionalDirectories, parentCwd)])
  ]
  if (!roots.some((root) => withinOrEqual(root, resolved))) {
    return {
      ok: false,
      text:
        `dispatch_agent "workdir" ${shown} is not inside your working directory or the user's ` +
        `additional directories (${roots.join(', ')}). Use a directory inside one of them.` +
        (refusalNote ? ` ${refusalNote}` : '')
    }
  }
  let real: string
  try {
    real = fs.realpathSync.native(resolved)
    if (!fs.statSync(real).isDirectory()) {
      return { ok: false, text: `dispatch_agent "workdir" ${shown} is not a directory.` }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return {
      ok: false,
      text:
        code === 'ENOENT' || code === 'ENOTDIR'
          ? `dispatch_agent "workdir" ${shown} does not exist. Create the directory first ` +
            '(a git worktree, for instance), then dispatch again.'
          : `dispatch_agent "workdir" ${shown} cannot be read (${code ?? 'unreadable'}).`
    }
  }
  return { ok: true, cwd: uiPath(real) }
}
