import { describe, it, expect } from 'vitest'
import { coerceFieldValue, fieldsFromJsonSchema } from '../../src/renderer/json-schema-form'

/**
 * `missing_inputs` hands the client the tool's own JSON Schema plus the names
 * that were absent, so the modal is built without a round trip. This is the
 * schema → controls step; getting the ORDER and the type right is what makes
 * the re-sent tap validate on the first try.
 */

const schema = JSON.stringify({
  type: 'object',
  properties: {
    title: { type: 'string', description: 'What it was' },
    amount: { type: 'number' },
    quantity: { type: 'integer', title: 'How many' },
    recurring: { type: 'boolean' },
    category: { type: 'string', enum: ['food', 'travel'] },
    note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    total_amount: { type: 'number' },
  },
  required: ['title', 'amount'],
})

describe('fieldsFromJsonSchema', () => {
  it('keeps the server field order and only the named fields', () => {
    const fields = fieldsFromJsonSchema(schema, ['amount', 'title'])
    expect(fields.map((f) => f.key)).toEqual(['amount', 'title'])
    expect(fields.every((f) => f.required)).toBe(true)
  })

  it('derives a control kind per property', () => {
    const byKey = new Map(fieldsFromJsonSchema(schema).map((f) => [f.key, f]))
    expect(byKey.get('title')?.kind).toBe('string')
    expect(byKey.get('amount')?.kind).toBe('number')
    expect(byKey.get('quantity')?.kind).toBe('integer')
    expect(byKey.get('recurring')?.kind).toBe('boolean')
    expect(byKey.get('category')?.kind).toBe('enum')
    expect(byKey.get('category')?.enumValues).toEqual(['food', 'travel'])
    // A nullable union renders as its non-null branch.
    expect(byKey.get('note')?.kind).toBe('string')
  })

  it('labels from `title`, else humanizes the key; carries the description', () => {
    const byKey = new Map(fieldsFromJsonSchema(schema).map((f) => [f.key, f]))
    expect(byKey.get('quantity')?.label).toBe('How many')
    expect(byKey.get('total_amount')?.label).toBe('Total amount')
    expect(byKey.get('title')?.description).toBe('What it was')
    expect(byKey.get('amount')?.description).toBeUndefined()
  })

  it('marks only the schema-required properties as required', () => {
    const byKey = new Map(fieldsFromJsonSchema(schema).map((f) => [f.key, f]))
    expect(byKey.get('title')?.required).toBe(true)
    expect(byKey.get('note')?.required).toBe(false)
  })

  it('returns nothing rather than throwing on an unusable schema', () => {
    expect(fieldsFromJsonSchema('not json')).toEqual([])
    expect(fieldsFromJsonSchema('{"type":"string"}')).toEqual([])
    // A name the schema does not know is dropped, not rendered blank.
    expect(fieldsFromJsonSchema(schema, ['nope'])).toEqual([])
  })
})

describe('coerceFieldValue', () => {
  const field = (kind: 'string' | 'number' | 'integer' | 'boolean' | 'enum') => ({
    key: 'k',
    label: 'k',
    kind,
    required: false,
  })

  it('parses numbers and integers, and drops unparseable text', () => {
    expect(coerceFieldValue(field('number'), '48.10')).toBe(48.1)
    expect(coerceFieldValue(field('integer'), '3')).toBe(3)
    expect(coerceFieldValue(field('number'), 'abc')).toBeUndefined()
  })

  it('treats an empty control as absent, not as "" or 0', () => {
    expect(coerceFieldValue(field('string'), '')).toBeUndefined()
    expect(coerceFieldValue(field('number'), '')).toBeUndefined()
  })

  it('passes booleans and strings through', () => {
    expect(coerceFieldValue(field('boolean'), false)).toBe(false)
    expect(coerceFieldValue(field('enum'), 'food')).toBe('food')
  })
})
