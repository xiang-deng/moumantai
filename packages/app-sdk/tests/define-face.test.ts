/**
 * `defineFace` / `defineTool` authoring guards.
 *
 * Every case here is a spec the host would ACCEPT and then quietly do the wrong
 * thing with. That is the whole reason the guards exist at definition time: a
 * `paramsVersion` of `1.5` compares unequal to every stored bag and drops the
 * user's view state on each activation; `refresh.every: 'hourly'` falls back to
 * sixty seconds and fetches upstream sixty times more often than asked. Neither
 * shows up in a log.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { create } from '@bufbuild/protobuf'
import { ComponentDefSchema } from '@moumantai/protocol/generated/moumantai/v1'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import { defineFace } from '../src/define-face.ts'
import { defineTool } from '../src/define-tool.ts'

const components: ComponentDef[] = [
  create(ComponentDefSchema, {
    id: 'root',
    component: { case: 'column', value: { children: [] } },
  }),
]

const base = {
  id: 'today',
  label: 'Today',
  position: 0,
  viewToolDescription: 'Change the day shown.',
  components,
  resolve: () => ({}),
}

const face = (extra: Record<string, unknown> = {}) =>
  defineFace({ ...base, ...extra } as Parameters<typeof defineFace>[0])

describe('defineFace — required fields', () => {
  it.each([
    ['id', { id: '' }, 'id is required'],
    ['label', { label: '' }, 'label is required'],
    ['position', { position: undefined }, 'position is required'],
    ['viewToolDescription', { viewToolDescription: '' }, 'viewToolDescription is required'],
    ['components', { components: undefined }, 'components is required'],
    ['resolve', { resolve: undefined }, 'resolve is required'],
  ])('refuses a missing %s', (_name, override, message) => {
    expect(() => face(override)).toThrow(message)
  })

  it('accepts and freezes a minimal face', () => {
    const built = face()
    expect(built.id).toBe('today')
    expect(Object.isFrozen(built)).toBe(true)
    expect(built).not.toHaveProperty('paramsVersion')
    expect(built).not.toHaveProperty('refresh')
  })
})

describe('defineFace — paramsVersion', () => {
  it.each([
    ['a fraction', 1.5],
    ['zero', 0],
    ['a negative', -1],
    ['a string', '2'],
    ['NaN', Number.NaN],
  ])('refuses %s', (_name, value) => {
    expect(() => face({ paramsVersion: value })).toThrow(/paramsVersion must be a positive integer/)
  })

  it('says WHY, because the failure mode is silent state loss', () => {
    expect(() => face({ paramsVersion: 0 })).toThrow(/drops that state on every activation/)
  })

  it('accepts a positive integer and threads it through', () => {
    expect(face({ paramsVersion: 3 }).paramsVersion).toBe(3)
  })
})

describe('defineFace — kind', () => {
  // The host indexes `KIND_TO_SIZE_CLASS[face.kind]` to decide which size class
  // a variant serves. A value outside the pair yields `undefined`, which files
  // the variant under a key `selectForSize` never asks for: every screen gets
  // whichever variant registered first — and the install-time single-variant
  // warning stays quiet too, because it counts two distinct kinds and concludes
  // both layouts are covered. TypeScript stops none of this for a JS author or
  // for a value that reached here as a widened `string`.
  it.each([
    ['a typo', 'expaned'],
    ['a size class that is not a kind', 'watch'],
    ['a casing variant', 'Compact'],
    ['an empty string', ''],
    ['a non-string', 3],
  ])('refuses %s', (_name, value) => {
    expect(() => face({ kind: value })).toThrow(/kind must be "compact" or "expanded"/)
  })

  it('names the fix rather than only the rule', () => {
    // The author's next question is "then what do I write?", and an error that
    // does not answer it sends them to the source.
    expect(() => face({ kind: 'expaned' })).toThrow(/Omit kind for a one-layout-fits-all face/)
  })

  it('accepts both kinds and carries them through', () => {
    expect(face({ kind: 'compact' }).kind).toBe('compact')
    expect(face({ kind: 'expanded' }).kind).toBe('expanded')
  })

  it('still accepts a face with no kind, which is the default variant', () => {
    expect(face()).not.toHaveProperty('kind')
  })
})

describe('defineFace — paramsMerge', () => {
  it('refuses a value that is neither mode', () => {
    expect(() => face({ paramsMerge: 'append', params: { day: { type: 'string' } } })).toThrow(
      /paramsMerge must be "replace" or "merge"/,
    )
  })

  it('still refuses merge without params', () => {
    expect(() => face({ paramsMerge: 'merge' })).toThrow('paramsMerge: "merge" requires params')
  })

  it('accepts both modes', () => {
    const params = { day: { type: 'string' as const } }
    expect(face({ paramsMerge: 'replace', params }).paramsMerge).toBe('replace')
    expect(face({ paramsMerge: 'merge', params }).paramsMerge).toBe('merge')
  })
})

describe('defineFace — refresh', () => {
  const run = async () => {}

  it.each([
    ['a word', 'hourly'],
    ['a bare number', '30'],
    ['a unit the scheduler has no case for', '1d'],
    ['an empty string', ''],
    ['a number', 30],
  ])('refuses refresh.every that is %s', (_name, every) => {
    expect(() => face({ refresh: { every, run } })).toThrow(/refresh\.every must match/)
  })

  it('names the silent fallback in the message', () => {
    expect(() => face({ refresh: { every: 'hourly', run } })).toThrow(/silently falls back to 60s/)
  })

  it('refuses a refresh with no run', () => {
    expect(() => face({ refresh: { every: '5m' } })).toThrow('refresh.run must be a function')
  })

  it('refuses a non-object refresh', () => {
    expect(() => face({ refresh: '5m' })).toThrow(/refresh must be \{ every, run, warmup\? \}/)
  })

  it('refuses a non-boolean warmup', () => {
    expect(() => face({ refresh: { every: '5m', run, warmup: 'yes' } })).toThrow(
      /refresh\.warmup must be a boolean/,
    )
  })

  it.each(['30s', '5m', '2h'])('accepts %s', (every) => {
    expect(face({ refresh: { every, run } }).refresh?.every).toBe(every)
  })

  it('accepts an explicit warmup', () => {
    expect(face({ refresh: { every: '5m', run, warmup: false } }).refresh?.warmup).toBe(false)
  })
})

const tool = (extra: Record<string, unknown> = {}) =>
  defineTool({
    name: 'add_entry',
    description: 'Add one entry.',
    input: z.object({ title: z.string() }),
    execute: async () => ({ result: null }),
    ...extra,
  })

describe('defineTool — reserved names', () => {
  // Composed rather than written out: `scripts/check-package-boundaries.mjs`
  // reserves a literal `name: 'view_…'` for the framework's own synthesizer.
  const VIEW = `view${'_'}`

  it('refuses the view_ prefix the face synthesizer owns', () => {
    expect(() => tool({ name: `${VIEW}today` })).toThrow(/is reserved/)
  })

  it('refuses update_context, which the framework synthesizes for every context schema', () => {
    // Documented as reserved and enforced nowhere: such an app installed
    // cleanly and then failed `setup()` with "already registered in this
    // scope", after which its chat could not be opened again — from a message
    // naming neither the app nor the tool.
    expect(() => tool({ name: 'update_context' })).toThrow(/"update_context" is reserved/)
  })

  it('leaves names that merely resemble a reserved one alone', () => {
    // The rule is a prefix and an exact name, not a substring: narrowing it any
    // further would take `preview_note` off an author for nothing.
    expect(tool({ name: 'preview_note' }).name).toBe('preview_note')
    expect(tool({ name: 'list_view_modes' }).name).toBe('list_view_modes')
    expect(tool({ name: 'update_contexts' }).name).toBe('update_contexts')
    expect(tool({ name: 'update_app_context' }).name).toBe('update_app_context')
  })
})

describe('defineTool — input must survive the trip to JSON', () => {
  // A tool's arguments arrive as JSON. A Zod construct with no JSON form is not
  // a hint that can be dropped — it is a gate no argument can pass, so the tool
  // installs, appears in the model's tool list, and fails every call inside the
  // author's own `safeParse`.
  it.each([
    ['z.date()', z.object({ when: z.date() })],
    ['z.coerce.date()', z.object({ when: z.coerce.date() })],
    ['z.bigint()', z.object({ big: z.bigint() })],
    ['z.map()', z.object({ m: z.map(z.string(), z.number()) })],
    ['z.set()', z.object({ s: z.set(z.string()) })],
    ['z.symbol()', z.object({ s: z.symbol() })],
    ['z.undefined()', z.object({ u: z.undefined() })],
    ['z.custom()', z.object({ c: z.custom<Date>((v) => v instanceof Date) })],
    ['a nested one', z.object({ page: z.object({ at: z.date() }).optional() })],
  ])('refuses %s', (_name, input) => {
    expect(() => tool({ input })).toThrow(/cannot be represented in JSON Schema/)
  })

  it('says what to write instead', () => {
    expect(() => tool({ input: z.object({ when: z.date() }) })).toThrow(/ISO-8601/)
  })

  it.each([
    [
      'optional and nullable fields',
      z.object({ a: z.string().optional(), b: z.string().nullable() }),
    ],
    ['a union', z.object({ u: z.union([z.string(), z.number()]) })],
    ['a refinement the author’s Zod keeps enforcing', z.object({ mail: z.string().email() })],
    ['a transform', z.object({ t: z.string().transform((v) => v.length) })],
    ['an enum and a default', z.object({ meal: z.enum(['am', 'pm']).default('am') })],
    ['z.any(), which really does mean any JSON', z.object({ blob: z.any() })],
    ['a nested array of objects', z.object({ rows: z.array(z.object({ id: z.string() })) })],
  ])('still accepts %s', (_name, input) => {
    expect(tool({ input }).name).toBe('add_entry')
  })

  it.each([
    [
      'an intersection',
      z.object({ both: z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() })) }),
    ],
    ['a tuple', z.object({ pair: z.tuple([z.string(), z.number()]) })],
    ['a record', z.object({ meta: z.record(z.string(), z.number()) })],
  ])('leaves %s to the install validator, which names the keyword', (_name, input) => {
    // These DO have a JSON form; it is the enforced subset that has no room for
    // it. Refusing them here would move a diagnosis that already names the
    // offending keyword (`allOf`, `prefixItems`, …) to one that does not.
    expect(tool({ input }).name).toBe('add_entry')
  })
})

describe('defineTool — timeoutMs', () => {
  it('is omitted by default, so the host applies its own', () => {
    expect(tool()).not.toHaveProperty('timeoutMs')
  })

  it('carries a positive value through', () => {
    expect(tool({ timeoutMs: 5_000 }).timeoutMs).toBe(5_000)
  })

  it.each([
    ['zero', 0],
    ['a negative', -1],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['NaN', Number.NaN],
  ])('refuses %s', (_name, value) => {
    expect(() => tool({ timeoutMs: value })).toThrow(
      /timeoutMs must be a positive finite number of milliseconds/,
    )
  })
})
