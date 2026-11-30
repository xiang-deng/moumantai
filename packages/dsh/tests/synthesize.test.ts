/**
 * T3.8 — the tools the framework synthesizes.
 *
 * `view_<faceId>` and `update_context` are the only two tools an app author
 * never writes, so their schemas are the whole contract with the model: what a
 * call may say, and what a call means. These cases pin both.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineFace } from '@moumantai/app'
import type { FaceDefinition } from '@moumantai/app'
import {
  contextFields,
  isSteerable,
  isViewToolName,
  synthesizeUpdateContextTool,
  synthesizeViewTool,
  viewMergeNote,
  viewParamsSchema,
  viewToolNameFor,
  type FaceViewPort,
} from '../src/synthesize/index.ts'
import { withToolHost } from './support/host.ts'

const face = (overrides: Partial<FaceDefinition> = {}): FaceDefinition =>
  defineFace({
    id: 'today',
    label: 'Today',
    position: 0,
    viewToolDescription: 'Change which day and category the Today face shows.',
    components: [],
    resolve: () => ({}),
    params: {
      day: { type: 'string', required: true, description: 'ISO date' },
      category: { type: 'string' },
      limit: { type: 'number' },
    },
    ...overrides,
  })

const noopPort = (
  deviceId: string | undefined,
): FaceViewPort & { written: unknown[]; navigated: unknown[] } => {
  const written: unknown[] = []
  const navigated: unknown[] = []
  return {
    written,
    navigated,
    deviceId: () => deviceId,
    write: async (device, faceId, params) => {
      written.push({ device, faceId, params })
      return params
    },
    navigate: (device, faceId) => void navigated.push({ device, faceId }),
  }
}

describe('view_<faceId> schema', () => {
  it('names the face and carries the author’s params as real JSON Schema', () => {
    expect(viewToolNameFor('today')).toBe('view_today')
    expect(isViewToolName('view_today')).toBe(true)
    expect(viewParamsSchema(face())).toEqual({
      type: 'object',
      properties: {
        day: { type: 'string', description: 'ISO date' },
        category: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['day'],
      additionalProperties: false,
    })
  })

  it('merge mode drops `required` and accepts null per field — the dimension reset', () => {
    const schema = viewParamsSchema(face({ paramsMerge: 'merge' }))
    expect(schema.required).toBeUndefined()
    expect(schema.properties.category).toEqual({
      oneOf: [{ type: 'string' }, { type: 'null', description: 'clear this filter' }],
    })
    expect(schema.properties.day).toEqual({
      oneOf: [
        { type: 'string', description: 'ISO date' },
        { type: 'null', description: 'clear this filter' },
      ],
      description: 'ISO date',
    })
  })

  it('the description states which of replace or merge applies', () => {
    expect(viewMergeNote(face())).toContain('REPLACES')
    expect(viewMergeNote(face({ paramsMerge: 'merge' }))).toContain('MERGES')
    expect(viewMergeNote(face({ paramsMerge: 'merge' }))).toContain('null')

    const tool = synthesizeViewTool(face({ paramsMerge: 'merge' }), noopPort('pwa-1'))
    expect(tool.description).toContain('Change which day and category')
    expect(tool.description).toContain('MERGES')
  })

  it('a face with no params has no view-state to steer', () => {
    expect(isSteerable(face())).toBe(true)
    expect(isSteerable(face({ params: undefined }))).toBe(false)
    expect(isSteerable(face({ params: {} }))).toBe(false)
  })

  it('a paramless face still gets a view_ tool, with the empty object schema', () => {
    // v1 synthesized one for EVERY face; it is the model's only way to change
    // what the user is looking at, so a face with no filters needs one most.
    const paramless = face({ id: 'summary', label: 'Summary', params: undefined })
    const tool = synthesizeViewTool(paramless, noopPort('pwa-1'))

    expect(tool.name).toBe('view_summary')
    expect(viewParamsSchema(paramless)).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    })
    expect(tool.parameters).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    })
    expect(tool.description).toContain('no view-state')
    expect(tool.description).not.toContain('REPLACES')
  })
})

describe('view_<faceId> execution', () => {
  it('writes through to the face runtime for the device the agent answers for', async () => {
    await withToolHost(async (host) => {
      const port = noopPort('pwa-1')
      host.agentCtx.tools.register(synthesizeViewTool(face(), port))

      const result = await host.run('view_today', { day: '2026-09-06', category: 'food' })

      expect(result.isError).toBe(false)
      expect(result.value).toEqual({
        faceId: 'today',
        params: { day: '2026-09-06', category: 'food' },
      })
      expect(port.written).toEqual([
        { device: 'pwa-1', faceId: 'today', params: { day: '2026-09-06', category: 'food' } },
      ])
      // …and the device is moved to the face, not just re-filtered: v1 called
      // `setDeviceFocus` on every `view_` call for exactly this reason.
      expect(port.navigated).toEqual([{ device: 'pwa-1', faceId: 'today' }])
    })
  })

  it('navigates without writing view-state for a paramless face', async () => {
    await withToolHost(async (host) => {
      const port = noopPort('pwa-1')
      const paramless = face({ id: 'summary', label: 'Summary', params: undefined })
      host.agentCtx.tools.register(synthesizeViewTool(paramless, port))

      const result = await host.run('view_summary', {})

      expect(result.isError).toBe(false)
      expect(result.value).toEqual({ faceId: 'summary', params: {} })
      // `mmtFaces.setParams` refuses a face that declares no params, so the call
      // must not reach it.
      expect(port.written).toEqual([])
      expect(port.navigated).toEqual([{ device: 'pwa-1', faceId: 'summary' }])
    })
  })

  it('fails loudly when no device is looking, rather than steering nothing', async () => {
    await withToolHost(async (host) => {
      const port = noopPort(undefined)
      host.agentCtx.tools.register(synthesizeViewTool(face(), port))

      const result = await host.run('view_today', { day: '2026-09-06' })

      expect(result.isError).toBe(true)
      expect(result.error?.info?.code).toBe('MOUMANTAI_NO_VIEWING_DEVICE')
      expect(port.written).toEqual([])
      expect(port.navigated).toEqual([])
    })
  })

  it('does not re-implement the merge rule — it hands the raw call to the runtime', async () => {
    await withToolHost(async (host) => {
      const port = noopPort('pwa-1')
      host.agentCtx.tools.register(synthesizeViewTool(face({ paramsMerge: 'merge' }), port))

      await host.run('view_today', { category: null })

      // Merging and the `null` reset belong to `mmtFaces.setParams`, which owns
      // the stored bag and its version; a second implementation here would drift.
      expect(port.written).toEqual([
        { device: 'pwa-1', faceId: 'today', params: { category: null } },
      ])
    })
  })
})

describe('update_context', () => {
  const spec = {
    context: z.object({
      unit: z.enum(['metric', 'imperial']),
      dailyGoal: z.number(),
    }),
  }

  it('is not synthesized for an app that declares no context', () => {
    expect(contextFields({})).toEqual([])
    expect(synthesizeUpdateContextTool({}, { set: async () => {} })).toBeNull()
  })

  it('takes its field enum from the app’s own Zod shape', () => {
    expect(contextFields(spec)).toEqual(['unit', 'dailyGoal'])
    const tool = synthesizeUpdateContextTool(spec, { set: async () => {} })
    expect(tool?.parameters).toMatchObject({
      type: 'object',
      properties: { field: { type: 'string', enum: ['unit', 'dailyGoal'] } },
      required: ['field', 'value'],
    })
    expect(tool?.description).toContain('unit, dailyGoal')
  })

  it('writes a valid value and refuses an invalid one against that field’s schema', async () => {
    await withToolHost(async (host) => {
      const written: Array<[string, unknown]> = []
      const tool = synthesizeUpdateContextTool(spec, {
        set: async (field, value) => void written.push([field, value]),
      })
      host.agentCtx.tools.register(tool!)

      const ok = await host.run('update_context', { field: 'unit', value: 'metric' })
      expect(ok.isError).toBe(false)
      expect(written).toEqual([['unit', 'metric']])

      const wrongType = await host.run('update_context', { field: 'dailyGoal', value: 'lots' })
      expect(wrongType.isError).toBe(true)
      expect(wrongType.error?.info?.code).toBe('MOUMANTAI_INVALID_CONTEXT_VALUE')

      const unknown = await host.run('update_context', { field: 'timezone', value: 'CET' })
      expect(unknown.isError).toBe(true)
      expect(unknown.error?.info?.code).toBe('MOUMANTAI_UNKNOWN_CONTEXT_FIELD')

      // Only the one good call reached the store.
      expect(written).toHaveLength(1)
    })
  })
})
