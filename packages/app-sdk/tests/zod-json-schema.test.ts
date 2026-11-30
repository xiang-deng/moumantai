/**
 * The JSON Schema projection, and the three properties that make it
 * trustworthy: it does not LIE about a shape it cannot express, it does not
 * fail an install over a refinement the author's own Zod still enforces, and it
 * refuses outright a construct no JSON value could ever satisfy.
 *
 * The previous hand-rolled walker flattened everything it did not recognise to
 * `{ type: 'string' }` — an array parameter was advertised to the model as a
 * string. Every case below is one shape that walker got wrong.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  isObjectJsonSchema,
  UnrepresentableSchemaError,
  zodToJsonSchema,
} from '../src/zod-json-schema.ts'

type Node = Record<string, unknown>
const props = (schema: Node): Record<string, Node> => schema.properties as Record<string, Node>

describe('zodToJsonSchema', () => {
  it('projects object fields, required and optional', () => {
    const json = zodToJsonSchema(z.object({ amount: z.number(), note: z.string().optional() }))
    expect(json.type).toBe('object')
    expect(props(json).amount?.type).toBe('number')
    expect(json.required).toContain('amount')
    expect(json.required).not.toContain('note')
  })

  it('projects an array as an array, with its item schema', () => {
    const json = zodToJsonSchema(z.object({ tags: z.array(z.string()) }))
    expect(props(json).tags).toEqual({ type: 'array', items: { type: 'string' } })
  })

  it('projects a nested object as an object, not a string', () => {
    const json = zodToJsonSchema(z.object({ where: z.object({ lat: z.number() }) }))
    expect(props(json).where?.type).toBe('object')
    expect((props(json).where?.properties as Record<string, Node>).lat?.type).toBe('number')
  })

  it('projects an array of objects', () => {
    const json = zodToJsonSchema(z.object({ rows: z.array(z.object({ id: z.string() })) }))
    const items = props(json).rows?.items as Node
    expect(items.type).toBe('object')
    expect((items.properties as Record<string, Node>).id?.type).toBe('string')
  })

  it('projects z.number().int() as integer and drops the safe-integer bounds', () => {
    const json = zodToJsonSchema(z.object({ n: z.number().int() }))
    expect(props(json).n).toEqual({ type: 'integer' })
  })

  it('projects a union as oneOf, never anyOf', () => {
    // The shipped shape from `apps/todo/tools/reschedule-task.ts`.
    const json = zodToJsonSchema(
      z.object({
        due_date: z
          .union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal('')])
          .optional()
          .describe("ISO 'YYYY-MM-DD'; omit/empty moves task to Inbox"),
      }),
    )
    const due = props(json).due_date
    expect(due).not.toHaveProperty('anyOf')
    const branches = due?.oneOf as Node[]
    expect(branches).toHaveLength(2)
    expect(branches[0]).toEqual({ type: 'string' })
    expect(branches[1]).toEqual({ type: 'string', const: '' })
    expect(due?.description).toBe("ISO 'YYYY-MM-DD'; omit/empty moves task to Inbox")
  })

  it('projects .nullable() as a oneOf including null', () => {
    const json = zodToJsonSchema(z.object({ q: z.string().nullable() }))
    expect(props(json).q?.oneOf).toEqual([{ type: 'string' }, { type: 'null' }])
  })

  it('projects an enum as a string with its members', () => {
    const json = zodToJsonSchema(z.object({ meal: z.enum(['breakfast', 'lunch']) }))
    expect(props(json).meal).toEqual({ type: 'string', enum: ['breakfast', 'lunch'] })
  })

  it('keeps a default as an annotation and drops the key from required', () => {
    const json = zodToJsonSchema(z.object({ limit: z.number().default(50) }))
    expect(props(json).limit).toEqual({ type: 'number', default: 50 })
    expect(json.required ?? []).not.toContain('limit')
  })

  it('keeps every .describe() text — it is most of what the model has to go on', () => {
    const json = zodToJsonSchema(
      z.object({
        id: z.string().describe('The row id'),
        n: z.number().optional().describe('Count'),
      }),
    )
    expect(props(json).id?.description).toBe('The row id')
    expect(props(json).n?.description).toBe('Count')
  })

  it('drops the $schema dialect marker', () => {
    expect(zodToJsonSchema(z.object({ a: z.string() }))).not.toHaveProperty('$schema')
  })

  it('drops value refinements the enforced subset cannot carry', () => {
    const json = zodToJsonSchema(
      z.object({
        amount: z.number().min(1).max(5),
        name: z.string().trim().min(1).max(20),
        mail: z.string().email(),
        code: z.string().regex(/^A/),
      }),
    )
    // The author's Zod still enforces all of these on every call; the JSON
    // Schema is only the model's hint, and DSH rejects a keyword it will not
    // enforce, so keeping them would refuse the install for nothing.
    expect(props(json).amount).toEqual({ type: 'number' })
    expect(props(json).name).toEqual({ type: 'string' })
    expect(props(json).mail).toEqual({ type: 'string' })
    expect(props(json).code).toEqual({ type: 'string' })
  })

  it.each([
    ['a date', z.object({ when: z.date() })],
    ['a coerced date, which is a date underneath', z.object({ when: z.coerce.date() })],
    ['a bigint', z.object({ big: z.bigint() })],
    ['a Map', z.object({ m: z.map(z.string(), z.number()) })],
    ['a Set', z.object({ s: z.set(z.string()) })],
    ['a custom/instanceof leaf', z.object({ c: z.custom<Date>((v) => v instanceof Date) })],
  ])('refuses %s, which has no JSON form at all', (_name, schema) => {
    // This used to flatten to `{}` — the same lie the structural rule below
    // exists to prevent, and a worse one: the author's own Zod is still the
    // gate, and NO JSON value satisfies `z.date()`, so the tool shipped
    // permanently uncallable and every model call died in `safeParse`.
    expect(() => zodToJsonSchema(schema)).toThrow(UnrepresentableSchemaError)
  })

  it('projects z.any() as unconstrained JSON, because that is what the author wrote', () => {
    // The counterpart to the rule above: `{}` is still a legitimate projection.
    // It just has to mean "the author said any JSON", never "we gave up".
    expect(props(zodToJsonSchema(z.object({ blob: z.any() }))).blob).toEqual({})
    expect(props(zodToJsonSchema(z.object({ blob: z.unknown() }))).blob).toEqual({})
  })

  it('leaves a structural keyword the subset rejects in place, so the install fails', () => {
    // A non-object intersection has no subset form. Flattening it to `{}` would
    // tell the model "any JSON is fine", which is not what the author wrote —
    // so `allOf` survives and `assertSupportedJsonSchema` names it at install.
    const json = zodToJsonSchema(
      z.object({
        both: z.intersection(z.string(), z.number()),
      }),
    )
    expect(props(json).both).toHaveProperty('allOf')
  })

  it('leaves a record’s schema-valued additionalProperties in place', () => {
    const json = zodToJsonSchema(z.object({ meta: z.record(z.string(), z.number()) }))
    expect(typeof props(json).meta?.additionalProperties).not.toBe('boolean')
  })

  it('keeps a strict object’s additionalProperties: false', () => {
    const json = zodToJsonSchema(z.strictObject({ a: z.string() }))
    expect(json.additionalProperties).toBe(false)
  })

  it('projects an empty input as an empty object schema', () => {
    const json = zodToJsonSchema(z.object({}))
    expect(json.type).toBe('object')
    expect(json.properties).toEqual({})
  })
})

describe('isObjectJsonSchema', () => {
  it('accepts an object root and refuses a scalar one', () => {
    expect(isObjectJsonSchema(zodToJsonSchema(z.object({ a: z.string() })))).toBe(true)
    expect(isObjectJsonSchema(zodToJsonSchema(z.string()))).toBe(false)
  })
})
