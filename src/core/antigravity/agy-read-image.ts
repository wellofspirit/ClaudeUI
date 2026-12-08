/**
 * The image an agy read showed the model, for the tool card (Critical: ClaudeUI reads a user file).
 *
 * agy sends no image bytes over ACP (live probe, agy 1.5.25): a completed `read_file` /
 * `view_file` on an image answers only the text `Showing binary file of type image/png`, with the
 * file in `locations` and in the call's input. The bytes go to the model alone. So ClaudeUI reads
 * the file itself, and only when every check below holds:
 *
 *  - the call is `read_file` (`Path`) or `view_file` (`AbsolutePath`, else `Path`): the
 *    `PATH_TOOLS` fields the permission ladder checks (`agy-ladder-adapter.ts`). The field must be
 *    present and equal to the call's single location, so the file is the one the gate decided on;
 *  - the status is `completed` and the result text is exactly agy's marker naming an `image/*` type;
 *  - the path is absolute and already normal (no `.`/`..`, no doubled separators), not a network
 *    or device path (`\\host\share`, `\\?\`, `//…`), not under `/dev`, `/proc` or `/sys`, and not
 *    a POSIX namespace path (`/net`, `/Network`, …: an automounter): reading one would leave the
 *    machine or block;
 *  - one descriptor, opened `O_NOFOLLOW | O_NONBLOCK` (where the platform has them), is a regular
 *    file of 1 byte to {@link AGY_READ_IMAGE_MAX_BYTES}; it is read through that descriptor, so a
 *    file swapped for a symbolic link or a FIFO after a check is never followed or waited on;
 *  - its first bytes are a PNG, JPEG, GIF or WebP. The type shown is the one the bytes say (a JPEG
 *    named `.png` still shows), never anything else.
 *
 * Live (`mapAgyUpdate`, synchronous, in place, so output order is unchanged): ONLY for frames that
 * passed the gate's tripwire (`AgyRunner`, after `gate.toolEvent`): a completed call the hook never
 * saw, or one it denied, trips the session before it is mapped. The permission request's
 * announcement frame never reaches this. agy has just read the file, so it is cached.
 *
 * Cold load (`attachAgyReplayImages`, asynchronous, after the pure `convertAgyReplay`): the paths
 * come from agy's stored conversation, which may have been made outside ClaudeUI (agy's own app or
 * terminal) and never passed its gate. So any path is read only for a conversation ClaudeUI has
 * OPENED (an `agy_conversation_meta` row, written on a new conversation and on a resume alike: a
 * terminal conversation resumed here once counts, the owner's ruling of 2026-12-08); any other
 * loads only files inside its working folder (real paths, opened by the real path checked; never
 * when that folder is the home folder or a root). Newest first, at most
 * {@link AGY_REPLAY_MAX_IMAGES} images, {@link AGY_REPLAY_MAX_TOTAL_BYTES} and
 * {@link AGY_REPLAY_MAX_ATTEMPTS} files tried per load. The file is read as it is NOW: one changed
 * or deleted since the turn shows as it is, or not.
 *
 * Windows has no `O_NOFOLLOW`/`O_NONBLOCK`: a final link is followed there (the cold containment
 * still checks the real path). A working folder on a network volume (an SMB/NFS mount, which a
 * plain path cannot be told apart from) can make the live read slow.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ContentBlock, ToolResultImage } from '../../shared/types'
import { isImageMediaType, type ImageMediaType } from '../../shared/types/content'
import { mapAcpUpdate, type AcpMapperOutput, type AcpMapperState } from '../acp/acp-event-mapper'
import type { AcpSessionUpdate, AcpToolCallUpdate } from '../acp/acp-protocol'
import {
  isPosixNamespacePath,
  isRemoteWindowsPath,
  suspiciousWindowsPath
} from '../pi/pi-path-scope'
import { blobStore } from '../services/blob-store'
import { logger } from '../services/logger'
import { isPathInside } from '../services/path-containment'

const LOG = 'AgyReadImage'

export const AGY_READ_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const AGY_REPLAY_MAX_IMAGES = 20
export const AGY_REPLAY_MAX_TOTAL_BYTES = 50 * 1024 * 1024
/** Files tried per load, found or not: a history of deleted images must not stall its paint. */
export const AGY_REPLAY_MAX_ATTEMPTS = 50

/** agy's answer for a binary file (1.5.25). */
const MARKER = /^Showing binary file of type (image\/[A-Za-z0-9.+-]+)$/

/** The input field(s) that name the file, as the ladder reads them. */
const IMAGE_READ_TOOLS: Readonly<Record<string, readonly string[]>> = {
  read_file: ['Path'],
  view_file: ['AbsolutePath', 'Path']
}

/** The open flags: no link followed, no FIFO waited on. Undefined constants (Windows) are left out. */
function openFlags(): number {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  return O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0)
}

/** The bytes' own type, when it is one ClaudeUI shows. */
export function sniffImageType(bytes: Buffer): ImageMediaType | null {
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg'
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1')))
    return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp'
  return null
}

/** A path this module may open at all (see the header). */
export function readablePath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!p || !pathApi.isAbsolute(p) || pathApi.normalize(p) !== p) return false
  if (isRemoteWindowsPath(p)) return false
  if (platform === 'win32') return !suspiciousWindowsPath(p)
  // Devices and kernel views: an image is never there, and opening one can act.
  if (/^\/(dev|proc|sys)(\/|$)/.test(p)) return false
  return !isPosixNamespacePath(p, platform)
}

/** The file an image read showed, or null when this frame is not one (see the header). */
export function agyImageReadPath(update: AcpToolCallUpdate): string | null {
  if (update.status !== 'completed') return null
  const fields = IMAGE_READ_TOOLS[update.name ?? '']
  if (!fields) return null
  const texts = (update.content ?? []).filter(
    (item) => item?.type === 'content' && item.content?.type === 'text'
  )
  const text =
    texts.length === 1 && texts[0].type === 'content' && texts[0].content.type === 'text'
      ? texts[0].content.text
      : typeof update.rawOutput === 'string' && texts.length === 0
        ? update.rawOutput
        : null
  if (text === null || !MARKER.test(text.trim())) return null
  const input = (update.rawInput ?? update.args) as Record<string, unknown> | undefined
  if (!input || typeof input !== 'object') return null
  const field = fields.find((name) => typeof input[name] === 'string' && input[name] !== '')
  const requested = field ? (input[field] as string) : null
  const locations = update.locations ?? []
  if (!requested || locations.length !== 1 || locations[0]?.path !== requested) return null
  return readablePath(requested) ? requested : null
}

function asImage(fileName: string, bytes: Buffer): ToolResultImage | null {
  const mediaType = sniffImageType(bytes)
  if (!mediaType || !isImageMediaType(mediaType)) return null
  const ref = blobStore.putBytes(mediaType, bytes)
  return ref ? { mediaType, ...ref, fileName } : null
}

/** Read the image through one descriptor. Null for anything that is not one. Never throws. */
export function loadImageSync(p: string): ToolResultImage | null {
  let fd: number | null = null
  try {
    fd = fs.openSync(p, openFlags())
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size <= 0 || stat.size > AGY_READ_IMAGE_MAX_BYTES) return null
    // Sized from `fstat`, one byte over, so a file that grew since is refused rather than cut.
    // Never a cap-sized buffer: the blob store keeps the Buffer it is given, backing store and
    // all, and counts only its length.
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    for (;;) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, null)
      if (n === 0) break
      length += n
      if (length > stat.size) return null
    }
    return asImage(path.basename(p), buffer.subarray(0, length))
  } catch (err) {
    logger.debug(LOG, `no image from ${p}: ${err instanceof Error ? err.message : String(err)}`)
    return null
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

/** {@link loadImageSync} without blocking: the cold load's reader, within `maxBytes`. */
export async function loadImage(
  p: string,
  maxBytes = AGY_READ_IMAGE_MAX_BYTES
): Promise<ToolResultImage | null> {
  let handle: fs.promises.FileHandle | null = null
  try {
    handle = await fs.promises.open(p, openFlags())
    const stat = await handle.stat()
    const cap = Math.min(maxBytes, AGY_READ_IMAGE_MAX_BYTES)
    if (!stat.isFile() || stat.size <= 0 || stat.size > cap) return null
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
      if (bytesRead === 0) break
      length += bytesRead
      if (length > stat.size) return null
    }
    return asImage(path.basename(p), buffer.subarray(0, length))
  } catch (err) {
    logger.debug(LOG, `no image from ${p}: ${err instanceof Error ? err.message : String(err)}`)
    return null
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * `mapAcpUpdate`, plus the image of a completed image read. Use ONLY for frames that passed the
 * gate's tripwire (the runner's `session/update` path), never for the permission request's
 * announcement.
 */
export function mapAgyUpdate(
  update: AcpSessionUpdate,
  state: AcpMapperState,
  now?: number
): AcpMapperOutput[] {
  const outputs = mapAcpUpdate(update, state, now)
  const call = toolCallOf(update)
  if (!call) return outputs
  return outputs.map((output) => {
    if (output.kind !== 'tool_result' || output.images || output.toolUseId !== call.toolCallId) {
      return output
    }
    const file = agyImageReadPath(call)
    const image = file ? loadImageSync(file) : null
    return image ? { ...output, images: [image] } : output
  })
}

/**
 * The images of a cold-loaded conversation's image reads, added to its `tool_result` blocks.
 * `ranHere`: ClaudeUI has opened the conversation (any path); otherwise only files inside `cwd`.
 */
export async function attachAgyReplayImages<T extends ContentBlockHolder>(
  updates: readonly AcpSessionUpdate[],
  messages: T[],
  policy: { ranHere: boolean; cwd: string | null }
): Promise<T[]> {
  const reads = new Map<string, string>()
  for (const update of updates) {
    const call = toolCallOf(update)
    const file = call ? agyImageReadPath(call) : null
    if (call && file && !reads.has(call.toolCallId)) reads.set(call.toolCallId, file)
  }
  if (reads.size === 0) return messages
  const root = policy.ranHere ? null : await realRoot(policy.cwd)
  if (!policy.ranHere && root === null) return messages

  const images = new Map<string, ToolResultImage>()
  let total = 0
  let attempts = 0
  // Newest first: a long conversation shows its latest images, not its first.
  for (const [toolUseId, file] of [...reads].reverse()) {
    if (images.size >= AGY_REPLAY_MAX_IMAGES || attempts >= AGY_REPLAY_MAX_ATTEMPTS) break
    attempts++
    // Contained: open the real path that was checked, not the string agy stored.
    const target = root === null ? file : await resolvedInside(root, file)
    if (target === null) continue
    const image = await loadImage(target, AGY_REPLAY_MAX_TOTAL_BYTES - total)
    if (!image) continue
    total += image.bytes
    images.set(toolUseId, image)
  }
  if (images.size === 0) return messages
  return messages.map((message) => {
    if (!message.content.some((b) => b.type === 'tool_result' && images.has(b.toolUseId))) {
      return message
    }
    return {
      ...message,
      content: message.content.map((block) => {
        if (block.type !== 'tool_result' || block.images) return block
        const image = images.get(block.toolUseId)
        return image ? { ...block, images: [image] } : block
      })
    }
  })
}

/** A tool call frame (`tool_call` / `tool_call_update`), else null. */
function toolCallOf(update: AcpSessionUpdate): AcpToolCallUpdate | null {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')
    return null
  const call = update as AcpToolCallUpdate
  return typeof call.toolCallId === 'string' && call.toolCallId !== '' ? call : null
}

/** Anything with a content array: a `ChatMessage`. */
interface ContentBlockHolder {
  content: ContentBlock[]
}

/** The working folder's real path; null when there is none, or it is the home folder or a root (containment there means nothing). */
async function realRoot(cwd: string | null): Promise<string | null> {
  if (!cwd || !readablePath(cwd)) return null
  try {
    const root = await fs.promises.realpath(cwd)
    const home = await fs.promises.realpath(os.homedir()).catch(() => os.homedir())
    return root === home || path.dirname(root) === root ? null : root
  } catch {
    return null
  }
}

/** The file's real path when it is inside the working folder (a link inside cannot point out). */
async function resolvedInside(root: string, file: string): Promise<string | null> {
  try {
    const real = await fs.promises.realpath(file)
    return isPathInside(root, real) ? real : null
  } catch {
    return null
  }
}
