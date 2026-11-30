/**
 * T3.5 — a tap, end to end, against the real tool and command registries.
 *
 * The three outcomes `commands.execute` can produce (P12) are all reachable
 * here, and each maps to exactly one `UiActionResult` variant with no second
 * failure event written on top of the one DSH already logged.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineFace, defineTool } from '@moumantai/app'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import {
  ComponentDefSchema,
  UiActionResultSchema,
  UiActionStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import { resolveTapAction } from '../src/ui-actions/index.ts'
import { toWireUiActionResult } from '../src/ui-actions/types.ts'
import { synthesizeViewTool, viewToolNameFor } from '../src/synthesize/index.ts'
import { fakeActiveApp, withToolHost } from './support/host.ts'
import { withUiHost } from './support/ui-host.ts'

const addEntry = defineTool({
  name: 'addEntry',
  description: 'Add one entry.',
  input: z.object({
    title: z.string().min(1).describe('What it was'),
    amount: z.number().optional(),
  }),
  invocation: { model: true, ui: 'direct' },
  execute: async (_ctx, args) =>
    args.title === 'boom'
      ? { result: null, error: 'the ledger is closed' }
      : { result: { title: args.title } },
})

const agentOnly = defineTool({
  name: 'summarize',
  description: 'Summarize the month.',
  input: z.object({}),
  invocation: { model: true, ui: 'forbidden' },
  execute: async () => ({ result: 'ok' }),
})

/** One button component wired to a tool. */
function button(id: string, tool: string, askAgent?: string): ComponentDef {
  return create(ComponentDefSchema, {
    id,
    component: {
      case: 'button',
      value: {
        text: { value: { case: 'literal', value: 'Add' } },
        action: { tool, ...(askAgent ? { askAgent } : {}) },
      },
    },
  })
}

const todayFace = (components: ComponentDef[]) =>
  defineFace({
    id: 'today',
    label: 'Today',
    position: 0,
    viewToolDescription: 'Change the day shown.',
    components,
    resolve: () => ({}),
    params: { day: { type: 'string' } },
  })

function appWith(components: ComponentDef[]) {
  return (ctx: Parameters<typeof fakeActiveApp>[0]) =>
    fakeActiveApp(ctx, {
      appId: 'spend-tracker',
      tools: [addEntry, agentOnly],
      faces: [todayFace(components)],
    })
}

/** The text of an injected or posted message. */
function textOf(message: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
}

const tap = (overrides: Record<string, unknown> = {}) => ({
  deviceId: 'pwa-1',
  appId: 'spend-tracker',
  faceId: 'today',
  actionId: 'add-btn',
  inputs: { title: 'coffee' },
  clientCommandId: 'ccid-1',
  ...overrides,
})

describe('component id → action', () => {
  it('resolves a tapped component id through the face registry’s own index', async () => {
    await withToolHost(async (tools) => {
      const app = appWith([button('add-btn', 'addEntry')])(tools.ctx)
      expect(app.faceRegistry.actionFor('today', 'add-btn')?.tool).toBe('addEntry')
      expect(app.faceRegistry.actionFor('today', 'ghost-btn')).toBeUndefined()
    })
  })

  it('refuses a tap that names a TOOL instead of a component', async () => {
    // The transitional fallback is gone (T7.2-T7.4 landed component ids on the
    // last three clients). It could not tell two controls wired to one tool
    // apart, and while it stood, a face registry that failed to index a
    // component looked like a working tap — which is how TopBar's
    // `navigation_action` stayed broken.
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap({ actionId: 'addEntry' }))

          expect(result.status).toBe('error')
          expect(host.agent.commandEvents()).toEqual([])
        },
      )
    })
  })
})

describe('resolveTapAction', () => {
  /** The spend-tracker fixture with `components` on its `today` face. */
  const resolveOn = async (
    components: ComponentDef[],
    faceId: string,
    actionId: string,
  ): Promise<ReturnType<typeof resolveTapAction>> => {
    let resolved: ReturnType<typeof resolveTapAction>
    await withToolHost(async (tools) => {
      resolved = resolveTapAction(appWith(components)(tools.ctx), faceId, actionId)
    })
    return resolved
  }

  it('resolves a component to its app tool', async () => {
    const resolved = await resolveOn([button('add-btn', 'addEntry')], 'today', 'add-btn')
    expect(resolved).toEqual({ toolName: 'addEntry', tool: addEntry })
  })

  it('carries the component’s ask_agent text', async () => {
    const resolved = await resolveOn(
      [button('add-btn', 'addEntry', 'What did you buy?')],
      'today',
      'add-btn',
    )
    expect(resolved).toEqual({
      toolName: 'addEntry',
      tool: addEntry,
      askAgentText: 'What did you buy?',
    })
  })

  it('resolves a view_ action to the synthesized tool, which has no app tool', async () => {
    const resolved = await resolveOn(
      [button('tab', viewToolNameFor('today'), 'Which day?')],
      'today',
      'tab',
    )
    expect(resolved).toEqual({
      toolName: viewToolNameFor('today'),
      tool: undefined,
      askAgentText: 'Which day?',
    })
  })

  it('resolves nothing for an unknown face, an unknown component, or a tool name', async () => {
    const components = [button('add-btn', 'addEntry')]
    expect(await resolveOn(components, 'ghost', 'add-btn')).toBeUndefined()
    expect(await resolveOn(components, 'today', 'ghost-btn')).toBeUndefined()
    expect(await resolveOn(components, 'today', 'addEntry')).toBeUndefined()
  })

  it('resolves nothing for a tool that is not tappable, or not there', async () => {
    expect(await resolveOn([button('b', 'summarize')], 'today', 'b')).toBeUndefined()
    expect(await resolveOn([button('b', 'vanished')], 'today', 'b')).toBeUndefined()
    expect(await resolveOn([button('b', viewToolNameFor('ghost'))], 'today', 'b')).toBeUndefined()
  })
})

describe('a tap that runs', () => {
  it('runs the tool, logs the pair, and reports ok', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap())

          expect(result).toEqual({ status: 'ok', clientCommandId: 'ccid-1' })
          expect(host.agent.commandEvents().map(([type]) => type)).toEqual([
            'command/run',
            'command/done',
          ])
          const [, run] = host.agent.commandEvents()[0]!
          // `recordInput: true` — the tap payload IS the audit record (plan §1.3).
          expect(run.name).toBe('add-entry')
          expect(run.args).toBe(' {"title":"coffee"}')
          expect(host.agent.commandEvents()[1]![1].kind).toBe('success')
        },
      )
    })
  })

  it('remembers which device the agent is answering for', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          await host.uiActions.invoke(tap({ deviceId: 'watch-2' }))
          expect(host.binding.deviceFocus('app:spend-tracker')).toBe('watch-2')
        },
      )
    })
  })

  it('releases the lease it took, on every path', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          await host.uiActions.invoke(tap())
          await host.uiActions.invoke(tap({ actionId: 'nope', clientCommandId: 'ccid-2' }))
          expect(host.activator.leases).toBe(2)
          expect(host.activator.released).toBe(2)
        },
      )
    })
  })
})

describe('a tap that cannot run', () => {
  it('a tool failure is an error carrying the author’s message, logged once', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap({ inputs: { title: 'boom' } }))

          expect(result).toEqual({
            status: 'error',
            clientCommandId: 'ccid-1',
            message: 'the ledger is closed',
          })
          // DSH already wrote `command/done { kind: 'error' }`; nothing writes a second.
          const done = host.agent.commandEvents().filter(([type]) => type === 'command/done')
          expect(done).toHaveLength(1)
          expect(done[0]![1].kind).toBe('error')
        },
      )
    })
  })

  it('missing required inputs are a modal, with no session entry and no token spent', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap({ inputs: {} }))

          expect(result.status).toBe('missing_inputs')
          if (result.status !== 'missing_inputs') throw new Error('unreachable')
          expect(result.fields).toEqual(['title'])
          expect(JSON.parse(result.jsonSchema)).toMatchObject({
            type: 'object',
            properties: { title: { type: 'string' } },
            required: ['title'],
          })
          expect(host.agent.commandEvents()).toEqual([])
          expect(host.agent.followups).toEqual([])
        },
      )
    })
  })

  it('an unknown component id is an error, not a guess', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap({ actionId: 'ghost-btn' }))
          expect(result).toMatchObject({ status: 'error' })
          expect(host.agent.commandEvents()).toEqual([])
        },
      )
    })
  })

  it('a tool the author marked not-tappable stays not-tappable', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('sum-btn', 'summarize')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap({ actionId: 'sum-btn' }))
          expect(result).toMatchObject({ status: 'error' })
        },
      )
    })
  })

  it('a tap against a superseded build is refused before anything runs', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap({ appBuild: 99 }))
          expect(result).toMatchObject({ status: 'error' })
          expect(String((result as { message: string }).message)).toContain('stale')
          expect(host.agent.commandEvents()).toEqual([])
        },
      )
    })
  })

  it('a tap that states no build is not checked against one', async () => {
    // The old field was `0 = don't care`, so a client that never set it was
    // indistinguishable from one opting out and the guard silently lapsed for
    // three of the four clients. Absent is now its own answer.
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          const result = await host.uiActions.invoke(tap())
          expect(result).not.toMatchObject({ status: 'error' })
        },
      )
    })
  })

  it('a tap that states the CURRENT build runs', async () => {
    await withToolHost(async (tools) => {
      const app = appWith([button('add-btn', 'addEntry')])(tools.ctx)
      await withUiHost({ app }, async (host) => {
        const result = await host.uiActions.invoke(tap({ appBuild: app.generation }))
        expect(result).not.toMatchObject({ status: 'error' })
      })
    })
  })

  it('an app that will not lease reports the reason instead of throwing', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          host.activator.failure = new Error('app "spend-tracker" is not installed')
          const result = await host.uiActions.invoke(tap())
          expect(result).toMatchObject({
            status: 'error',
            message: 'app "spend-tracker" is not installed',
          })
        },
      )
    })
  })

  it('an agent that will not open reports the reason instead of throwing', async () => {
    // Only the `lease` call above was guarded, so a rejection from deeper in —
    // `getOrResume`, once the tap reached `dispatch` — came straight back out
    // of `invoke`, which documents "never throws". The shell answers a
    // rejection with NO frame at all, so the device's tap bubble hung forever.
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          host.appAgents.failure = new Error('no model configured')
          const result = await host.uiActions.invoke(tap())
          expect(result).toMatchObject({ status: 'error', message: 'no model configured' })
        },
      )
    })
  })
})

describe('a tap on a synthesized view tool', () => {
  it('steers the face through the same command path an app tool takes', async () => {
    await withToolHost(async (tools) => {
      const face = todayFace([button('day-chip', viewToolNameFor('today'))])
      const app = fakeActiveApp(tools.ctx, {
        appId: 'spend-tracker',
        tools: [addEntry],
        faces: [face],
      })
      const written: unknown[] = []
      const navigated: unknown[] = []
      const viewTool = synthesizeViewTool(face, {
        deviceId: () => 'pwa-1',
        write: async (device, faceId, params) => {
          written.push({ device, faceId, params })
          return params
        },
        navigate: (device, faceId) => void navigated.push({ device, faceId }),
      })
      await withUiHost(
        {
          app,
          extras: [viewTool],
          commands: [{ toolName: viewToolNameFor('today'), description: 'Change the Today view.' }],
        },
        async (host) => {
          const result = await host.uiActions.invoke(
            tap({ actionId: 'day-chip', inputs: { day: '2026-09-06' } }),
          )

          expect(result).toEqual({ status: 'ok', clientCommandId: 'ccid-1' })
          expect(written).toEqual([
            { device: 'pwa-1', faceId: 'today', params: { day: '2026-09-06' } },
          ])
          expect(navigated).toEqual([{ device: 'pwa-1', faceId: 'today' }])
          // A view change is as durable as any other tap.
          expect(host.agent.commandEvents().map(([type]) => type)).toEqual([
            'command/run',
            'command/done',
          ])
          // `_` is a legal command character, so a snake_case tool name is unchanged.
          expect(host.names.commandFor(viewToolNameFor('today'))).toBe('view_today')
        },
      )
    })
  })

  it('navigates on a tap when the face declares no params', async () => {
    // A tab or chip that just switches face is the common shape; before Stage 6
    // the synthesizer skipped paramless faces and this tap had nothing to hit.
    await withToolHost(async (tools) => {
      const bare = defineFace({
        id: 'summary',
        label: 'Summary',
        position: 1,
        viewToolDescription: 'Show the Summary face.',
        components: [button('go', viewToolNameFor('summary'))],
        resolve: () => ({}),
      })
      const app = fakeActiveApp(tools.ctx, {
        appId: 'spend-tracker',
        tools: [addEntry],
        faces: [bare],
      })
      const written: unknown[] = []
      const navigated: unknown[] = []
      const viewTool = synthesizeViewTool(bare, {
        deviceId: () => 'pwa-1',
        write: async (device, faceId, params) => {
          written.push({ device, faceId, params })
          return params
        },
        navigate: (device, faceId) => void navigated.push({ device, faceId }),
      })
      await withUiHost(
        {
          app,
          extras: [viewTool],
          commands: [
            { toolName: viewToolNameFor('summary'), description: 'Change the Summary view.' },
          ],
        },
        async (host) => {
          const result = await host.uiActions.invoke(tap({ faceId: 'summary', actionId: 'go' }))

          expect(result).toEqual({ status: 'ok', clientCommandId: 'ccid-1' })
          expect(navigated).toEqual([{ device: 'pwa-1', faceId: 'summary' }])
          // There is no bag to write, and `mmtFaces.setParams` would refuse one.
          expect(written).toEqual([])
        },
      )
    })
  })

  it('refuses a tap naming a view tool for a face the artifact does not declare', async () => {
    await withToolHost(async (tools) => {
      const app = fakeActiveApp(tools.ctx, {
        appId: 'spend-tracker',
        tools: [addEntry],
        faces: [todayFace([button('ghost', viewToolNameFor('nowhere'))])],
      })
      await withUiHost({ app }, async (host) => {
        const result = await host.uiActions.invoke(tap({ actionId: 'ghost' }))
        expect(result).toMatchObject({ status: 'error' })
      })
    })
  })
})

describe('a device changing what it looks at (T3.15)', () => {
  it('tells the binding which screen the agent is answering for', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          host.ctx.emit('moumantai/view/changed', {
            deviceId: 'watch-2',
            scope: 'app:spend-tracker',
            faceId: 'today',
          })
          expect(host.binding.deviceFocus('app:spend-tracker')).toBe('watch-2')
        },
      )
    })
  })

  it('queues a note for the next request, without waking the driver', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          host.ctx.emit('moumantai/view/changed', {
            deviceId: 'pwa-1',
            scope: 'app:spend-tracker',
            faceId: 'today',
            params: { day: '2026-09-06' },
          })

          expect(host.agent.injected).toHaveLength(1)
          expect(textOf(host.agent.injected[0]!)).toBe(
            '[viewing] The user is looking at the "today" face {"day":"2026-09-06"}.',
          )
          // `inject` is not `followup`: no turn was started.
          expect(host.agent.followups).toEqual([])
        },
      )
    })
  })

  it('a device that mounted a scope but no face only updates the focus', async () => {
    await withToolHost(async (tools) => {
      await withUiHost(
        { app: appWith([button('add-btn', 'addEntry')])(tools.ctx) },
        async (host) => {
          host.ctx.emit('moumantai/view/changed', { deviceId: 'pwa-1', scope: 'app:spend-tracker' })
          expect(host.binding.deviceFocus('app:spend-tracker')).toBe('pwa-1')
          expect(host.agent.injected).toEqual([])
        },
      )
    })
  })
})

describe('the wire projection', () => {
  it('maps every status onto the closed UiActionStatus enum', () => {
    expect(toWireUiActionResult({ status: 'ok', clientCommandId: 'c' })).toEqual({
      clientCommandId: 'c',
      status: UiActionStatus.OK,
      fields: [],
    })
    expect(
      toWireUiActionResult({
        status: 'missing_inputs',
        clientCommandId: 'c',
        fields: ['a'],
        jsonSchema: '{}',
      }),
    ).toEqual({
      clientCommandId: 'c',
      status: UiActionStatus.MISSING_INPUTS,
      fields: ['a'],
      jsonSchema: '{}',
    })
    expect(toWireUiActionResult({ status: 'busy', clientCommandId: 'c' })).toEqual({
      clientCommandId: 'c',
      status: UiActionStatus.BUSY,
      fields: [],
    })
    expect(toWireUiActionResult({ status: 'error', clientCommandId: 'c', message: 'no' })).toEqual({
      clientCommandId: 'c',
      status: UiActionStatus.ERROR,
      fields: [],
      error: 'no',
    })
    expect(toWireUiActionResult({ status: 'escalated', clientCommandId: 'c' })).toEqual({
      clientCommandId: 'c',
      status: UiActionStatus.ESCALATED,
      fields: [],
    })
  })

  it('omits the variant-only fields rather than sending empty strings', () => {
    // The old shape sent `jsonSchema: ''` / `error: ''` on every variant, which
    // a client could not tell apart from a genuine empty value. `optional` on
    // the wire means an unset field decodes as `undefined`.
    const ok = fromBinary(
      UiActionResultSchema,
      toBinary(
        UiActionResultSchema,
        create(UiActionResultSchema, toWireUiActionResult({ status: 'ok', clientCommandId: 'c' })),
      ),
    )
    expect(ok.jsonSchema).toBeUndefined()
    expect(ok.error).toBeUndefined()
    expect(ok.status).toBe(UiActionStatus.OK)

    const missing = fromBinary(
      UiActionResultSchema,
      toBinary(
        UiActionResultSchema,
        create(
          UiActionResultSchema,
          toWireUiActionResult({
            status: 'missing_inputs',
            clientCommandId: 'c',
            fields: ['a'],
            jsonSchema: '{"x":1}',
          }),
        ),
      ),
    )
    expect(missing.fields).toEqual(['a'])
    expect(missing.jsonSchema).toBe('{"x":1}')
    expect(missing.error).toBeUndefined()
  })
})
