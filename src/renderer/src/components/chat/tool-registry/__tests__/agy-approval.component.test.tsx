import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { bootTestApp, type TestApp } from '@test/helpers/boot-test-app'
import { makePendingApproval, makeSessionStatus } from '@test/factories/messages'
import { mirrorStoreIntoReplica, seed } from '@test/helpers/replica-seed'
import { useSessionStore } from '@renderer/stores/session-store'
import { MessageBubble } from '../../MessageBubble'
import { FloatingApproval } from '../../FloatingApproval'

const route = 'agy-approval'
describe('Antigravity hosted spelling on an approval', () => {
  let app: TestApp
  beforeEach(async () => {
    app = await bootTestApp()
    useSessionStore.getState().createNewSession(route, '/repo')
    useSessionStore.setState({ activeSessionId: route })
    seed.status(route, makeSessionStatus({ engineId: 'antigravity' }))
  })
  afterEach(() => {
    app.teardown()
    useSessionStore.setState({ activeSessionId: null, sessions: {} })
    mirrorStoreIntoReplica()
  })
  it.each([false, undefined])(
    'does not label or lift a shadowed dispatch_agent as an X-Agent (ours=%s)',
    (ours) => {
      const toolName = 'mcp_claudeui_dispatch_agent'
      const approval = makePendingApproval({
        toolName,
        toolUseId: 'call_1',
        ours,
        input: { engine: 'pi', prompt: 'go' }
      })
      seed.approvalRequest(route, approval)
      render(
        <>
          <MessageBubble
            pendingApprovals={[approval]}
            message={{
              id: 'm1',
              role: 'assistant',
              timestamp: 1,
              content: [
                { type: 'tool_use', toolUseId: 'call_1', toolName, toolInput: approval.input }
              ]
            }}
          />
          <FloatingApproval />
        </>
      )
      expect(screen.queryByTestId('TaskCard')).not.toBeInTheDocument()
      for (const id of ['ToolCard', 'ApprovalCardView']) {
        expect(
          within(screen.getByTestId(id)).getByText('MCP · claudeui_dispatch_agent')
        ).toBeInTheDocument()
      }
    }
  )
})
