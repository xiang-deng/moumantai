import { describe, expect, it } from 'vitest'
import { defineApp, defineTool, defineFace, defineRefreshTask } from '@moumantai/app'
import { z } from 'zod'
// Straight from source: the settings guard below is asserted against the
// checkout, not against whatever `lib/` was last built from.
import { defineApp as defineAppFromSource } from '../src/define-app.ts'

describe('defineApp', () => {
  it('freezes spec and requires tools + faces', () => {
    const tool = defineTool({
      name: 'ping',
      description: 'ping',
      input: z.object({}),
      execute: async () => ({ result: 'ok' }),
    })
    const face = defineFace({
      id: 'main',
      label: 'Main',
      position: 0,
      viewToolDescription: 'Show main',
      components: [],
      resolve: () => ({}),
    })
    const spec = defineApp({ tools: [tool], faces: [face] })
    expect(Object.isFrozen(spec)).toBe(true)
    expect(() => defineApp({ tools: [], faces: [] } as never)).not.toThrow()
    expect(() => defineApp({} as never)).toThrow(/tools/)
  })
})

describe('defineApp — settings schema', () => {
  const spec = (settings: z.ZodType) => defineAppFromSource({ tools: [], faces: [], settings })

  it('refuses a settings schema with no JSON form', () => {
    // The host projects `settings` onto JSON Schema on every settings read, and
    // that projection is what `moumantai app configure` and the settings editor
    // prompt from. A construct JSON cannot carry has nothing to prompt for —
    // and nothing else checks `settings`, so without this the failure lands on
    // an operator opening the editor rather than on the author who wrote it.
    expect(() => spec(z.object({ since: z.date() }))).toThrow(
      /settings .*cannot be represented in JSON Schema/,
    )
  })

  it('still accepts the settings schemas apps actually write', () => {
    expect(() =>
      spec(
        z.object({
          units: z.enum(['metric', 'imperial']).default('metric'),
          apiBase: z.string().url().optional(),
          limit: z.number().int().min(1).max(50).default(10),
        }),
      ),
    ).not.toThrow()
  })

  it('leaves an app with no settings alone', () => {
    expect(() => defineAppFromSource({ tools: [], faces: [] })).not.toThrow()
  })
})

describe('defineRefreshTask', () => {
  it('defaults mountedOnly and warmup', () => {
    const t = defineRefreshTask({
      id: 'tick',
      every: '30s',
      run: async () => {},
    })
    expect(t.mountedOnly).toBe(true)
    expect(t.warmup).toBe(true)
  })
})
