import { AGY_HOOK_ENV } from './agy-hook-source'

// Separate key and file: never let a recorder answer PreToolUse, alter a result, or continue the model loop.
// Bump the script version on source changes; bump the entry key only if the installed entry
// (command/matcher/timeout) changes. Each process selects its script through its own env.
export const AGY_REC_VERSION = '2'
export const AGY_REC_KEY = 'claudeui-rec-v1'
export const AGY_REC_FILE = 'claudeui-agy-record.cjs'
export const AGY_REC_COMMAND = `sh -c 'if [ -n "$CLAUDEUI_AGY_REC" ]; then NODE_OPTIONS= ELECTRON_RUN_AS_NODE=1 "$CLAUDEUI_AGY_NODE" "$CLAUDEUI_AGY_REC" >/dev/null 2>&1; fi; cat >/dev/null; exit 0'`
export function agyRecordEntry(): Record<string, unknown> {
  const handler = { type: 'command', command: AGY_REC_COMMAND, timeout: 3 }
  return { PostToolUse: [{ matcher: '*', hooks: [handler] }], Stop: [handler] }
}
export const AGY_REC_SOURCE = `'use strict'
const http = require('node:http')
const end = () => process.exit(0)
setTimeout(end, 1000)
async function record() {
  const url = new URL('/record', process.env.${AGY_HOOK_ENV.url})
  const token = process.env.${AGY_HOOK_ENV.token}
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !token) return end()
  // Tool results can be many MiB. Parse here, off the host loop, and send only the
  // child detector's call identity and the tracker's idle Stop, never arguments or output.
  process.stdin.setEncoding('utf8')
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const { hookEventName, conversationId, rootConversationId, toolCall, fullyIdle } = JSON.parse(text)
  if ((hookEventName !== 'PostToolUse' && hookEventName !== 'Stop') ||
      typeof conversationId !== 'string' || typeof rootConversationId !== 'string') return end()
  const body = { hookEventName, conversationId, rootConversationId }
  if (hookEventName === 'PostToolUse') {
    if (typeof toolCall?.id !== 'string') return end()
    body.toolCall = { id: toolCall.id }
    if (typeof toolCall.name === 'string') body.toolCall.name = toolCall.name
  } else if (typeof fullyIdle === 'boolean') body.fullyIdle = fullyIdle
  const req = http.request(url, {method:'POST', agent:false, headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}}, end)
  req.on('error', end)
  req.end(JSON.stringify(body))
}
record().catch(end)
`
