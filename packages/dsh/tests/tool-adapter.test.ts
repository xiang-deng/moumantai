/**
 * T3.7 — the app-tool adapter, against the real `ToolRuntime`.
 *
 * The point of these cases is the boundary, not the plumbing: what the model
 * sees when it guesses wrong, what the author sees when it guesses right, and
 * what never crosses in either direction.
 */
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineTool } from '@moumantai/app'
import type { ToolContext } from '@moumantai/app'
import { adaptAppTool, parseAppToolArgs, registerAppTools } from '../src/tool-adapter.ts'
import { mintUiCallId, originForCallId } from '../src/tool-origin.ts'
import { hideToolsFromModel } from '../src/agent-binding/index.ts'
import type { ToolExecutedEvent } from '@moumantai/runtime'
import { fakeActiveApp, fakeToolSource, withToolHost } from './support/host.ts'

const addEntry = (
  execute: (
    ctx: ToolContext,
    args: { title: string; amount?: number },
  ) => Promise<{
    result: unknown
    error?: string
    missing?: { fields: string[]; provided: Record<string, unknown> }
  }>,
) =>
  defineTool({
    name: 'add_entry',
    description: 'Add one entry.',
    input: z.object({
      title: z.string().describe('What it was'),
      amount: z.number().optional(),
    }),
    invocation: { model: true, ui: 'direct' },
    execute,
  })

describe('app tool → DSH tool', () => {
  it('projects the author’s Zod input into the model-facing parameters', async () => {
    await withToolHost(async (host) => {
      const app = fakeActiveApp(host.ctx, { tools: [addEntry(async () => ({ result: null }))] })
      const definition = adaptAppTool(host.ctx, app, app.spec.tools[0]!, fakeToolSource())
      expect(definition.parameters).toMatchObject({
        type: 'object',
        properties: { title: { type: 'string' }, amount: { type: 'number' } },
        required: ['title'],
      })
    })
  })

  it('a validation failure is a DSH error result and never reaches the author', async () => {
    await withToolHost(async (host) => {
      const execute = vi.fn(async () => ({ result: 'never' }))
      const app = fakeActiveApp(host.ctx, { tools: [addEntry(execute)] })
      registerAppTools(host.agentCtx, host.ctx, app, fakeToolSource())

      const result = await host.run('add_entry', { amount: 'twelve' })

      expect(result.isError).toBe(true)
      expect(execute).not.toHaveBeenCalled()
      // The model is told which paths were wrong, not handed its own args back.
      expect(result.error?.message).toContain('title')
      expect(result.error?.message).toContain('amount')
      expect(result.error?.info?.code).toBe('MOUMANTAI_TOOL_ARGS')
    })
  })

  it('a success returns the author’s data, parsed', async () => {
    await withToolHost(async (host) => {
      const seen: unknown[] = []
      const app = fakeActiveApp(host.ctx, {
        tools: [
          addEntry(async (_ctx, args) => {
            seen.push(args)
            return { result: { id: 7, title: args.title } }
          }),
        ],
      })
      registerAppTools(host.agentCtx, host.ctx, app, fakeToolSource())

      const result = await host.run('add_entry', { title: 'coffee', amount: 4 })

      expect(result.isError).toBe(false)
      expect(result.value).toEqual({ id: 7, title: 'coffee' })
      expect(seen).toEqual([{ title: 'coffee', amount: 4 }])
    })
  })

  it('`{ error }` from the author is a failure, with the author’s own message', async () => {
    await withToolHost(async (host) => {
      const app = fakeActiveApp(host.ctx, {
        tools: [addEntry(async () => ({ result: null, error: 'that budget is closed' }))],
      })
      registerAppTools(host.agentCtx, host.ctx, app, fakeToolSource())

      const result = await host.run('add_entry', { title: 'coffee' })

      expect(result.isError).toBe(true)
      expect(result.error?.message).toBe('that budget is closed')
      expect(result.error?.info?.code).toBe('MOUMANTAI_TOOL_FAILED')
    })
  })

  it('`{ missing }` is never a model outcome — it fails, telling the model to ask', async () => {
    await withToolHost(async (host) => {
      const app = fakeActiveApp(host.ctx, {
        tools: [
          addEntry(async () => ({
            result: null,
            missing: { fields: ['amount'], provided: { title: 'x' } },
          })),
        ],
      })
      registerAppTools(host.agentCtx, host.ctx, app, fakeToolSource())

      const result = await host.run('add_entry', { title: 'x' })

      expect(result.isError).toBe(true)
      expect(result.error?.info?.code).toBe('MOUMANTAI_TOOL_MISSING_INPUTS')
      expect(result.error?.message).toContain('amount')
    })
  })

  it('an author returning nothing still yields a lossless-JSON value', async () => {
    await withToolHost(async (host) => {
      const app = fakeActiveApp(host.ctx, {
        tools: [addEntry(async () => ({ result: undefined }))],
      })
      registerAppTools(host.agentCtx, host.ctx, app, fakeToolSource())

      const result = await host.run('add_entry', { title: 'x' })

      expect(result.isError).toBe(false)
      expect(result.value).toBeNull()
    })
  })

  it('the tool context carries the app’s data and the device the agent answers for', async () => {
    await withToolHost(async (host) => {
      let seen: ToolContext | undefined
      const app = fakeActiveApp(host.ctx, {
        context: { unit: 'metric' },
        settings: { currency: 'EUR' },
        tools: [
          addEntry(async (ctx) => {
            seen = ctx
            return { result: null }
          }),
        ],
      })
      registerAppTools(
        host.agentCtx,
        host.ctx,
        app,
        fakeToolSource({ scope: 'app:test-app', deviceId: () => 'pwa-1' }),
      )

      await host.run('add_entry', { title: 'x' })

      expect(seen?.context).toEqual({ unit: 'metric' })
      expect(seen?.settings).toEqual({ currency: 'EUR' })
      expect(seen?.scope).toBe('app:test-app')
      expect(seen?.originDeviceId).toBe('pwa-1')
      expect(seen?.signal).toBeInstanceOf(AbortSignal)
    })
  })
})

describe('moumantai/tool/executed', () => {
  it('announces every settled run, with the origin read off the call id', async () => {
    await withToolHost(async (host) => {
      const seen: ToolExecutedEvent[] = []
      host.ctx.on('moumantai/tool/executed', (payload) => void seen.push(payload))
      const app = fakeActiveApp(host.ctx, {
        appId: 'spend-tracker',
        tools: [
          addEntry(async (_ctx, args) =>
            args.title === 'boom' ? { result: null, error: 'no' } : { result: 'ok' },
          ),
        ],
      })
      registerAppTools(host.agentCtx, host.ctx, app, fakeToolSource({ deviceId: () => 'pwa-1' }))

      await host.run('add_entry', { title: 'fine' }, 'toolu_01model')
      await host.run('add_entry', { title: 'boom' }, mintUiCallId())

      expect(seen).toEqual([
        {
          appId: 'spend-tracker',
          toolName: 'add_entry',
          origin: 'agent',
          deviceId: 'pwa-1',
          isError: false,
        },
        {
          appId: 'spend-tracker',
          toolName: 'add_entry',
          origin: 'ui',
          deviceId: 'pwa-1',
          isError: true,
        },
      ])
    })
  })

  it('classifies a call id that names no Moumantai surface as the model’s', () => {
    expect(originForCallId('toolu_01abc')).toBe('agent')
    expect(originForCallId(mintUiCallId())).toBe('ui')
    // A delegated turn's calls are the app model's own.
    expect(originForCallId('mmt-delegate-1')).toBe('agent')
  })
})

describe('invocation.model: false', () => {
  it('keeps the tool dispatchable from a tap but withholds it from the model', async () => {
    await withToolHost(async (host) => {
      const app = fakeActiveApp(host.ctx, {
        tools: [
          defineTool({
            name: 'confirm_delete',
            description: 'Only ever a tap.',
            input: z.object({}),
            invocation: { model: false, ui: 'direct' },
            execute: async () => ({ result: 'deleted' }),
          }),
          addEntry(async () => ({ result: 'ok' })),
        ],
      })
      registerAppTools(host.agentCtx, host.ctx, app, fakeToolSource())
      hideToolsFromModel(host.agentCtx, new Set(['confirm_delete']))

      // Registered, so a tap still reaches it…
      expect(await host.run('confirm_delete', {}, mintUiCallId())).toMatchObject({
        isError: false,
        value: 'deleted',
      })
      // …a call the model makes by name is refused, while its other tools run…
      expect(await host.run('confirm_delete', {}, 'toolu_01abc')).toMatchObject({ isError: true })
      expect(await host.run('add_entry', { title: 'x' }, 'toolu_01abd')).toMatchObject({
        isError: false,
      })

      // …and the assembled request does not offer it.
      const toolSet = await host.ctx.tools.resolve({
        agent: host.agent,
        modelSelection: { provider: '', model: '' },
        signal: new AbortController().signal,
      })
      try {
        const assembly = await host.ctx.systemPrompt.assemble({ scope: host.agent, toolSet })
        const offered = assembly.tools.map((tool) => tool.name).sort()
        expect(offered).toEqual(['add_entry'])
      } finally {
        toolSet.dispose()
      }
    })
  })

  it('withholds it from this agent only', async () => {
    await withToolHost(async (host) => {
      host.ctx.tools.register({
        name: 'shared_tool',
        description: 'A global.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: { description: 'ok' }, render: () => [{ type: 'text', text: 'ok' }] },
        execute: async () => ({ ok: true }),
      })
      hideToolsFromModel(host.agentCtx, new Set(['shared_tool']))

      const toolSet = await host.ctx.tools.resolve({
        agent: host.agent,
        modelSelection: { provider: '', model: '' },
        signal: new AbortController().signal,
      })
      try {
        const scoped = await host.ctx.systemPrompt.assemble({ scope: host.agent, toolSet })
        expect(scoped.tools.map((tool) => tool.name)).toEqual([])
      } finally {
        toolSet.dispose()
      }

      const global = await host.ctx.systemPrompt.assemble()
      expect(global.tools.map((tool) => tool.name)).toEqual(['shared_tool'])
    })
  })
})

describe('parseAppToolArgs', () => {
  it('separates "you did not give me this" from "that value is wrong"', () => {
    const tool = addEntry(async () => ({ result: null }))
    const absent = parseAppToolArgs(tool, {})
    expect(absent.ok).toBe(false)
    if (absent.ok) throw new Error('unreachable')
    expect(absent.missingRequired).toEqual(['title'])

    const wrong = parseAppToolArgs(tool, { title: 'x', amount: 'lots' })
    expect(wrong.ok).toBe(false)
    if (wrong.ok) throw new Error('unreachable')
    // `amount` was supplied, just not as a number — a modal cannot fix that by
    // asking again for the same field, so it is not "missing".
    expect(wrong.missingRequired).toEqual([])
    expect(wrong.violations).toEqual([expect.stringContaining('amount')])
  })

  it('an empty string is a value to Zod, so `.min(1)` is what makes a field required', () => {
    const tool = addEntry(async () => ({ result: null }))
    const blank = parseAppToolArgs(tool, { title: '' })
    // Zod accepts an empty string for `z.string()`, so this parses — the modal
    // path relies on the tool declaring `.min(1)` when blank is not a value.
    expect(blank.ok).toBe(true)
  })
})
