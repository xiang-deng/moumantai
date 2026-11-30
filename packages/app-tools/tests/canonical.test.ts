/**
 * `canonical()` — the key-order-stable projection the manifest digest is taken
 * over.
 *
 * The digest is `sha256(JSON.stringify(canonical(pkg.moumantai)))`, so if
 * `canonical` were sensitive to insertion order, re-serializing the same
 * `package.json#moumantai` through a different editor would change the digest
 * and force a spurious re-stage. Array order, by contrast, is *data* and must
 * survive untouched.
 */
import { describe, expect, it } from 'vitest'
import { canonical, sha256 } from '../src/build.ts'

const ser = (v: unknown): string => JSON.stringify(canonical(v))

describe('canonical — key order', () => {
  it('serializes two objects with the same entries identically', () => {
    const a = { id: 'notes', displayName: 'Notes', icon: 'note' }
    const b = { icon: 'note', id: 'notes', displayName: 'Notes' }
    expect(ser(a)).toBe(ser(b))
    expect(ser(a)).toBe('{"displayName":"Notes","icon":"note","id":"notes"}')
  })

  it('sorts keys inside nested objects too', () => {
    const a = { outer: { z: 1, a: { y: 2, b: 3 } } }
    const b = { outer: { a: { b: 3, y: 2 }, z: 1 } }
    expect(ser(a)).toBe(ser(b))
    expect(ser(a)).toBe('{"outer":{"a":{"b":3,"y":2},"z":1}}')
  })

  it('sorts keys inside objects held in arrays', () => {
    const a = { caps: [{ name: 'http', scope: 'all' }] }
    const b = { caps: [{ scope: 'all', name: 'http' }] }
    expect(ser(a)).toBe(ser(b))
  })

  it('sorts lexicographically by code unit, matching Array#sort', () => {
    // Not locale-aware: uppercase sorts before lowercase.
    expect(Object.keys(canonical({ b: 1, A: 2, a: 3 }) as object)).toEqual(['A', 'a', 'b'])
  })
})

describe('canonical — arrays are data', () => {
  it('preserves array order', () => {
    expect(canonical(['c', 'a', 'b'])).toEqual(['c', 'a', 'b'])
    expect(ser({ capabilities: ['http', 'assets'] })).not.toBe(
      ser({ capabilities: ['assets', 'http'] }),
    )
  })

  it('projects each element rather than the array itself', () => {
    expect(canonical([{ b: 1, a: 2 }])).toEqual([{ a: 2, b: 1 }])
    expect(ser([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]')
  })

  it('keeps nested arrays nested and ordered', () => {
    expect(canonical([[2, 1], [3]])).toEqual([[2, 1], [3]])
  })

  it('returns a new array, never the input instance', () => {
    const input = [1, 2, 3]
    expect(canonical(input)).not.toBe(input)
    expect(canonical(input)).toEqual(input)
  })
})

describe('canonical — scalar edges', () => {
  it.each([
    ['string', 'notes'],
    ['empty string', ''],
    ['number', 42],
    ['zero', 0],
    ['negative', -1.5],
    ['true', true],
    ['false', false],
    ['null', null],
    ['undefined', undefined],
  ])('passes a %s through unchanged', (_label, value) => {
    expect(canonical(value)).toBe(value)
  })

  it('treats null as a scalar, not an object to walk', () => {
    // `typeof null === 'object'`, so the truthiness guard is what saves this.
    expect(() => canonical({ color: null })).not.toThrow()
    expect(canonical({ color: null })).toEqual({ color: null })
  })

  it('keeps an undefined member as an own key, which JSON then drops', () => {
    const out = canonical({ b: undefined, a: 1 }) as Record<string, unknown>
    expect(Object.keys(out)).toEqual(['a', 'b'])
    expect(JSON.stringify(out)).toBe('{"a":1}')
  })
})

describe('canonical — feeding the digest', () => {
  it('makes the manifest digest independent of key order', () => {
    const one = { id: 'notes', sdk: '^0.1.0', capabilities: ['http'] }
    const two = { capabilities: ['http'], sdk: '^0.1.0', id: 'notes' }
    expect(sha256(ser(one))).toBe(sha256(ser(two)))
  })

  it('still moves the digest when a value actually changes', () => {
    const one = { id: 'notes', sdk: '^0.1.0' }
    const two = { id: 'notes', sdk: '^0.2.0' }
    expect(sha256(ser(one))).not.toBe(sha256(ser(two)))
  })
})
