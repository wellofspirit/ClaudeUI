import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

// Vitest and ClaudeUI keep their private HOME. Only the agy child uses the keyring HOME.
export function launch() {
  const home = userInfo().homedir
  const command = process.env.CLAUDEUI_ANTIGRAVITY_CLI || join(home, '.local', 'bin', 'agy')
  return {
    launch: { command, args: [], env: { HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
    version: null
  }
}

export function skipLiveAgy(): boolean {
  return process.env.AGY_INTEGRATION_TESTS !== '1' || !existsSync(launch().launch.command)
}
