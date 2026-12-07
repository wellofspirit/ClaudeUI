/**
 * The Antigravity approval gate's transport (ADR-126): one loopback HTTP listener per agy process,
 * on `127.0.0.1:0`, with `POST /pre-tool` and the observation-only `POST /record`, behind a bearer token minted per start and
 * compared in constant time (`PiBridgeHost`'s model, much smaller: the gate answers at once, and a
 * human ask goes through ACP, not through this host).
 *
 * Transport only: the caller's `decide` owns the policy and the record it keeps (it runs before
 * the answer is written, so a record exists before agy can report the call; H1). A body over the
 * cap is a 413, malformed JSON a 400, a `decide` that throws a 500: the hook denies on anything
 * but a 200.
 *
 * The token is in agy's environment and so reachable from the agent's own shell commands: a forged
 * hook request can plant a hosted record, but that record is inert without an independently
 * matching live ACP call; duplicate ids trip. Recorder traffic never authorizes a call.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { logger } from '../services/logger'

const LOG = 'AgyGateHost'

/** agy's payload with the large content fields stripped by the hook (N5); a prompt can still be long. */
export const AGY_GATE_MAX_BODY_BYTES = 8 * 1024 * 1024

/** The recorder forwards only identity and idle status. Bound the host-loop parse even if a
 * client ignores that contract and submits a raw result; no observation can authorize a call. */
export const AGY_RECORD_MAX_BODY_BYTES = 256 * 1024

export const AGY_GATE_ROUTE = '/pre-tool'

export type AgyGateDecide = (payload: unknown) => { decision: string; reason?: string }

export class AgyGateHost {
  private server: Server | null = null
  private readonly sockets = new Set<Socket>()
  private token = ''

  constructor(
    private readonly decide: AgyGateDecide,
    private readonly maxBodyBytes = AGY_GATE_MAX_BODY_BYTES,
    private readonly record?: (payload: unknown) => void
  ) {}

  /** Listen on an ephemeral loopback port with a fresh token. */
  start(): Promise<{ url: string; token: string }> {
    this.token = randomBytes(32).toString('hex')
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handle(req, res))
      server.on('connection', (socket) => {
        this.sockets.add(socket)
        socket.on('close', () => this.sockets.delete(socket))
      })
      let listening = false
      server.on('error', (err) => {
        if (!listening) {
          reject(err)
          return
        }
        logger.warn(LOG, `server error: ${err instanceof Error ? err.message : String(err)}`)
      })
      server.listen(0, '127.0.0.1', () => {
        listening = true
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          reject(new Error('the gate could not read its listen address'))
          return
        }
        this.server = server
        resolve({ url: `http://127.0.0.1:${addr.port}`, token: this.token })
      })
    })
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'POST' || (req.url !== AGY_GATE_ROUTE && req.url !== '/record')) {
      res.writeHead(404).end()
      return
    }
    const expected = Buffer.from(`Bearer ${this.token}`, 'utf8')
    const provided = Buffer.from(req.headers.authorization ?? '', 'utf8')
    if (
      this.token === '' ||
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    ) {
      res.writeHead(401).end()
      return
    }
    const limit =
      req.url === '/record'
        ? Math.min(this.maxBodyBytes, AGY_RECORD_MAX_BODY_BYTES)
        : this.maxBodyBytes
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      size += chunk.length
      if (size > limit) {
        // Answered at once; the rest is read and dropped so the hook gets the 413, not a reset.
        tooLarge = true
        chunks.length = 0
        res.writeHead(413, { Connection: 'close' }).end()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) return
      let payload: unknown
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        res.writeHead(400).end()
        return
      }
      let answer: { decision: string; reason?: string }
      try {
        if (req.url === '/record') {
          this.record?.(payload)
          res.writeHead(204).end()
          return
        }
        answer = this.decide(payload)
      } catch (err) {
        logger.error(LOG, `decide failed: ${err instanceof Error ? err.message : String(err)}`)
        res.writeHead(500).end()
        return
      }
      const body = JSON.stringify(answer)
      res
        .writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        })
        .end(body)
    })
    req.on('error', () => {
      /* the hook went away: nothing to answer */
    })
  }

  /** Stop listening and drop every connection. Idempotent. */
  dispose(): void {
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    this.server?.close()
    this.server = null
    this.token = ''
  }
}
