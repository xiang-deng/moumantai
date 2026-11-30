/**
 * Two adapter contracts that only show up at the edges: the deadline every app
 * tool carries, and which validation failures count as "the user has not filled
 * this in yet".
 *
 * Both were silently wrong. No tool declared a `timeoutMs`, so DSH's own
 * timeout policy — which the kernel mounts — had nothing to enforce and a
 * wedged tool held a turn open forever. And the missing-inputs classifier
 * matched `/required/i` against zod's human-readable message, a word zod never
 * uses for an enum or a union, so a tap on a required enum (`meal_type`) or a
 * union (`apps/todo`'s `due_date`) came back as an opaque validation error
 * instead of opening the modal that would have collected the value.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineTool } from '@moumantai/app'
import { DEFAULT_TOOL_TIMEOUT_MS, adaptAppTool, parseAppToolArgs } from '../src/tool-adapter.ts'
import { fakeActiveApp, fakeToolSource, withToolHost } from './support/host.ts'

const tool = (input: z.ZodType, extra: Record<string, unknown> = {}) =>
  defineTool({
    name: 'do_thing',
    description: 'Does a thing.',
    input,
    invocation: { model: true, ui: 'direct' },
    execute: async () => ({ result: null }),
    ...extra,
  })

describe('the deadline every app tool carries', () => {
  it('declares the host default so dsh-tool-call-timeout-policy has a budget', async () => {
    await withToolHost(async (host) => {
      const app = fakeActiveApp(host.ctx, { tools: [tool(z.object({}))] })
      const definition = adaptAppTool(host.ctx, app, app.spec.tools[0]!, fakeToolSource())
      expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(120_000)
      expect(definition.timeoutMs).toBe(DEFAULT_TOOL_TIMEOUT_MS)
    })
  })

  it('honours a per-tool override', async () => {
    await withToolHost(async (host) => {
      const app = fakeActiveApp(host.ctx, { tools: [tool(z.object({}), { timeoutMs: 2_500 })] })
      const definition = adaptAppTool(host.ctx, app, app.spec.tools[0]!, fakeToolSource())
      expect(definition.timeoutMs).toBe(2_500)
    })
  })

  it('is a value the registry accepts — a non-positive one is refused at register', async () => {
    await withToolHost(async (host) => {
      const app = fakeActiveApp(host.ctx, { tools: [tool(z.object({}))] })
      const definition = adaptAppTool(host.ctx, app, app.spec.tools[0]!, fakeToolSource())
      // `tools.register` validates `timeoutMs` itself; this proves the adapter's
      // value passes that gate rather than being quietly dropped.
      expect(() => host.ctx.tools.register(definition)()).not.toThrow()
      expect(() => host.ctx.tools.register({ ...definition, name: 'bad', timeoutMs: 0 })).toThrow(
        /timeoutMs/,
      )
    })
  })

  it('forwards the execution signal to the author, which is what makes it cooperative', async () => {
    await withToolHost(async (host) => {
      let seen: AbortSignal | undefined
      const watching = defineTool({
        name: 'watching',
        description: 'Records its signal.',
        input: z.object({}),
        invocation: { model: true, ui: 'direct' },
        execute: async (ctx) => {
          seen = ctx.signal
          return { result: null }
        },
      })
      const app = fakeActiveApp(host.ctx, { tools: [watching] })
      const definition = adaptAppTool(host.ctx, app, app.spec.tools[0]!, fakeToolSource())
      const off = host.ctx.tools.register(definition)
      await host.run('watching', {})
      off()
      expect(seen).toBeInstanceOf(AbortSignal)
    })
  })
})

describe('which failures mean "not filled in yet"', () => {
  const missing = (input: z.ZodType, args: Record<string, unknown>): string[] => {
    const parsed = parseAppToolArgs(tool(input), args)
    return parsed.ok ? [] : parsed.missingRequired
  }

  it('a required string', () => {
    expect(missing(z.object({ title: z.string() }), {})).toEqual(['title'])
  })

  it('a required number', () => {
    expect(missing(z.object({ amount: z.number() }), {})).toEqual(['amount'])
  })

  it('a required ENUM — zod says "Invalid option", never "required"', () => {
    expect(missing(z.object({ meal: z.enum(['breakfast', 'lunch']) }), {})).toEqual(['meal'])
  })

  it('a required UNION — the shipped reschedule_task shape', () => {
    const input = z.object({
      due: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal('')]),
    })
    expect(missing(input, {})).toEqual(['due'])
  })

  it('a required array or nested object', () => {
    expect(missing(z.object({ tags: z.array(z.string()) }), {})).toEqual(['tags'])
    expect(missing(z.object({ where: z.object({ lat: z.number() }) }), {})).toEqual(['where'])
  })

  it('an empty string against .min(1) — for a tap that IS "nothing typed yet"', () => {
    expect(missing(z.object({ title: z.string().min(1) }), { title: '' })).toEqual(['title'])
  })

  it('a value of the WRONG TYPE is not missing — the user filled it in badly', () => {
    const parsed = parseAppToolArgs(tool(z.object({ amount: z.number() })), { amount: 'twelve' })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.missingRequired).toEqual([])
    expect(parsed.violations[0]).toContain('amount')
  })

  it('an optional key is never missing', () => {
    expect(missing(z.object({ note: z.string().optional() }), {})).toEqual([])
  })

  it('a nested failure is not a top-level missing field — no modal can collect it', () => {
    const input = z.object({ where: z.object({ lat: z.number() }) })
    const parsed = parseAppToolArgs(tool(input), { where: {} })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.missingRequired).toEqual([])
  })

  it('reports every missing key, in schema order', () => {
    const input = z.object({
      title: z.string(),
      meal: z.enum(['a', 'b']),
      amount: z.number(),
    })
    expect(missing(input, {})).toEqual(['title', 'meal', 'amount'])
  })
})
