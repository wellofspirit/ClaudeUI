/**
 * The Antigravity approval hook (ADR-126): the `claudeui-v<N>` entry ClaudeUI keeps in agy's global
 * `hooks.json`, and the Node script that entry runs.
 *
 * The entry carries no ClaudeUI path. agy runs a hook's `command` with `sh -c` (on Windows with
 * `cmd /s /c`: {@link AGY_HOOK_COMMAND_WIN32}, same contract, no marker); ours runs the
 * script named by this entry's versioned switch with the runtime named by `CLAUDEUI_AGY_NODE`, both set only
 * on the `agy acp` ClaudeUI spawns. Without them (the user's own `agy`) it answers `allow`, which
 * agy treats as no hook at all (probed). `ELECTRON_RUN_AS_NODE` is set on the hook's own exec only
 * (on agy's env it would reach every command the agent runs), and `NODE_OPTIONS` is cleared there.
 * agy 1.5.25 fails open on hook errors. The shell drains stdin, then prints either the completed
 * decision (without its marker) or an explicit deny.
 *
 * The script fails closed: anything but a 200 with a known decision from the gate prints a deny
 * with the reason. It re-serialises the decision (never echoes the gate's bytes), strips the large
 * content arguments before posting (N5), and uses Node built-ins only. Bump
 * {@link AGY_HOOK_VERSION} with any change to the source: the file is written to a version-keyed
 * folder so an upgrade never rewrites a file a running agy is executing.
 */

/** Bump with every change to {@link AGY_HOOK_SOURCE}. */
export const AGY_HOOK_VERSION = '5'

/** Omitted only at toolCall.args's top level. Shared with the consent hash for ACP and MCP. */
export const AGY_STRIPPED_ARGS = [
  'Content',
  'Replacement',
  'CodeContent',
  'ReplacementChunks'
] as const

export const AGY_HOOK_FILE = 'claudeui-agy-hook.cjs'

/** Every key ClaudeUI has written in agy's `hooks.json` starts so (`claudeui`, `claudeui-v1`, …). */
export const AGY_HOOK_KEY_PREFIX = 'claudeui'

/** Bump with every change to the entry ({@link AGY_HOOK_COMMAND}, matcher, timeout). */
export const AGY_HOOK_ENTRY_VERSION = '2'

/**
 * The key this build owns: one per entry version, so two ClaudeUI builds with different entries
 * (a development build beside the installed one) each keep their own and never rewrite the other's.
 * Only the entry whose switch ClaudeUI sets at spawn asks this gate; every other entry defers.
 */
export const AGY_HOOK_KEY = `${AGY_HOOK_KEY_PREFIX}-v${AGY_HOOK_ENTRY_VERSION}`

/** agy's own limit for the hook (seconds); the script gives up on the gate before it. */
export const AGY_HOOK_TIMEOUT_S = 60

/** A shorter wait for the gate's answer (tests); the script caps it at 15 s from process start. */
export const AGY_HOOK_TIMEOUT_ENV = 'CLAUDEUI_AGY_HOOK_TIMEOUT_MS'

/** The environment `agy acp` gets: the hook, its runtime, and the gate's address and token. */
export const AGY_HOOK_ENV = {
  hook: `CLAUDEUI_AGY_HOOK_V${AGY_HOOK_ENTRY_VERSION}`,
  recorder: 'CLAUDEUI_AGY_REC',
  node: 'CLAUDEUI_AGY_NODE',
  url: 'CLAUDEUI_AGY_GATE_URL',
  token: 'CLAUDEUI_AGY_GATE_TOKEN'
} as const

export const AGY_GATE_UNAVAILABLE = 'ClaudeUI permission gate unavailable:'
/**
 * The deny the entry prints when the script gave no answer. On Windows it sits unquoted in a
 * `cmd` block, so its text must hold none of `( ) & | < > ^ % ! "` (a test asserts it).
 */
export const AGY_NO_ANSWER_DENY = `{"decision":"deny","reason":"${AGY_GATE_UNAVAILABLE} the hook gave no complete answer"}`
export const AGY_HOOK_END = 'claudeui-agy-end'
export const AGY_HOOK_DECISIONS = ['allow', 'auto_approve', 'force_ask', 'deny'] as const
const BARE = AGY_HOOK_DECISIONS.map((d) => `'{"decision":"${d}"}'`).join('|')
const WITH_REASON = AGY_HOOK_DECISIONS.map((d) => `'{"decision":"${d}","reason":"'*'"}'`).join('|')

/** The `sh -c` command of the entry (POSIX sh; agy runs hooks with `sh -c` on macOS and Linux). */
export const AGY_HOOK_COMMAND =
  `if [ -n "$${AGY_HOOK_ENV.hook}" ]; then ` +
  `out=$(ELECTRON_RUN_AS_NODE=1 NODE_OPTIONS= "$${AGY_HOOK_ENV.node}" "$${AGY_HOOK_ENV.hook}"); ` +
  `cat >/dev/null 2>&1; ` +
  `end='\n${AGY_HOOK_END}'; json=; ` +
  `case $out in *"$end") json=\${out%"$end"} ;; esac; ` +
  `case $json in *'\n'*) json= ;; ${BARE}) ;; ${WITH_REASON}) ;; *) json= ;; esac; ` +
  `if [ -n "$json" ]; then printf '%s' "$json"; else printf '%s' '${AGY_NO_ANSWER_DENY}'; fi; ` +
  `else cat >/dev/null; printf '%s' '{"decision":"allow"}'; fi`

/**
 * Windows only: agy (Go) will not run a bare command that resolves to a file in its own working
 * directory, and a hook that fails to start fails open (a `cmd.bat` in the workspace defeated the
 * approval hook, probed). With this set, `cmd` does not search the working directory either, so
 * the hook's `cmd /s /c` runs System32's. Every agy ClaudeUI spawns gets it (`agy-data-dirs.ts`).
 */
export const AGY_NO_CWD_IN_PATH_ENV = 'NoDefaultCurrentDirectoryInExePath'

/**
 * The `cmd /s /c` command of the entry on Windows (agy runs a hook as `cmd /s /c "<command>"`,
 * probed, so the command runs exactly as written). The decision is the script's alone: a nonzero
 * exit of the runtime (a crash, a missing script or runtime, an unset variable) prints the deny
 * instead, and `exit /b 0` ends every branch, because a failing hook fails open (a hook error is
 * no decision). The switch-off branch runs only `cmd` built-ins: nothing there can be hijacked
 * by a file in agy's working directory. There is no stdin drain (a hook that never reads its
 * payload works with one above the pipe buffers, probed). The deny's text holds no `cmd`
 * metacharacter ({@link AGY_NO_ANSWER_DENY}).
 */
export const AGY_HOOK_COMMAND_WIN32 =
  `(if defined ${AGY_HOOK_ENV.hook} (` +
  `set "ELECTRON_RUN_AS_NODE=1" & set "NODE_OPTIONS=" & ` +
  `"%${AGY_HOOK_ENV.node}%" "%${AGY_HOOK_ENV.hook}%" || echo ${AGY_NO_ANSWER_DENY}` +
  `) else (echo {"decision":"allow"})) & exit /b 0`

/** The command of the entry for `platform`. */
export function agyHookCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? AGY_HOOK_COMMAND_WIN32 : AGY_HOOK_COMMAND
}

/** The value of {@link AGY_HOOK_KEY} for `platform`: every tool, every call. */
export function agyHooksEntry(
  platform: NodeJS.Platform = process.platform
): Record<string, unknown> {
  return {
    PreToolUse: [
      {
        matcher: '*',
        hooks: [{ type: 'command', command: agyHookCommand(platform), timeout: AGY_HOOK_TIMEOUT_S }]
      }
    ]
  }
}

/**
 * The hook script. CommonJS, Node built-ins only, no ClaudeUI imports: it runs under Electron as
 * Node or a system Node, outside the app.
 */
export const AGY_HOOK_SOURCE = `'use strict'
// ClaudeUI's Antigravity approval hook (ADR-126), version ${AGY_HOOK_VERSION}. Generated by ClaudeUI:
// do not edit. Reads agy's PreToolUse payload on stdin, asks ClaudeUI's gate, prints its decision.
// Any failure prints a deny.
const http = require('http')

const DECISIONS = ${JSON.stringify(AGY_HOOK_DECISIONS)}
// Under agy's 60 s entry timeout, including Node startup. Tests may only shorten the wait.
const GATE_TIMEOUT_MS = Math.min(15000, Math.max(100, Number(process.env.${AGY_HOOK_TIMEOUT_ENV}) || 15000))
const MAX_STDIN_BYTES = 64 * 1024 * 1024
const MAX_ANSWER_BYTES = 64 * 1024
const MAX_REASON_CHARS = 4000
// Large content the gate never reads (N5), in the arguments and in the payload itself.
const STRIPPED = ${JSON.stringify(AGY_STRIPPED_ARGS)}
const STRIPPED_TOP = ['lastUserInput']

let done = false
function print(answer) {
  if (done) return
  done = true
  clearTimeout(timer)
  // POSIX: the sh wrapper strips and checks the end marker. Windows: cmd cannot check one and agy
  // rejects text after the JSON (a hook that fails open), so the answer is the bare JSON.
  const json = JSON.stringify(answer)
  process.stdout.write(process.platform === 'win32' ? json : json + '\\n${AGY_HOOK_END}', () => process.exit(0))
}
function deny(why) {
  print({ decision: 'deny', reason: '${AGY_GATE_UNAVAILABLE} ' + why })
}
const timer = setTimeout(() => deny('no answer within ' + GATE_TIMEOUT_MS + ' ms'), Math.max(0, GATE_TIMEOUT_MS - performance.now()))

// agy's JSON reader rejects lone surrogate escapes. Repair after slicing, which can split a pair.
function wellFormed(s) {
  return typeof s.toWellFormed === 'function'
    ? s.toWellFormed()
    : s.replace(/[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]/g, '\\uFFFD')
}

function ask(body) {
  let url
  try {
    url = new URL('/pre-tool', process.env.${AGY_HOOK_ENV.url} || '')
  } catch (e) {
    return deny('no gate address')
  }
  const token = process.env.${AGY_HOOK_ENV.token} || ''
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !token) {
    return deny('no gate address')
  }
  const req = http.request(
    {
      host: '127.0.0.1',
      port: url.port,
      path: url.pathname,
      method: 'POST',
      agent: false,
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    },
    (res) => {
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_ANSWER_BYTES) {
          req.destroy()
          return deny('the gate answer is too large')
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (res.statusCode !== 200) return deny('the gate answered ' + res.statusCode)
        let answer
        try {
          answer = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch (e) {
          return deny('the gate answer is not JSON')
        }
        if (!answer || typeof answer !== 'object' || !DECISIONS.includes(answer.decision)) {
          return deny('the gate answer has no decision')
        }
        const out = { decision: answer.decision }
        if (typeof answer.reason === 'string' && answer.reason !== '') {
          out.reason = wellFormed(answer.reason.slice(0, MAX_REASON_CHARS))
        }
        print(out)
      })
      res.on('error', () => deny('the gate connection failed'))
    }
  )
  req.on('error', (e) => deny('cannot reach the gate (' + (e && e.code ? e.code : 'error') + ')'))
  req.end(body)
}

const input = []
let inputSize = 0
process.stdin.on('data', (chunk) => {
  inputSize += chunk.length
  if (inputSize > MAX_STDIN_BYTES) return deny('the payload is too large')
  input.push(chunk)
})
process.stdin.on('error', () => deny('cannot read the payload'))
process.stdin.on('end', () => {
  if (done) return
  let payload
  try {
    payload = JSON.parse(Buffer.concat(input).toString('utf8'))
  } catch (e) {
    return deny('the payload is not JSON')
  }
  if (payload && typeof payload === 'object') {
    for (const key of STRIPPED_TOP) delete payload[key]
  }
  const args = payload && payload.toolCall && payload.toolCall.args
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    for (const key of STRIPPED) delete args[key]
  }
  ask(JSON.stringify(payload))
})
`
