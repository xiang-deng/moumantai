/**
 * Taps on a real Loader-booted host: the real binding, agent, tool and command
 * registries, and the scripted LLM.
 *
 * The app is a `fakeActiveApp` pinned into the activator, which is all an
 * `app:<id>` scope needs to lease and compose without an installer. What these
 * cases pin needs a real agent under the tap: which device a tap's tool acts
 * for, a tool that finds it needs more only at run time, and when an
 * escalation question stops blocking re-taps.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { create } from '@bufbuild/protobuf'
import { defineFace, defineTool } from '@moumantai/app'
import { ComponentDefSchema } from '@moumantai/protocol/generated/moumantai/v1'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import {
  bootTestHost,
  waitFor,
  type BootTestHostOptions,
  type TestHost,
} from '@moumantai/test-support'
import { fakeActiveApp } from '../support/host.ts'
import { rows, say, settledTurn, stubEditWorld } from './harness.ts'

let host: TestHost | undefined
let unregister: (() => void) | undefined

afterEach(async () => {
  // A failed assertion must not leave a tap holding the host's teardown.
  releaseSlow()
  unregister?.()
  unregister = undefined
  await host?.dispose()
  host = undefined
})

const SCOPE = 'app:diet-log'

/** Every device a `count_steps` run said it acted for. */
const stepDevices: Array<string | undefined> = []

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

/** Needs a value its schema cannot know it needs until it runs. */
const weighIn = defineTool({
  name: 'weigh_in',
  description: 'Record today’s weight.',
  input: z.object({}),
  invocation: { model: true, ui: 'direct' },
  execute: async () => ({ result: null, missing: { fields: ['kg'], provided: {} } }),
})

const countSteps = defineTool({
  name: 'count_steps',
  description: 'Count today’s steps.',
  input: z.object({}),
  invocation: { model: true, ui: 'direct' },
  execute: async (ctx) => {
    stepDevices.push(ctx.originDeviceId)
    return { result: 1000 }
  },
})

/** A tap whose tool holds until the test opens {@link slowGate}. */
let slowGate: Promise<void> = Promise.resolve()
let slowStarted = false
let releaseSlow: () => void = () => {}
const slowTap = defineTool({
  name: 'slow_tap',
  description: 'Take a while.',
  input: z.object({}),
  invocation: { model: true, ui: 'direct' },
  execute: async () => {
    slowStarted = true
    await slowGate
    return { result: 'slow done' }
  },
})

/** Arm {@link slowTap}: it blocks until the returned function runs. */
function holdSlowTap(): () => void {
  let release!: () => void
  slowGate = new Promise<void>((resolve) => {
    release = resolve
  })
  slowStarted = false
  releaseSlow = release
  return release
}

function button(id: string, tool: string, askAgent?: string): ComponentDef {
  return create(ComponentDefSchema, {
    id,
    component: {
      case: 'button',
      value: {
        text: { value: { case: 'literal', value: 'Go' } },
        action: { tool, ...(askAgent ? { askAgent } : {}) },
      },
    },
  })
}

/** Boot a host with `diet-log` warm and leasable. */
async function boot(
  reply = 'How many calories was it?',
  delayMs = 0,
  patch: NonNullable<BootTestHostOptions['patch']> = [],
): Promise<TestHost> {
  const booted = await bootTestHost({
    patch: [{ id: 'mmt-test-llm', config: { provider: 'mock', reply, delayMs } }, ...patch],
  })
  const app = fakeActiveApp(booted.ctx, {
    appId: 'diet-log',
    tools: [logMeal, weighIn, countSteps, slowTap],
    faces: [
      defineFace({
        id: 'today',
        label: 'Today',
        position: 0,
        viewToolDescription: 'Show today.',
        components: [
          button('log-btn', 'log_meal', 'How many calories?'),
          button('weigh-btn', 'weigh_in'),
          button('steps-btn', 'count_steps'),
          button('slow-btn', 'slow_tap'),
        ],
        resolve: () => ({}),
      }),
    ],
  })
  unregister = booted.ctx.mmtActivator.registerPinned(app)
  return booted
}

const tap = (actionId: string, clientCommandId: string, inputs: Record<string, unknown> = {}) => ({
  deviceId: 'phone-1',
  appId: 'diet-log',
  faceId: 'today',
  actionId,
  inputs,
  clientCommandId,
})

/** The `[ui_action]` lines the model has been sent, oldest first. */
function questionsAsked(current: TestHost): string[] {
  const lines = new Set<string>()
  for (const request of current.ctx.mmtTestLlm.requests) {
    for (const message of request.messages) {
      if (message.role !== 'user') continue
      for (const block of message.content) {
        if (block.type === 'text' && block.text.startsWith('[ui_action]')) lines.add(block.text)
      }
    }
  }
  return [...lines]
}

describe('an escalation question', () => {
  it('is asked once, stays open after it is asked, and is not a row in the chat', async () => {
    host = await boot()
    const first = await host.ctx.mmtUiActions.invoke(tap('log-btn', 'ccid-1', { name: 'ramen' }))
    expect(first.status).toBe('escalated')
    expect(await settledTurn(host, 'ccid-1')).toBe('completed')

    const again = await host.ctx.mmtUiActions.invoke(tap('log-btn', 'ccid-2', { name: 'ramen' }))
    expect(again.status).toBe('escalated')
    expect(questionsAsked(host)).toHaveLength(1)
    // The user sees the question, never the line that asked it (v1).
    expect(rows(host, SCOPE)).toEqual(['assistant:How many calories was it?'])
  }, 120_000)

  it('lifts when the turn asking it fails, so the next tap can ask again', async () => {
    host = await boot()
    host.ctx.mmtTestLlm.scriptNext([
      { error: { message: 'subscription budget exhausted', code: 'INSUFFICIENT_QUOTA' } },
    ])
    await host.ctx.mmtUiActions.invoke(tap('log-btn', 'ccid-1', { name: 'ramen' }))
    expect(await settledTurn(host, 'ccid-1')).toBe('failed')

    // Nothing was asked, so nothing blocks: this tap is a new question.
    await host.ctx.mmtUiActions.invoke(tap('log-btn', 'ccid-2', { name: 'ramen' }))
    expect(await settledTurn(host, 'ccid-2')).toBe('completed')
  }, 120_000)

  it('lifts when the conversation is reset', async () => {
    host = await boot()
    await host.ctx.mmtUiActions.invoke(tap('log-btn', 'ccid-1', { name: 'ramen' }))
    await settledTurn(host, 'ccid-1')

    await host.ctx.mmtAppAgents.reset(SCOPE)
    await host.ctx.mmtUiActions.invoke(tap('log-btn', 'ccid-2', { name: 'ramen' }))
    expect(await settledTurn(host, 'ccid-2')).toBe('completed')
  }, 120_000)
})

describe('a tool that needs more only once it runs', () => {
  it('escalates with the fields it named (v1)', async () => {
    host = await boot()
    const result = await host.ctx.mmtUiActions.invoke(tap('weigh-btn', 'ccid-1'))

    expect(result).toEqual({ status: 'escalated', clientCommandId: 'ccid-1' })
    await settledTurn(host, 'ccid-1')
    expect(questionsAsked(host)).toEqual([
      '[ui_action] face=today tool=weigh_in missing=[kg:string] provided={}',
    ])
  }, 120_000)
})

describe('a tap’s device', () => {
  it('is the tapping one, even when another screen looks while the tap waits', async () => {
    host = await boot('ok', 800)
    stepDevices.length = 0
    const handle = await host.ctx.mmtAppAgents.getOrResume(SCOPE)
    const turn = say(host, SCOPE, 'hello', { deviceId: 'tablet-1' })
    await waitFor(() => handle.agent.status === 'running')

    // The tap queues behind the running turn; a watch opens the app meanwhile.
    const tapped = host.ctx.mmtUiActions.invoke(tap('steps-btn', 'ccid-1'))
    host.ctx.emit('moumantai/view/changed', { deviceId: 'watch-1', scope: SCOPE, faceId: 'today' })
    await turn

    expect(await tapped).toEqual({ status: 'ok', clientCommandId: 'ccid-1' })
    expect(stepDevices).toEqual(['phone-1'])
  }, 120_000)
})

describe('a tap holds the agent while its tool runs', () => {
  it('a chat message sent mid-tap starts its turn only once the tap is done', async () => {
    host = await boot('answered')
    const release = holdSlowTap()
    const handle = await host.ctx.mmtAppAgents.getOrResume(SCOPE)

    const tapped = host.ctx.mmtUiActions.invoke(tap('slow-btn', 'ccid-slow'))
    await waitFor(() => slowStarted)
    const turn = say(host, SCOPE, 'are you there?', { requestId: 'req-mid-tap' })

    // The message waits in the inbox: no turn, no model call, while the tool runs.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(handle.agent.status).toBe('idle')
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(0)
    expect(handle.agent.inbox.nextTurn.map((message) => message.source)).toMatchObject([
      { requestId: 'req-mid-tap' },
    ])

    release()
    expect(await tapped).toEqual({ status: 'ok', clientCommandId: 'ccid-slow' })
    await turn
    expect(await settledTurn(host, 'req-mid-tap')).toBe('completed')
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(1)
    // The tap's command is logged whole before the turn that waited on it.
    expect(rows(host, SCOPE)).toEqual([
      'system:/slow_tap {} — slow_tap ran',
      'user:are you there?',
      'assistant:answered',
    ])
  }, 120_000)

  it('a tap while a turn runs past the wait is still busy', async () => {
    host = await boot('ok', 3_000, [{ id: 'mmt-ui-actions', config: { maxWaitMs: 200 } }])
    const handle = await host.ctx.mmtAppAgents.getOrResume(SCOPE)
    const turn = say(host, SCOPE, 'think hard')
    await waitFor(() => handle.agent.status === 'running')

    expect(await host.ctx.mmtUiActions.invoke(tap('steps-btn', 'ccid-busy'))).toEqual({
      status: 'busy',
      clientCommandId: 'ccid-busy',
    })
    await turn
  }, 120_000)

  it('residency does not evict an agent mid-tap', async () => {
    host = await boot('ok', 0, [
      { id: 'mmt-app-agents', config: { maxLiveAgents: 1, agentIdleMs: 600_000 } },
    ])
    stubEditWorld(host)
    const release = holdSlowTap()
    const handle = await host.ctx.mmtAppAgents.getOrResume(SCOPE)

    const tapped = host.ctx.mmtUiActions.invoke(tap('slow-btn', 'ccid-evict'))
    await waitFor(() => slowStarted)
    // One live agent allowed, and another scope opens while the tap runs.
    await host.ctx.mmtAppAgents.getOrResume('edit:other')

    expect(host.ctx.mmtAppAgents.peek(SCOPE) === handle).toBe(true)
    release()
    expect(await tapped).toEqual({ status: 'ok', clientCommandId: 'ccid-evict' })
  }, 120_000)
})

describe('what the user is looking at', () => {
  /** The `[viewing]` notes in one model request, oldest first. */
  const viewingNotes = (current: TestHost, index: number): string[] =>
    (current.ctx.mmtTestLlm.requests[index]?.messages ?? []).flatMap((message) =>
      message.role !== 'user'
        ? []
        : message.content.flatMap((block) =>
            block.type === 'text' && block.text.startsWith('[viewing]') ? [block.text] : [],
          ),
    )
  const look = (current: TestHost, faceId: string): void => {
    current.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'home', faceId })
  }

  it('reaches the next request as ONE note, the latest, and a repeat adds none', async () => {
    host = await bootTestHost({ reply: 'ok' })
    await host.ctx.mmtAppAgents.getOrResume('home')

    // Several screens before the user says anything: only where they ended up.
    for (const faceId of ['main', 'settings', 'history', 'settings']) look(host, faceId)
    await say(host, 'home', 'what am I looking at?')
    expect(viewingNotes(host, 0)).toEqual(['[viewing] The user is looking at the "settings" face.'])

    // Still on it: the model already knows, so nothing new is queued.
    look(host, 'settings')
    await say(host, 'home', 'and now?')
    expect(viewingNotes(host, 1)).toEqual(['[viewing] The user is looking at the "settings" face.'])

    // A new screen is news again.
    look(host, 'main')
    await say(host, 'home', 'and now?')
    expect(viewingNotes(host, 2)).toEqual([
      '[viewing] The user is looking at the "settings" face.',
      '[viewing] The user is looking at the "main" face.',
    ])
  }, 120_000)
})
