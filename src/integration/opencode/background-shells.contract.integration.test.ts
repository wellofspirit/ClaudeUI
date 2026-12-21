/**
 * opencode 2.x contract: a background shell is a roster task (ADR-073 §7). A `shell` call that
 * runs in the background, from the start (`background: true`) or moved there at its timeout,
 * settles with `metadata.status: 'running'`; its end, whoever caused it, is the session-less
 * `shell.exited`. The production mapper turns the pair into `task-started` / `task-notification`;
 * the production client's `cancelJob` (the job id is the shell id) is the per-shell Stop.
 *
 *   OPENCODE_V2_INTEGRATION=1 bun run test:integration src/integration/opencode/background-shells
 */
import { expect, it } from 'vitest'
import type { TaskNotification, TaskStartedData } from '../../shared/types'
import { OpencodeClient } from '../../core/opencode/OpencodeClient'
import { OpencodeEventMapper, type OpencodeMapperOutput } from '../../core/opencode/event-mapper'
import { basic } from './harness/client-feed'
import { SHELL_BG_LONG_COMMAND, SHELL_TIMEOUT_COMMAND } from './harness/fixture-provider'
import { describeV2, nonce, useRig } from './harness/host'

const ALLOW_ALL = [{ action: '*', resource: '*', effect: 'allow' as const }]

describeV2('opencode 2.x contract: background shells', () => {
  const rig = useRig('background-shells')

  /** Feeds the rig's curated events from `from` to a fresh mapper until `done` holds. */
  async function mapUntil(
    sessionID: string,
    from: number,
    done: (outputs: OpencodeMapperOutput[]) => boolean,
    timeoutMs = 20_000
  ): Promise<{ mapper: OpencodeEventMapper; outputs: OpencodeMapperOutput[] }> {
    const mapper = new OpencodeEventMapper({ sessionID })
    const outputs: OpencodeMapperOutput[] = []
    let next = from
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const events = rig().feed.events
      for (; next < events.length; next++) outputs.push(...mapper.map(events[next]))
      if (done(outputs)) return { mapper, outputs }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`timed out; outputs: ${outputs.map((o) => o.kind).join(', ')}`)
  }
  const tasks = (
    outputs: OpencodeMapperOutput[]
  ): { started?: TaskStartedData; ended?: TaskNotification }[] =>
    outputs.flatMap((o): { started?: TaskStartedData; ended?: TaskNotification }[] =>
      o.kind === 'task-started'
        ? [{ started: o.data }]
        : o.kind === 'task-notification'
          ? [{ ended: o.notification }]
          : []
    )

  it.each([
    ['background: true', '[shellbg]', 'sleep 3; echo contract-bg-done'],
    ['moved at its timeout', '[shelltimeout]', SHELL_TIMEOUT_COMMAND]
  ])('%s: started at the settle, completed at shell.exited', async (_label, marker, command) => {
    const sessionID = await rig().createSession({ permissions: ALLOW_ALL })
    const from = rig().feed.mark()
    await rig().api.ok('session.prompt', {
      params: { sessionID },
      body: { text: `${marker} ${nonce('bg')}` }
    })
    const { mapper, outputs } = await mapUntil(sessionID, from, (out) =>
      out.some((o) => o.kind === 'task-notification')
    )
    const [started, ended] = tasks(outputs)
    expect(started?.started).toMatchObject({
      taskType: 'local_bash',
      isBackgrounded: true,
      taskId: expect.stringMatching(/^sh_/),
      description: command
    })
    expect(ended?.ended).toMatchObject({
      taskId: started?.started?.taskId,
      toolUseId: started?.started?.toolUseId,
      status: 'completed',
      isBackgrounded: true
    })
    // The settle named the location the shell runs in.
    expect(mapper.backgroundShell(started!.started!.toolUseId)?.directory).toBe(rig().cwd)
  })

  it('Stop: the job cancel ends the task as stopped', async () => {
    const sessionID = await rig().createSession({ permissions: ALLOW_ALL })
    const from = rig().feed.mark()
    await rig().api.ok('session.prompt', {
      params: { sessionID },
      body: { text: `[shellbglong] ${nonce('stop')}` }
    })
    const { mapper } = await mapUntil(sessionID, from, (out) =>
      out.some((o) => o.kind === 'task-started')
    )
    const [shell] = mapper.liveShells()
    expect(shell.command).toBe(SHELL_BG_LONG_COMMAND)
    const client = new OpencodeClient({
      baseUrl: rig().server.url,
      authHeader: basic(rig().server.password),
      directory: rig().cwd
    })
    expect((await client.getShell(shell.shellID)).status).toBe('running')
    await client.cancelJob(shell.shellID)
    const { outputs } = await mapUntil(sessionID, from, (out) =>
      out.some((o) => o.kind === 'task-notification')
    )
    expect(tasks(outputs).at(-1)?.ended).toMatchObject({
      taskId: shell.shellID,
      toolUseId: shell.toolUseId,
      status: 'stopped'
    })
  })
})
