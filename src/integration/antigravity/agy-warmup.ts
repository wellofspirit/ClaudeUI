import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpClient } from '../../core/acp/AcpClient'
import { AcpConnection } from '../../core/acp/AcpConnection'
import { agySpawnEnv } from '../../core/antigravity/agy-data-dirs'
import { launch, skipLiveAgy } from './agy-live-launch'

/** Vitest globalSetup: give one agy a chance to refresh at backend startup, without a model turn. */
export default async function warmup(): Promise<void> {
  let step = 'selecting agy'
  try {
    if (skipLiveAgy()) return
    step = 'creating the temporary workspace'
    const dir = mkdtempSync(join(tmpdir(), 'agy-warmup-'))
    try {
      step = 'spawning agy'
      const connection = await AcpConnection.spawn(launch().launch, {
        args: ['acp', '--disable-telemetry', '--gemini-dir', dir],
        cwd: dir,
        detached: true,
        env: agySpawnEnv({})
      })
      try {
        const client = new AcpClient(connection)
        const opts = { timeoutMs: 60_000 }
        step = 'ACP initialize'
        await client.initialize(opts)
        step = 'ACP session/new'
        await client.newSession({ cwd: dir, mcpServers: [] }, opts)
        step = 'shutting down agy'
      } finally {
        connection.dispose()
        await connection.exited
      }
      step = 'removing the temporary workspace'
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  } catch {
    // Throwing from globalSetup would abort unrelated engines too. Report the failing operation,
    // not raw agy stderr or an auth diagnostic from the signed-in child.
    console.warn(`[agy warm-up] failed: ${step}; the agy suites may fail`)
  }
}
