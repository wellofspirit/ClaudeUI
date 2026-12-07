/**
 * ClaudeUI's entry in agy's global `hooks.json` (`<gemini-dir>/config/hooks.json`, ADR-126): the
 * user's own file, of which a ClaudeUI build writes only its decision and record keys
 * (`AGY_HOOK_KEY` and `AGY_REC_KEY`; another build's keys are left alone).
 *
 * - Write: parse (an unparsable file is never touched: the caller refuses to start an agy session
 *   and names the file), keep every other key in its order, set both keys, write a uniquely named
 *   temp file beside the real one (through a symbolic link to its target, so a linked dotfile stays
 *   a link), re-read the target and compare it with what the change was based on just before the
 *   rename (a concurrent writer's change is not overwritten; the write is retried), keep the
 *   file's mode. Then read back.
 * - Verify: the file parses and both keys hold exactly this build's entries. agy re-reads the file on
 *   every call and runs NO hook when it does not parse, so this is checked before every spawn and
 *   prompt and on every change of the file (H5).
 * - Never removed (owner ruling, 2026-12-04): without ClaudeUI's environment the permission entry
 *   answers `allow` and the recorder prints nothing. The decision entry also defers under a build
 *   using a different switch. Settings › Antigravity explains this and names the file.
 */
import {
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  unwatchFile,
  watch,
  watchFile,
  writeSync,
  type FSWatcher,
  type Stats
} from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { logger } from '../services/logger'
import { AGY_HOOK_KEY } from './agy-hook-source'
import { AGY_REC_KEY, agyRecordEntry } from './agy-record-source'

const LOG = 'AgyHooksFile'

/** `hooks.json` cannot be used: it does not parse, or it cannot be written or read back. */
export class AgyHooksFileError extends Error {
  constructor(
    readonly file: string,
    message: string
  ) {
    super(message)
    this.name = 'AgyHooksFileError'
  }
}

/** agy's global hooks file for a gemini dir. */
export function agyHooksPath(geminiDir: string): string {
  return path.join(geminiDir, 'config', 'hooks.json')
}

type HooksRead =
  | { state: 'absent' }
  | { state: 'ok'; value: Record<string, unknown>; text: string }
  | { state: 'unparsable'; why: string }

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** Read and parse a hooks file. Its top level must be a JSON object. */
export function readAgyHooks(file: string): HooksRead {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    if (isMissing(err)) return { state: 'absent' }
    return { state: 'unparsable', why: `cannot be read (${(err as Error).message})` }
  }
  try {
    // agy loads a file with a UTF-8 byte order mark (capture 95); JSON.parse does not.
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { state: 'unparsable', why: 'is not a JSON object' }
    }
    return { state: 'ok', value: value as Record<string, unknown>, text }
  } catch (err) {
    return { state: 'unparsable', why: `is not valid JSON (${(err as Error).message})` }
  }
}

/** agy's events whose groups carry a `matcher` and a `hooks` list (its docs). */
const TOOL_EVENTS: ReadonlySet<string> = new Set(['PreToolUse', 'PostToolUse'])

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** One handler: `command` a string, `type` only `command`, `timeout` an integer (capture 95). */
function handlerProblem(handler: unknown): string | undefined {
  if (!isObject(handler)) return 'a handler is not an object'
  if (typeof handler.command !== 'string') return 'a handler has no command string'
  if (handler.type !== undefined && handler.type !== 'command') {
    return `a handler's type is ${JSON.stringify(handler.type)}, not "command"`
  }
  if (handler.timeout !== undefined && !Number.isInteger(handler.timeout)) {
    return "a handler's timeout is not a whole number"
  }
  return undefined
}

/** One matcher group: `matcher` a string, `hooks` a list of handlers. */
function groupProblem(group: unknown): string | undefined {
  if (!isObject(group)) return 'a group is not an object'
  if (group.matcher !== undefined && typeof group.matcher !== 'string') {
    return "a group's matcher is not a string"
  }
  if (!Array.isArray(group.hooks)) return 'a group has no hooks list'
  for (const handler of group.hooks) {
    const problem = handlerProblem(handler)
    if (problem) return problem
  }
  return undefined
}

/**
 * Why agy might not load the file's hooks: agy parses every top-level hook strictly and runs NO
 * hook at all when one does not parse (capture 95: a non-object hook, a string `timeout`, a
 * `type` other than `command`, an event given as an object all disabled ClaudeUI's own entry;
 * capture 100: a `timeout` written `30.0` or `3e1`), while it loads an unknown field or event
 * name, a handler with no `type`, a group with no `matcher`, a flat handler list on a non-tool
 * event and an empty `hooks` list (captures 95, 100). Anything outside the shapes agy is known to
 * load is refused: ClaudeUI cannot vouch for it.
 */
function schemaProblem(value: Record<string, unknown>): string | undefined {
  for (const [name, hook] of Object.entries(value)) {
    const problem = ((): string | undefined => {
      if (!isObject(hook)) return 'is not an object'
      for (const [key, events] of Object.entries(hook)) {
        if (key === 'enabled') {
          if (typeof events !== 'boolean') return '"enabled" is not true or false'
          continue
        }
        if (!Array.isArray(events)) return `"${key}" is not a list`
        for (const item of events) {
          const itemProblem = TOOL_EVENTS.has(key)
            ? groupProblem(item)
            : isObject(item) && 'hooks' in item
              ? groupProblem(item)
              : handlerProblem(item)
          if (itemProblem) return `"${key}": ${itemProblem}`
        }
      }
      return undefined
    })()
    if (problem) return `its hook "${name}" ${problem}, and agy then loads no hook at all`
  }
  return undefined
}

/** An integer as JSON spells it: agy's decoder refuses `30.0` and `3e1` (capture 100). */
const INTEGER_LITERAL = /^-?(?:0|[1-9]\d*)$/

/**
 * A `timeout` whose number is not written as an integer, anywhere in the file: `JSON.parse`
 * reads `30.0` as 30, so the source text decides. Read through the reviver's source text where the
 * runtime offers it (Node, Electron and Bun do), else from the raw text.
 */
function timeoutLiteralProblem(text: string): string | undefined {
  const json = text.replace(/^\uFEFF/, '')
  let found: string | undefined
  let sourced = false
  JSON.parse(
    json,
    function (this: unknown, key: string, value: unknown, context?: { source?: string }) {
      if (context && typeof context.source === 'string') sourced = true
      if (key === 'timeout' && typeof value === 'number' && typeof context?.source === 'string') {
        if (!INTEGER_LITERAL.test(context.source)) found ??= context.source
      }
      return value
    }
  )
  if (!sourced) {
    for (const match of json.matchAll(/"timeout"\s*:\s*(-?[\d.eE+-]+)/g)) {
      if (!INTEGER_LITERAL.test(match[1])) {
        found ??= match[1]
        break
      }
    }
  }
  return found === undefined
    ? undefined
    : `a handler's timeout is written ${found}, not as a whole number, and agy then loads no hook at all`
}

/**
 * Why the global hooks file does not hold this build's entry, as agy will load it, or undefined
 * when it does: it must parse, every hook in it must have a shape agy loads, and this build's key
 * must hold exactly its entry.
 */
export function agyHooksProblem(
  file: string,
  entry: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const read = readAgyHooks(file)
  if (read.state === 'absent') return `${file} is missing`
  if (read.state === 'unparsable') return `${file} ${read.why}`
  const schema = schemaProblem(read.value) ?? timeoutLiteralProblem(read.text)
  if (schema) return `${file}: ${schema}`
  if (!isDeepStrictEqual(read.value[AGY_HOOK_KEY], entry)) {
    return `${file} no longer carries ClaudeUI's "${AGY_HOOK_KEY}" hook entry as written`
  }
  if (!isDeepStrictEqual(read.value[AGY_REC_KEY], agyRecordEntry(platform))) {
    return `${file} no longer carries ClaudeUI's "${AGY_REC_KEY}" hook entry as written`
  }
  return undefined
}

/** The file a write lands in: a symbolic link's target (a dangling link is refused). */
function writeTarget(file: string): string {
  let isLink = false
  try {
    isLink = lstatSync(file).isSymbolicLink()
  } catch (err) {
    if (!isMissing(err)) throw new AgyHooksFileError(file, `${file} cannot be inspected`)
  }
  if (!isLink) return file
  try {
    return realpathSync.native(file)
  } catch {
    throw new AgyHooksFileError(file, `${file} is a symbolic link to a file that does not exist`)
  }
}

const MAX_ATTEMPTS = 3

/**
 * Rewrite the file with `change` applied to its parsed content (`undefined`: nothing to change);
 * true when the file changed.
 */
function updateAgyHooks(
  file: string,
  change: (base: Record<string, unknown>) => Record<string, unknown> | undefined
): boolean {
  const target = writeTarget(file)
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const before = readAgyHooks(target)
    if (before.state === 'unparsable') {
      throw new AgyHooksFileError(
        file,
        `${file} ${before.why}; ClaudeUI does not change a file it cannot parse. Fix or remove it to use Antigravity in ClaudeUI.`
      )
    }
    const next = change(before.state === 'ok' ? before.value : {})
    if (next === undefined) return false
    const text = `${JSON.stringify(next, null, 2)}\n`
    let mode = 0o600
    try {
      mode = statSync(target).mode & 0o777
    } catch {
      /* a new file */
    }
    const dir = path.dirname(target)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = path.join(
      dir,
      `.${path.basename(target)}.claudeui-${process.pid}-${randomBytes(6).toString('hex')}.tmp`
    )
    const fd = openSync(temp, 'wx', mode)
    try {
      // The umask must not change the mode the file had.
      fchmodSync(fd, mode)
      writeSync(fd, text)
    } finally {
      closeSync(fd)
    }
    // Someone else wrote the file since it was read: base the change on theirs.
    const now = readAgyHooks(target)
    const unchanged =
      before.state === 'absent'
        ? now.state === 'absent'
        : now.state === 'ok' && now.text === before.text
    if (!unchanged) {
      unlinkSync(temp)
      continue
    }
    renameSync(temp, target)
    return true
  }
  throw new AgyHooksFileError(
    file,
    `${file} kept changing while ClaudeUI was writing its hook entry`
  )
}

function asFileError(file: string, err: unknown): AgyHooksFileError {
  return err instanceof AgyHooksFileError
    ? err
    : new AgyHooksFileError(file, `${file} could not be written: ${(err as Error).message}`)
}

/** Make the file carry this build's entry, then read it back. Throws {@link AgyHooksFileError}. */
export function installAgyHooksEntry(
  file: string,
  entry: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform
): void {
  try {
    updateAgyHooks(file, (base) => {
      const recorder = agyRecordEntry(platform)
      if (
        isDeepStrictEqual(base[AGY_HOOK_KEY], entry) &&
        isDeepStrictEqual(base[AGY_REC_KEY], recorder)
      )
        return undefined
      // A copy keeps every key in place; a new key goes last.
      return { ...base, [AGY_HOOK_KEY]: entry, [AGY_REC_KEY]: recorder }
    })
  } catch (err) {
    throw asFileError(file, err)
  }
  const problem = agyHooksProblem(file, entry, platform)
  if (problem) throw new AgyHooksFileError(file, problem)
}

/** How often the stat poll looks at a watched file (it follows a symbolic link; a folder watch does not). */
export const AGY_HOOKS_POLL_MS = 1000

/** The `fs` functions {@link watchAgyHooks} uses: tests inject them to fire callbacks themselves. */
export interface AgyWatchFs {
  watch: typeof watch
  watchFile: typeof watchFile
  unwatchFile: typeof unwatchFile
}

const NODE_WATCH_FS: AgyWatchFs = { watch, watchFile, unwatchFile }

/**
 * Watch hooks files for any change (H5), two ways:
 *  - the folder of each, so a file replaced by a rename (as ClaudeUI and most editors write) is
 *    seen at once; an error re-creates that watcher, and when that fails too the poll carries on;
 *  - a stat poll of the file itself, which follows a symbolic link: a change to a linked file's
 *    target, or a link pointed elsewhere, never reaches the link's folder (macOS FSEvents).
 * `onChange` re-verifies. A folder that does not exist is not watched (its file is still polled).
 * Returns the stop function.
 */
export function watchAgyHooks(
  files: readonly string[],
  onChange: () => void,
  pollMs = AGY_HOOKS_POLL_MS,
  fsApi: AgyWatchFs = NODE_WATCH_FS
): () => void {
  let stopped = false
  const watchers = new Map<string, FSWatcher>()
  const watchFolder = (file: string, retry: boolean): void => {
    const name = path.basename(file)
    try {
      const watcher = fsApi.watch(path.dirname(file), { persistent: false }, (_event, changed) => {
        if (changed === null || String(changed) === name) onChange()
      })
      watcher.on('error', (err) => {
        watcher.close()
        watchers.delete(file)
        onChange()
        if (stopped) return
        logger.warn(LOG, `watching ${path.dirname(file)} failed (${err.message}): watching again`)
        if (retry) watchFolder(file, false)
      })
      watchers.set(file, watcher)
    } catch (err) {
      if (!retry) {
        logger.warn(
          LOG,
          `cannot watch ${path.dirname(file)} again (${(err as Error).message}): polling only`
        )
      }
    }
  }
  const polled: Array<[string, (curr: Stats, prev: Stats) => void]> = []
  for (const file of files) {
    watchFolder(file, true)
    const listener = (curr: Stats, prev: Stats): void => {
      if (
        curr.mtimeMs !== prev.mtimeMs ||
        curr.ino !== prev.ino ||
        curr.size !== prev.size ||
        curr.nlink !== prev.nlink
      ) {
        onChange()
      }
    }
    fsApi.watchFile(file, { interval: pollMs, persistent: false }, listener)
    polled.push([file, listener])
  }
  return () => {
    stopped = true
    for (const watcher of watchers.values()) watcher.close()
    watchers.clear()
    for (const [file, listener] of polled) fsApi.unwatchFile(file, listener)
  }
}
