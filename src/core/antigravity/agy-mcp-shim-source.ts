/** Version-keyed, import-free apart from Node built-ins: runs as a stdio MCP server under
 * agy, not inside the desktop app. The bearer authenticates HTTP, NOT a tool execution. */
export const AGY_MCP_SHIM_VERSION = 'v2'
export const AGY_MCP_SHIM_SOURCE = String.raw`'use strict'
const { createInterface } = require('node:readline')
const { Readable } = require('node:stream')
const url = process.env.CLAUDEUI_AGY_MCP_URL
const token = process.env.CLAUDEUI_AGY_MCP_TOKEN
let sessionId
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const error = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } })
async function forward(line) {
  let msg
  try { msg = JSON.parse(line) } catch { error(null, -32700, 'Invalid JSON'); return }
  if (!msg || Array.isArray(msg) || typeof msg !== 'object') { error(null, -32600, 'Invalid request'); return }
  const hasId = Object.hasOwn(msg, 'id')
  if (msg.method === 'server/discover') {
    if (hasId) error(msg.id, -32601, 'Method not found')
    return
  }
  try {
    if (!token || !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url)) throw Error()
    if (msg.method === 'initialize') sessionId = undefined
    const res = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(150000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream', ...(sessionId ? { 'mcp-session-id': sessionId } : {}) }, body: line })
    if (!res.ok) { await res.body?.cancel(); throw Error() }
    if (res.status === 202) { if (hasId) throw Error(); return }
    if (msg.method === 'initialize') sessionId = res.headers.get('mcp-session-id')
    const completed = (frame) => hasId && frame?.id === msg.id && ('error' in frame || 'result' in frame)
    if (res.headers.get('content-type')?.startsWith('text/event-stream')) {
      // SSE data is dispatched at the blank line, not at TCP chunk boundaries. Return on the
      // matching result even when the server keeps its stream open.
      const stream = Readable.from(res.body)
      const events = createInterface({ input: stream, crlfDelay: Infinity })
      try {
        let data = []
        for await (const s of events) {
          if (s.startsWith('data:')) data.push(s.slice(5).replace(/^ /, ''))
          else if (!s && data.length) {
            const frame = JSON.parse(data.join('\n')); data = []
            write(frame); if (completed(frame)) return
          }
        }
        if (hasId) throw Error()
      } finally { events.close(); stream.destroy() }
    } else {
      const frame = await res.json()
      if (hasId && !completed(frame)) throw Error()
      write(frame)
    }
  } catch { if (hasId) error(msg.id, -32000, 'ClaudeUI hosted server unavailable') }
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', line => { if (line.trim()) void forward(line) })
input.on('close', async () => {
  // Best effort: abrupt process death can't send DELETE. The host also retires any old
  // session on the next initialize. Don't hold stdio shutdown hostage to a dead host.
  if (sessionId) try {
    const res = await fetch(url, { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(1000),
      headers: { Authorization: 'Bearer ' + token, 'mcp-session-id': sessionId } })
    await res.body?.cancel()
  } catch {}
  process.exit(0)
})
`
