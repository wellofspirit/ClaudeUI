/**
 * The Windows entry self-test (ADR-126): before a session's gate reports ready, run the hook
 * entry's command exactly as agy does and check what it prints. agy trusts the whole stdout of a
 * hook as the decision, and fails open on anything it cannot parse, so a Command Processor
 * `AutoRun` (it runs in every `cmd` without `/d`), a blocked `cmd.exe` or a runtime that does not
 * run as Node would silently turn the approval gate off. Two runs:
 *  1. the switch off: the entry must answer `{"decision":"allow"}`, nothing else (run at every
 *     gate start);
 *  2. the switch on, the real script and runtime but no gate address and empty stdin: the script
 *     must print its fail-closed deny for a payload that is not JSON, nothing else (a pass is
 *     cached for the app run).
 * Never run in agy's workspace: the working directory is the script's own folder.
 */
import path from 'node:path'
import { runCapture, type RunFn } from '../harness/detect/run'
import { AGY_GATE_UNAVAILABLE, AGY_HOOK_ENV, AGY_NO_CWD_IN_PATH_ENV } from './agy-hook-source'

/** Each run's bound; the whole process tree is killed at it. */
export const AGY_ENTRY_SELFTEST_TIMEOUT_MS = 10_000

const ALLOW = '{"decision":"allow"}'
const PAYLOAD_DENY = `{"decision":"deny","reason":"${AGY_GATE_UNAVAILABLE} the payload is not JSON"}`
const SEEN_MAX = 160

export interface AgyEntrySelfTestInput {
  /** The entry's `command`, as written in `hooks.json`. */
  command: string
  /** The hook script (`CLAUDEUI_AGY_HOOK_V2`) and the runtime that runs it (`CLAUDEUI_AGY_NODE`). */
  script: string
  runtime: string
  /** The environment ClaudeUI gives the agy it spawns (default: this process's). */
  baseEnv?: NodeJS.ProcessEnv
}

/** Runs the test; a problem text, or undefined when the entry answers as it should. */
export type AgyEntrySelfTest = (input: AgyEntrySelfTestInput) => Promise<string | undefined>

const passed = new Set<string>()

/** Forget every pass (tests). */
export function resetAgyEntrySelfTestCache(): void {
  passed.clear()
}

/** agy's spawn environment without the gate's address and token and without any entry switch. */
function entryEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue
    if (/^(?:ANTIGRAVITY_|CLAUDEUI_AGY_)/i.test(key)) continue
    if (key.toLowerCase() === AGY_NO_CWD_IN_PATH_ENV.toLowerCase()) continue
    env[key] = value
  }
  return { ...env, [AGY_NO_CWD_IN_PATH_ENV]: '1', ...extra }
}

function cmdExe(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.systemroot ?? 'C:\\Windows'
  return path.win32.join(root, 'System32', 'cmd.exe')
}

function describeSeen(stdout: string, code: number | null): string {
  const text = stdout.length > SEEN_MAX ? `${stdout.slice(0, SEEN_MAX)}…` : stdout
  return `it printed ${JSON.stringify(text)} and exited with ${code ?? 'no code'}`
}

const HINT =
  'A Command Processor AutoRun, a blocked cmd.exe, or a runtime that does not run as Node can cause this.'

async function check(
  run: RunFn,
  input: AgyEntrySelfTestInput,
  env: NodeJS.ProcessEnv,
  extra: Record<string, string>,
  expected: string,
  label: string,
  /** What answers in this run, named when it times out: `cmd.exe`, or the runtime. */
  answerer: string
): Promise<string | undefined> {
  const result = await run(cmdExe(env), ['/s', '/c', `"${input.command}"`], {
    timeoutMs: AGY_ENTRY_SELFTEST_TIMEOUT_MS,
    env: entryEnv(env, extra),
    // Windows-only test: the script's folder in Windows path terms, whatever host runs the tests.
    cwd: path.win32.dirname(input.script),
    maxStdoutBytes: 4096,
    windowsVerbatimArguments: true
  })
  if (result.error !== undefined) {
    return `${label}: cmd.exe could not be started (${result.error}). ${HINT}`
  }
  if (result.timedOut) {
    return `${label}: ${answerer} did not answer within ${AGY_ENTRY_SELFTEST_TIMEOUT_MS / 1000} s.`
  }
  const stdout = result.stdout.replace(/\r\n$/, '')
  if (stdout === expected && result.code === 0) return undefined
  return `${label}: expected ${JSON.stringify(expected)} and exit 0, but ${describeSeen(result.stdout, result.code)}. ${HINT}`
}

/**
 * The real self-test, over `run` (default: the real runner; `cmd.exe` by absolute path, the
 * command as one verbatim command line, empty stdin, a tree kill at the bound). The switch-off
 * check (cmd built-ins only, so cheap, and what a changed AutoRun or `PATH` would break) runs at
 * every call; only a pass of the switch-on runtime check is cached for the app run, per runtime,
 * script and command.
 */
export async function runAgyEntrySelfTest(
  input: AgyEntrySelfTestInput,
  run: RunFn = runCapture
): Promise<string | undefined> {
  const key = [input.runtime, input.script, input.command].join('\0')
  const env = input.baseEnv ?? process.env
  const off = await check(run, input, env, {}, ALLOW, 'with the switch off', 'cmd.exe')
  if (off !== undefined) return off
  if (passed.has(key)) return undefined
  const on = await check(
    run,
    input,
    env,
    { [AGY_HOOK_ENV.hook]: input.script, [AGY_HOOK_ENV.node]: input.runtime },
    PAYLOAD_DENY,
    'with the switch on',
    input.runtime
  )
  if (on !== undefined) return on
  passed.add(key)
  return undefined
}
