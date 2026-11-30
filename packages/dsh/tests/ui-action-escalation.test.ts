/**
 * T3.6 — a tap that becomes a question. Rewritten from v1's
 * `ui-action-escalation` integration test.
 *
 * v1's templated branch (`Action.escalation_prompt`, an author string posted
 * verbatim with no model turn) is gone: the wire field stays for old clients,
 * but the two endings a tap can now have are the **modal** — free, answered on
 * the device — and the **agent**, which is a real turn on the app's own session.
 * These cases pin which one you get, that the question is asked once, and that
 * the block always lifts.
 */
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineFace, defineTool } from '@moumantai/app'
import { create } from '@bufbuild/protobuf'
import { ComponentDefSchema } from '@moumantai/protocol/generated/moumantai/v1'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import {
  formatUiActionPrompt,
  PendingEscalations,
  UI_ACTION_PROMPT_SECTION,
} from '../src/ui-actions/escalation.ts'
import { fakeActiveApp, withToolHost } from './support/host.ts'
import { withUiHost } from './support/ui-host.ts'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const logMeal = defineTool({
  name: 'log_meal',
  description: 'Log a meal.',
  input: z.object({
    name: z.string().min(1).describe('What you ate'),
    calories: z.number().describe('Roughly how many calories'),
  }),
  invocation: { model: true, ui: 'direct' },
  execute: async (_ctx, args) => ({ result: { logged: args.name } }),
})

function button(id: string, askAgent?: string): ComponentDef {
  return create(ComponentDefSchema, {
    id,
    component: {
      case: 'button',
      value: {
        text: { value: { case: 'literal', value: 'Log' } },
        action: { tool: 'log_meal', ...(askAgent ? { askAgent } : {}) },
      },
    },
  })
}

const faceWith = (components: ComponentDef[]) =>
  defineFace({
    id: 'today',
    label: 'Today',
    position: 0,
    viewToolDescription: 'Change the day shown.',
    components,
    resolve: () => ({}),
    params: { day: { type: 'string' } },
  })

const appWith = (components: ComponentDef[]) => (ctx: Parameters<typeof fakeActiveApp>[0]) =>
  fakeActiveApp(ctx, { appId: 'diet-log', tools: [logMeal], faces: [faceWith(components)] })

const tap = (overrides: Record<string, unknown> = {}) => ({
  deviceId: 'pwa-1',
  appId: 'diet-log',
  faceId: 'today',
  actionId: 'log-btn',
  inputs: { name: 'ramen' },
  clientCommandId: 'ccid-1',
  ...overrides,
})

/** The text of a posted follow-up. */
function textOf(message: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
}

describe('the [ui_action] line', () => {
  it('is v1’s format, which is also what the prompt section teaches', () => {
    expect(
      formatUiActionPrompt({
        faceId: 'today',
        toolName: 'log_meal',
        missing: [{ name: 'calories', type: 'number', description: 'Roughly how many calories' }],
        provided: { name: 'ramen' },
      }),
    ).toBe(
      '[ui_action] face=today tool=log_meal missing=[calories:number "Roughly how many calories"] provided={"name":"ramen"}',
    )
    expect(UI_ACTION_PROMPT_SECTION).toContain('[ui_action]')
    expect(UI_ACTION_PROMPT_SECTION).toContain('Ask ONE short')
  })

  it('survives a payload that will not serialize', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(
      formatUiActionPrompt({ faceId: 'f', toolName: 't', missing: [], provided: cyclic }),
    ).toContain('provided={}')
  })
})

describe('a component that says to ask the agent', () => {
  it('posts one turn carrying the [ui_action] context, and reports escalated', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('log-btn', 'How many calories?')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap())
          await tick()

          expect(result).toEqual({ status: 'escalated', clientCommandId: 'ccid-1' })
          expect(host.agent.followups).toHaveLength(1)
          const message = host.agent.followups[0]!
          expect(textOf(message)).toBe(
            '[ui_action] face=today tool=log_meal missing=[calories:number "Roughly how many calories"] provided={"name":"ramen"}',
          )
          expect(message.source).toMatchObject({
            kind: 'moumantai',
            channel: 'ui-action',
            requestId: 'ccid-1',
            deviceId: 'pwa-1',
            uiAction: {
              appId: 'diet-log',
              faceId: 'today',
              actionId: 'log-btn',
              clientCommandId: 'ccid-1',
            },
          })
          // The tool did NOT run, and nothing was logged as a command.
          expect(host.agent.commandEvents()).toEqual([])
        },
      )
    })
  })

  it('blocks re-taps while the question is unanswered — one question, not three', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('log-btn', 'How many calories?')])(tools.ctx) },
        async (host) => {
          const first = await host.uiActions.invoke(tap())
          await tick()
          const sameId = await host.uiActions.invoke(tap())
          const otherId = await host.uiActions.invoke(tap({ clientCommandId: 'ccid-2' }))

          // Every one of them still says `escalated`, so the client refocuses chat.
          expect([first.status, sameId.status, otherId.status]).toEqual([
            'escalated',
            'escalated',
            'escalated',
          ])
          expect(host.agent.followups).toHaveLength(1)
        },
      )
    })
  })

  it('the user answering lifts the block', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('log-btn', 'How many calories?')])(tools.ctx) },
        async (host) => {
          await host.uiActions.invoke(tap())
          await tick()
          host.uiActions.clearEscalation('app:diet-log')

          await host.uiActions.invoke(tap({ clientCommandId: 'ccid-2' }))
          await tick()
          expect(host.agent.followups).toHaveLength(2)
        },
      )
    })
  })

  it('an unanswered question expires, so the app is never wedged', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        {
          app: appWith([button('log-btn', 'How many calories?')])(tools.ctx),
          config: { pendingEscalationMs: 10 },
        },
        async (host) => {
          // The TTL is armed through `ctx.timeout`, which calls the global
          // `setTimeout` — so faking the clock drives the real expiry instead of
          // sleeping past it, and the boundary itself becomes observable:
          // blocked at 9ms, free at 10ms. Fake timers cover only the body; the
          // host boots and unwinds on the real clock.
          vi.useFakeTimers()
          try {
            await host.uiActions.invoke(tap())
            await vi.advanceTimersByTimeAsync(0)
            expect(host.agent.followups).toHaveLength(1)

            // One tick short of the TTL the question still blocks the re-tap.
            await vi.advanceTimersByTimeAsync(9)
            const early = await host.uiActions.invoke(tap({ clientCommandId: 'ccid-2' }))
            await vi.advanceTimersByTimeAsync(0)
            expect(early.status).toBe('escalated')
            expect(host.agent.followups).toHaveLength(1)

            // The tick that fires the TTL lifts it, and the next tap asks again.
            await vi.advanceTimersByTimeAsync(1)
            await host.uiActions.invoke(tap({ clientCommandId: 'ccid-3' }))
            await vi.advanceTimersByTimeAsync(0)
            expect(host.agent.followups).toHaveLength(2)
          } finally {
            vi.useRealTimers()
          }
        },
      )
    })
  })

  it('an escalation turn that outlives escalationTimeoutMs lifts the block', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        {
          app: appWith([button('log-btn', 'How many calories?')])(tools.ctx),
          config: { escalationTimeoutMs: 10 },
        },
        async (host) => {
          vi.useFakeTimers()
          try {
            // A wedged model: the question's turn never reaches idle.
            host.agent.goRunning()
            await host.uiActions.invoke(tap())
            await vi.advanceTimersByTimeAsync(0)
            expect(host.agent.followups).toHaveLength(1)

            await vi.advanceTimersByTimeAsync(9)
            const early = await host.uiActions.invoke(tap({ clientCommandId: 'ccid-2' }))
            await vi.advanceTimersByTimeAsync(0)
            expect(early.status).toBe('escalated')
            expect(host.agent.followups).toHaveLength(1)

            // The turn timer fires: the block lifts even though the turn is
            // still running, and the next tap asks again.
            await vi.advanceTimersByTimeAsync(1)
            await host.uiActions.invoke(tap({ clientCommandId: 'ccid-3' }))
            await vi.advanceTimersByTimeAsync(0)
            expect(host.agent.followups).toHaveLength(2)
          } finally {
            host.agent.goIdle()
            vi.useRealTimers()
          }
        },
      )
    })
  })

  it('two taps racing to ask ask once', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('log-btn', 'How many calories?')])(tools.ctx) },
        async (host) => {
          // Both pass the block check before either has asked.
          const results = await Promise.all([
            host.uiActions.invoke(tap()),
            host.uiActions.invoke(tap({ clientCommandId: 'ccid-2' })),
          ])
          await tick()
          expect(results.map((r) => r.status)).toEqual(['escalated', 'escalated'])
          expect(host.agent.followups).toHaveLength(1)
        },
      )
    })
  })

  it('a question from a conversation the scope has left does not block', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('log-btn', 'How many calories?')])(tools.ctx) },
        async (host) => {
          await host.uiActions.invoke(tap())
          await tick()
          // A reset (or an uninstall) moves the scope to another conversation.
          host.appAgents.conversation = 'conv-2'

          await host.uiActions.invoke(tap({ clientCommandId: 'ccid-2' }))
          await tick()
          expect(host.agent.followups).toHaveLength(2)
        },
      )
    })
  })

  it('a failure to open the agent clears the block instead of stranding it', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('log-btn', 'How many calories?')])(tools.ctx) },
        async (host) => {
          host.appAgents.failure = new Error('no model configured')
          const escalated = await host.uiActions.invoke(tap())
          await tick()
          expect(escalated).toMatchObject({ status: 'escalated' })
          expect(host.agent.followups).toEqual([])

          // The next tap is not blocked by a question that was never asked.
          host.appAgents.failure = undefined
          await host.uiActions.invoke(tap({ clientCommandId: 'ccid-2' }))
          await tick()
          expect(host.agent.followups).toHaveLength(1)
        },
      )
    })
  })
})

describe('the user choosing to ask', () => {
  it('escalates a component that carries no ask_agent text', async () => {
    await withToolHost(async (tools) => {
      await withUiHost({ app: appWith([button('log-btn')])(tools.ctx) }, async (host) => {
        // Without `askAgent`, the same tap is the free modal.
        const modal = await host.uiActions.invoke(tap())
        expect(modal.status).toBe('missing_inputs')

        const asked = await host.uiActions.invoke(
          tap({ clientCommandId: 'ccid-2', askAgent: true }),
        )
        await tick()
        expect(asked.status).toBe('escalated')
        expect(host.agent.followups).toHaveLength(1)
      })
    })
  })

  it('a complete tap runs the tool even when the component says ask', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('log-btn', 'How many calories?')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(
            tap({ inputs: { name: 'ramen', calories: 600 } }),
          )

          // Escalation is for values that are missing, not a mode the component
          // switches on: there is nothing to ask about here.
          expect(result).toEqual({ status: 'ok', clientCommandId: 'ccid-1' })
          expect(host.agent.followups).toEqual([])
        },
      )
    })
  })
})

describe('an app update while a question is open', () => {
  it('drops the question — the artifact that raised it is gone', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('log-btn', 'How many calories?')])(tools.ctx) },
        async (host) => {
          await host.uiActions.invoke(tap())
          await tick()
          await host.ctx.parallel('moumantai/app/updating', { appId: 'diet-log', generation: 1 })

          await host.uiActions.invoke(tap({ clientCommandId: 'ccid-2' }))
          await tick()
          expect(host.agent.followups).toHaveLength(2)
        },
      )
    })
  })
})

describe('PendingEscalations', () => {
  it('replaces a scope’s question rather than stacking two', () => {
    const pending = new PendingEscalations()
    const disarmed: string[] = []
    let armed = 0
    const setTimer = () => {
      const id = `timer-${String((armed += 1))}`
      return () => void disarmed.push(id)
    }
    pending.start('app:x', 'c1', 1000, setTimer)
    const second = pending.start('app:x', 'c2', 1000, setTimer)
    // The first question's expiry is disarmed, not left to fire on the second.
    expect(disarmed).toEqual(['timer-1'])
    expect(pending.get('app:x')).toBe(second)

    pending.clearAll()
    expect(pending.get('app:x')).toBeUndefined()
    expect(disarmed).toEqual(['timer-1', 'timer-2'])
  })
})
