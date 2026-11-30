import { describe, it, expect } from 'vitest'
import { CATALOG_KEY, StampGate, faceKey, stampVerdict } from '../../src/transport/stamp-gate'

/**
 * `AppListMsg` and `FaceUpdateMsg` are each a full snapshot of their resource,
 * so the gate exists to drop STALE re-broadcasts, not to reconstruct a
 * sequence. A gap on those is harmless, which is why `admit` advances on it —
 * a gate that wedged on a gap would freeze the catalog until reconnect.
 */

const s = (epoch: bigint, generation: bigint, revision: bigint) => ({ epoch, generation, revision })

describe('stampVerdict', () => {
  it('takes the first frame, and any frame the server did not stamp', () => {
    expect(stampVerdict(undefined, s(1n, 1n, 5n))).toBe('apply')
    expect(stampVerdict(s(1n, 1n, 5n), undefined)).toBe('apply')
  })

  it('applies the next revision, refuses an old or repeated one', () => {
    expect(stampVerdict(s(1n, 1n, 5n), s(1n, 1n, 6n))).toBe('apply')
    expect(stampVerdict(s(1n, 1n, 5n), s(1n, 1n, 5n))).toBe('stale')
    expect(stampVerdict(s(1n, 1n, 5n), s(1n, 1n, 4n))).toBe('stale')
  })

  it('reports a skipped revision as a gap', () => {
    expect(stampVerdict(s(1n, 1n, 5n), s(1n, 1n, 7n))).toBe('gap')
  })

  it('treats a changed epoch or generation as authoritative, not stale', () => {
    // A restarted server or a rebound resource restarts the revision counter,
    // so a LOWER revision under a new epoch must still be applied.
    expect(stampVerdict(s(1n, 1n, 90n), s(2n, 1n, 0n))).toBe('apply')
    expect(stampVerdict(s(1n, 1n, 90n), s(1n, 2n, 0n))).toBe('apply')
  })
})

describe('StampGate', () => {
  it('keeps one sequence per resource key', () => {
    const gate = new StampGate()
    expect(gate.admit(CATALOG_KEY, s(1n, 1n, 1n))).toBe('apply')
    expect(gate.admit(faceKey('spend-tracker', 'today'), s(1n, 1n, 1n))).toBe('apply')
    expect(gate.admit(CATALOG_KEY, s(1n, 1n, 1n))).toBe('stale')
    expect(gate.admit(faceKey('spend-tracker', 'today'), s(1n, 1n, 2n))).toBe('apply')
    expect(gate.admit(faceKey('spend-tracker', 'other'), s(1n, 1n, 1n))).toBe('apply')
  })

  it('advances on a gap so a full-snapshot resource never wedges', () => {
    const gate = new StampGate()
    gate.admit(CATALOG_KEY, s(1n, 1n, 1n))
    expect(gate.admit(CATALOG_KEY, s(1n, 1n, 9n))).toBe('gap')
    expect(gate.peek(CATALOG_KEY)).toEqual(s(1n, 1n, 9n))
    expect(gate.admit(CATALOG_KEY, s(1n, 1n, 10n))).toBe('apply')
  })

  it('does not record a stale stamp', () => {
    const gate = new StampGate()
    gate.admit(CATALOG_KEY, s(1n, 1n, 5n))
    gate.admit(CATALOG_KEY, s(1n, 1n, 2n))
    expect(gate.peek(CATALOG_KEY)).toEqual(s(1n, 1n, 5n))
  })

  it('reset forgets every sequence', () => {
    const gate = new StampGate()
    gate.admit(CATALOG_KEY, s(1n, 1n, 5n))
    gate.reset()
    expect(gate.peek(CATALOG_KEY)).toBeUndefined()
    expect(gate.admit(CATALOG_KEY, s(1n, 1n, 1n))).toBe('apply')
  })
})
