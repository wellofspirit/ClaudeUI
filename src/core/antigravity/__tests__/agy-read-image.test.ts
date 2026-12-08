/** @vitest-environment node */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ContentBlock } from '../../../shared/types'
import { createAcpMapperState } from '../../acp/acp-event-mapper'
import type { AcpSessionUpdate, AcpToolCallUpdate } from '../../acp/acp-protocol'
import { blobStore } from '../../services/blob-store'
import {
  AGY_READ_IMAGE_MAX_BYTES,
  AGY_REPLAY_MAX_ATTEMPTS,
  AGY_REPLAY_MAX_IMAGES,
  agyImageReadPath,
  attachAgyReplayImages,
  loadImage,
  loadImageSync,
  mapAgyUpdate,
  readablePath,
  sniffImageType
} from '../agy-read-image'

/** A 1×1 PNG and a JPEG header: real magic bytes, which is all the reader checks. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
)
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00])

let dir: string
let outside: string
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-read-image-')))
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-read-outside-')))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(outside, { recursive: true, force: true })
})

function write(name: string, bytes: Buffer, root = dir): string {
  const file = path.join(root, name)
  fs.writeFileSync(file, bytes)
  return file
}

/** The completed update agy 1.5.25 sent for `read_file` on a PNG (the live probe), for `file`. */
function readUpdate(file: string, over: Partial<AcpToolCallUpdate> = {}): AcpToolCallUpdate {
  return {
    toolCallId: 'call_1',
    name: 'read_file',
    args: { Path: file },
    status: 'completed',
    kind: 'read',
    title: `File ${path.basename(file)}`,
    locations: [{ path: file }],
    rawInput: { Path: file },
    rawOutput: 'Showing binary file of type image/png',
    content: [
      { type: 'content', content: { type: 'text', text: 'Showing binary file of type image/png' } }
    ],
    ...over
  } as AcpToolCallUpdate
}

describe('agyImageReadPath — which frames are an image read', () => {
  it("takes the probe's frame, and view_file by its AbsolutePath", () => {
    const file = write('red.png', PNG)
    expect(agyImageReadPath(readUpdate(file))).toBe(file)
    expect(
      agyImageReadPath(
        readUpdate(file, {
          name: 'view_file',
          rawInput: { AbsolutePath: file },
          args: { AbsolutePath: file }
        })
      )
    ).toBe(file)
  })

  it.each([
    ['a failed call', { status: 'failed' }],
    ['another tool', { name: 'write_file' }],
    ['other text', { content: [{ type: 'content', content: { type: 'text', text: 'hello' } }] }],
    [
      'a non-image binary',
      {
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Showing binary file of type application/pdf' }
          }
        ]
      }
    ],
    ['no gated field (location alone)', { rawInput: {}, args: {} }],
    ['a location that is not the input', { locations: [{ path: '/elsewhere/red.png' }] }],
    ['two locations', { locations: [{ path: 'X' }, { path: 'X' }] }]
  ])('refuses %s', (_label, over) => {
    const file = write('red.png', PNG)
    const update = readUpdate(file, over as Partial<AcpToolCallUpdate>)
    if (_label === 'two locations') update.locations = [{ path: file }, { path: file }]
    expect(agyImageReadPath(update)).toBeNull()
  })

  it('refuses a relative or unnormalised path', () => {
    expect(agyImageReadPath(readUpdate('red.png'))).toBeNull()
    expect(agyImageReadPath(readUpdate(`${dir}/x/../red.png`))).toBeNull()
  })
})

describe('readablePath — never a network, device or namespace path', () => {
  it.each([
    ['\\\\host\\share\\x.png', 'win32'],
    ['\\\\?\\C:\\x.png', 'win32'],
    ['\\\\.\\C:\\x.png', 'win32'],
    ['//host/share/x.png', 'darwin'],
    ['/net/host/x.png', 'darwin'],
    ['/dev/stdin', 'linux'],
    ['/a/./b.png', 'darwin'],
    ['C:\\a\\..\\b.png', 'win32']
  ] as const)('refuses %s on %s', (p, platform) => {
    expect(readablePath(p, platform)).toBe(false)
  })

  it('takes a plain absolute path', () => {
    expect(readablePath('/Users/me/shot.png', 'darwin')).toBe(true)
    expect(readablePath('C:\\Users\\me\\shot.png', 'win32')).toBe(true)
  })
})

describe('loadImageSync / loadImage — one descriptor, real image bytes only', () => {
  it('loads a PNG as a blob, typed by its bytes (a JPEG named .png shows as JPEG)', async () => {
    const png = loadImageSync(write('red.png', PNG))
    expect(png).toMatchObject({ mediaType: 'image/png', bytes: PNG.length, fileName: 'red.png' })
    expect(blobStore.get(png!.blobId)?.data.equals(PNG)).toBe(true)
    expect(loadImageSync(write('photo.png', JPEG))?.mediaType).toBe('image/jpeg')
    expect((await loadImage(write('async.png', PNG)))?.mediaType).toBe('image/png')
  })

  it('keeps no more memory alive than the image itself (the blob store keeps the Buffer it gets)', async () => {
    const sync = loadImageSync(write('small.png', PNG))
    const async_ = await loadImage(write('small2.png', Buffer.concat([PNG, Buffer.from([0])])))
    for (const image of [sync, async_]) {
      expect(blobStore.get(image!.blobId)!.data.buffer.byteLength).toBeLessThanOrEqual(
        PNG.length + 2
      )
    }
  })

  it('loads nothing for text, an empty file, a missing file or an oversize one', async () => {
    expect(loadImageSync(write('notes.png', Buffer.from('not an image')))).toBeNull()
    expect(loadImageSync(write('empty.png', Buffer.alloc(0)))).toBeNull()
    expect(loadImageSync(path.join(dir, 'missing.png'))).toBeNull()
    const big = Buffer.alloc(AGY_READ_IMAGE_MAX_BYTES + 1)
    PNG.copy(big)
    expect(loadImageSync(write('big.png', big))).toBeNull()
    expect(await loadImage(path.join(dir, 'big.png'))).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('never follows a symbolic link', async () => {
    const target = write('real.png', PNG)
    const link = path.join(dir, 'link.png')
    fs.symlinkSync(target, link)
    expect(loadImageSync(link)).toBeNull()
    expect(await loadImage(link)).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('never waits on a FIFO', async () => {
    const fifo = path.join(dir, 'pipe.png')
    execFileSync('mkfifo', [fifo])
    expect(loadImageSync(fifo)).toBeNull()
    expect(await loadImage(fifo)).toBeNull()
  })

  it('sniffs the four shown types and nothing else', () => {
    expect(sniffImageType(PNG)).toBe('image/png')
    expect(sniffImageType(JPEG)).toBe('image/jpeg')
    expect(sniffImageType(Buffer.from('GIF89a......'))).toBe('image/gif')
    expect(sniffImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp')
    expect(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull()
  })
})

describe('mapAgyUpdate — the live path', () => {
  it("adds the image to the completed read's tool_result, and nothing to any other", () => {
    const file = write('red.png', PNG)
    const state = createAcpMapperState()
    const announce = { sessionUpdate: 'tool_call', ...readUpdate(file, { status: 'in_progress' }) }
    expect(
      mapAgyUpdate(announce as AcpSessionUpdate, state, 1).some((o) => o.kind === 'tool_result')
    ).toBe(false)
    const done = { sessionUpdate: 'tool_call_update', ...readUpdate(file) } as AcpSessionUpdate
    const result = mapAgyUpdate(done, state, 2).find((o) => o.kind === 'tool_result')
    expect(result).toMatchObject({
      kind: 'tool_result',
      toolUseId: 'call_1',
      result: 'Showing binary file of type image/png',
      images: [{ mediaType: 'image/png', fileName: 'red.png' }]
    })

    const text = createAcpMapperState()
    const other = {
      sessionUpdate: 'tool_call_update',
      ...readUpdate(write('notes.png', Buffer.from('x')))
    } as AcpSessionUpdate
    const plain = mapAgyUpdate(other, text, 3).find((o) => o.kind === 'tool_result')
    expect(plain && 'images' in plain).toBe(false)
  })
})

describe('attachAgyReplayImages — the cold policy', () => {
  function replay(file: string): {
    updates: AcpSessionUpdate[]
    messages: { content: ContentBlock[] }[]
  } {
    return {
      updates: [{ sessionUpdate: 'tool_call_update', ...readUpdate(file) } as AcpSessionUpdate],
      messages: [
        {
          content: [
            {
              type: 'tool_result',
              toolUseId: 'call_1',
              toolResult: 'Showing binary file of type image/png'
            }
          ]
        }
      ]
    }
  }
  const imagesOf = (messages: { content: ContentBlock[] }[]) =>
    messages.flatMap((m) =>
      m.content.flatMap((b) => (b.type === 'tool_result' ? (b.images ?? []) : []))
    )

  it('a conversation ClaudeUI ran shows its image wherever it is', async () => {
    const { updates, messages } = replay(write('desk.png', PNG, outside))
    const out = await attachAgyReplayImages(updates, messages, { ranHere: true, cwd: dir })
    expect(imagesOf(out)).toHaveLength(1)
    // Published objects are never mutated.
    expect(imagesOf(messages)).toHaveLength(0)
  })

  it('a conversation from outside ClaudeUI shows only images inside its working folder', async () => {
    const inside = replay(write('in.png', PNG))
    expect(
      imagesOf(
        await attachAgyReplayImages(inside.updates, inside.messages, { ranHere: false, cwd: dir })
      )
    ).toHaveLength(1)
    const away = replay(write('away.png', PNG, outside))
    expect(
      imagesOf(
        await attachAgyReplayImages(away.updates, away.messages, { ranHere: false, cwd: dir })
      )
    ).toHaveLength(0)
    expect(
      imagesOf(
        await attachAgyReplayImages(inside.updates, inside.messages, { ranHere: false, cwd: null })
      )
    ).toHaveLength(0)
  })

  it('never treats the home folder or a root as a working folder to contain in', async () => {
    const { updates, messages } = replay(write('in.png', PNG))
    for (const cwd of [os.homedir(), path.parse(dir).root]) {
      expect(
        imagesOf(await attachAgyReplayImages(updates, messages, { ranHere: false, cwd }))
      ).toEqual([])
    }
  })

  it('newest first, at most AGY_REPLAY_MAX_IMAGES images and AGY_REPLAY_MAX_ATTEMPTS tries', async () => {
    // Distinct bytes per file, so each is its own blob.
    const files = Array.from({ length: AGY_REPLAY_MAX_IMAGES + 5 }, (_, i) =>
      write(`shot-${i}.png`, Buffer.concat([PNG, Buffer.from([i])]))
    )
    const updates = files.map(
      (file, i) =>
        ({
          sessionUpdate: 'tool_call_update',
          ...readUpdate(file, { toolCallId: `call_${i}` })
        }) as AcpSessionUpdate
    )
    const messages = [
      {
        content: files.map((_, i): ContentBlock => ({
          type: 'tool_result',
          toolUseId: `call_${i}`,
          toolResult: ''
        }))
      }
    ]
    const out = await attachAgyReplayImages(updates, messages, { ranHere: true, cwd: null })
    const shown = out[0].content
      .filter((b) => b.type === 'tool_result' && b.images)
      .map((b) => (b as { toolUseId: string }).toolUseId)
    expect(shown).toHaveLength(AGY_REPLAY_MAX_IMAGES)
    // The oldest five are the ones left out.
    expect(shown).not.toContain('call_0')
    expect(shown).toContain(`call_${files.length - 1}`)

    // A history of deleted files stops trying after the attempt cap.
    const gone = Array.from({ length: AGY_REPLAY_MAX_ATTEMPTS + 10 }, (_, i) => ({
      sessionUpdate: 'tool_call_update',
      ...readUpdate(path.join(dir, `gone-${i}.png`), { toolCallId: `gone_${i}` })
    })) as AcpSessionUpdate[]
    const kept = write('kept.png', PNG)
    const first = {
      sessionUpdate: 'tool_call_update',
      ...readUpdate(kept, { toolCallId: 'kept' })
    } as AcpSessionUpdate
    const withOldest = await attachAgyReplayImages(
      [first, ...gone],
      [{ content: [{ type: 'tool_result', toolUseId: 'kept', toolResult: '' }] }],
      { ranHere: true, cwd: null }
    )
    expect(imagesOf(withOldest)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'a folder inside the working folder that links out does not count as inside',
    async () => {
      write('away.png', PNG, outside)
      fs.symlinkSync(outside, path.join(dir, 'linked'))
      const { updates, messages } = replay(path.join(dir, 'linked', 'away.png'))
      const out = await attachAgyReplayImages(updates, messages, { ranHere: false, cwd: dir })
      expect(imagesOf(out)).toHaveLength(0)
    }
  )
})
