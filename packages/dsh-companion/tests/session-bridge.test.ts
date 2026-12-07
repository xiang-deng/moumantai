import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  createDshSessionBridge,
  DSH_SESSION_BRIDGE_SYMBOL,
  type DshSessionBridge,
} from '../src/session-bridge.ts'

describe('@moumantai/dsh-companion session-bridge', () => {
  it('stays a safe no-op when sessionController is absent and cleans up global symbol on dispose', async () => {
    const ctx = new Context()
    const bridge = createDshSessionBridge(ctx)
    const bag = globalThis as Record<PropertyKey, unknown>

    expect(bag[DSH_SESSION_BRIDGE_SYMBOL]).toBe(bridge)
    expect(bridge.available).toBe(false)
    expect(await bridge.listSessions()).toEqual([])

    await ctx.fiber.dispose()
    expect(bag[DSH_SESSION_BRIDGE_SYMBOL]).toBeUndefined()
  })

  it('lists real DSH coding sessions, parses Q&A + steps, and forwards follow-ups & cancel', async () => {
    const ctx = new Context()
    const promptSpy = vi.fn(async () => ({ accepted: true }))
    const cancelSpy = vi.fn(() => ({ accepted: true }))
    const answerSpy = vi.fn(() => true)
    const fakeAgent = { id: 'agent-1', session: { header: { id: 'sess-1' } } }

    const mockController = {
      list: vi.fn(async () => ({
        items: [
          {
            sessionId: 'sess-blank',
            updatedAt: Date.now(),
            running: false,
            blank: true,
            cwd: '/tmp/blank',
          },
          {
            sessionId: 'sess-sub',
            updatedAt: Date.now(),
            running: true,
            blank: false,
            origin: 'subagent',
            cwd: '/tmp/sub',
          },
          {
            sessionId: 'sess-1',
            updatedAt: Date.now(),
            running: false,
            blank: false,
            cwd: '/workspace/moumantai',
          },
        ],
      })),
      events: vi.fn(async () => ({
        records: [
          {
            type: 'event',
            event: {
              type: 'user/message',
              seq: 1,
              time: 1_700_000_001_000,
              data: {
                source: { kind: 'user' },
                content: [
                  { type: 'text', text: 'Refactor the session viewer into 2 clean views.' },
                ],
              },
            },
          },
          {
            type: 'event',
            event: {
              type: 'tool/call',
              seq: 2,
              time: 1_700_000_002_000,
              data: {
                callId: 'tc-1',
                name: 'edit_file',
                arguments: JSON.stringify({ file_path: 'apps/agent-deck/index.ts' }),
              },
            },
          },
          {
            type: 'event',
            event: {
              type: 'tool/result',
              seq: 3,
              time: 1_700_000_003_000,
              data: {
                message: { toolCallId: 'tc-1', isError: false },
              },
            },
          },
          {
            type: 'event',
            event: {
              type: 'assistant/message',
              seq: 4,
              time: 1_700_000_004_000,
              data: {
                message: {
                  content: [
                    {
                      type: 'text',
                      text: 'Refactored index.ts. Which storage backend should I use?',
                    },
                  ],
                },
              },
            },
          },
        ],
      })),
      projections: vi.fn(async () => ({
        values: {
          sessionTitle: 'Agent Deck 2-Face Skin',
          userQuestions: {
            active: [
              {
                callId: 'call-q1',
                state: 'continued',
                questions: [
                  {
                    id: 'storage',
                    header: 'Storage',
                    question: 'Which storage backend should I use?',
                    options: [
                      { label: 'SQLite', description: 'Zero-config local DB' },
                      { label: 'Postgres', description: 'Remote multi-node DB' },
                    ],
                  },
                ],
              },
            ],
            settled: [],
          },
        },
      })),
      resolveAgent: vi.fn(async () => ({ agent: fakeAgent })),
      prompt: promptSpy,
      cancel: cancelSpy,
    }

    ;(ctx as unknown as { provide: (k: string, v: unknown) => void }).provide(
      'sessionController',
      mockController,
    )
    ;(ctx as unknown as { provide: (k: string, v: unknown) => void }).provide('userQuestions', {
      answer: answerSpy,
    })

    try {
      const bridge: DshSessionBridge = createDshSessionBridge(ctx)
      expect(bridge.available).toBe(true)

      const sessions = await bridge.listSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0]).toMatchObject({
        session_id: 'sess-1',
        title: 'Agent Deck 2-Face Skin',
        status: 'waiting_question',
        last_tool: 'edit_file',
      })
      expect(sessions[0]!.turns).toHaveLength(2)
      expect(sessions[0]!.recent_steps).toEqual([
        { tool: 'edit_file', detail: 'agent-deck/index.ts', status: 'done' },
      ])
      expect(sessions[0]!.interactions).toHaveLength(1)
      expect(sessions[0]!.interactions[0]!.options.map((o) => o.label)).toEqual([
        'SQLite',
        'Postgres',
      ])

      const ansRes = await bridge.answerQuestion({
        interactionKey: sessions[0]!.interactions[0]!.interaction_key,
        sessionId: 'sess-1',
        answer: 'SQLite',
        callId: 'call-q1',
        questionId: 'storage',
      })
      expect(ansRes.ok).toBe(true)
      expect(answerSpy).toHaveBeenCalledWith(fakeAgent, 'call-q1', {
        answers: [{ id: 'storage', selected: ['SQLite'] }],
      })

      const followRes = await bridge.sendFollowUp({ sessionId: 'sess-1', prompt: 'Run tests next' })
      expect(followRes.ok).toBe(true)
      expect(promptSpy).toHaveBeenCalledTimes(1)

      const cancelRes = await bridge.cancelSession({ sessionId: 'sess-1' })
      expect(cancelRes.ok).toBe(true)
      expect(cancelSpy).toHaveBeenCalledWith({ sessionId: 'sess-1' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('intercepts live approval/request and user-questions/request waterfalls for remote answering', async () => {
    const ctx = new Context()
    const fakeAgent = { id: 'agent-live', session: { header: { id: 'sess-live' } } }

    ;(ctx as unknown as { provide: (k: string, v: unknown) => void }).provide('sessionController', {
      list: async () => ({
        items: [
          { sessionId: 'sess-live', updatedAt: Date.now(), running: true, cwd: '/repo/demo' },
        ],
      }),
      events: async () => ({ records: [] }),
      projections: async () => ({ values: {} }),
      resolveAgent: async () => ({ agent: fakeAgent }),
      prompt: async () => ({ accepted: true }),
      cancel: () => ({ accepted: true }),
    })
    ;(ctx as unknown as { provide: (k: string, v: unknown) => void }).provide('mmtDeviceServer', {
      connectedDevices: ['rokid-glasses-1'],
    })

    try {
      const bridge = createDshSessionBridge(ctx)

      // 1. Live approval waterfall with no Desktop browser UI (`unavailable` fallback)
      const approvalPromise = (
        ctx as unknown as {
          waterfall: (event: string, req: unknown, next: () => Promise<string>) => Promise<string>
        }
      ).waterfall(
        'approval/request',
        { agent: fakeAgent, toolName: 'bash', reason: 'Run npm test' },
        async () => 'unavailable',
      )

      const list1 = await bridge.listSessions()
      expect(list1[0]!.status).toBe('waiting_approval')
      const approvalItem = list1[0]!.interactions[0]!
      expect(approvalItem.kind).toBe('approval')

      const dec = await bridge.decideApproval({
        interactionKey: approvalItem.interaction_key,
        sessionId: 'sess-live',
        allow: true,
      })
      expect(dec.ok).toBe(true)
      expect(await approvalPromise).toBe('allowed-once')

      // 2. Live user-questions waterfall with no Desktop browser UI (`NO_PROVIDER` fallback)
      const questionPromise = (
        ctx as unknown as {
          waterfall: (event: string, req: unknown, next: () => Promise<unknown>) => Promise<unknown>
        }
      ).waterfall(
        'user-questions/request',
        {
          agent: fakeAgent,
          questions: [
            {
              id: 'q-deploy',
              header: 'Target',
              question: 'Deploy to staging or prod?',
              options: [{ label: 'Staging' }, { label: 'Prod' }],
            },
          ],
        },
        async () => {
          const err = new Error('no provider') as Error & { code: string }
          err.code = 'NO_PROVIDER'
          throw err
        },
      )

      const list2 = await bridge.listSessions()
      expect(list2[0]!.status).toBe('waiting_question')
      const questionItem = list2[0]!.interactions[0]!
      expect(questionItem.options.map((o) => o.label)).toEqual(['Staging', 'Prod'])

      const ans = await bridge.answerQuestion({
        interactionKey: questionItem.interaction_key,
        sessionId: 'sess-live',
        answer: 'Staging',
        questionId: 'q-deploy',
      })
      expect(ans.ok).toBe(true)
      expect(await questionPromise).toEqual({
        answers: [{ id: 'q-deploy', selected: ['Staging'] }],
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves fail-closed approval behavior when no Desktop UI and no remote device is active', async () => {
    const ctx = new Context()
    const fakeAgent = { id: 'agent-headless', session: { header: { id: 'sess-headless' } } }

    try {
      createDshSessionBridge(ctx)
      const outcome = await (
        ctx as unknown as {
          waterfall: (event: string, req: unknown, next: () => Promise<string>) => Promise<string>
        }
      ).waterfall(
        'approval/request',
        { agent: fakeAgent, toolName: 'bash', reason: 'rm -rf /tmp/x' },
        async () => 'unavailable',
      )
      expect(outcome).toBe('unavailable')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
