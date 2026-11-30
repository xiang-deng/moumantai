import type { RefreshTaskDefinition } from './types.ts'

const VALID_INTERVAL = /^\d+(s|m|h)$/

export function defineRefreshTask(spec: {
  id: string
  every: string
  mountedOnly?: boolean
  warmup?: boolean
  run: RefreshTaskDefinition['run']
}): RefreshTaskDefinition {
  if (!spec.id) throw new Error('defineRefreshTask: id is required')
  if (!spec.every || !VALID_INTERVAL.test(spec.every)) {
    throw new Error('defineRefreshTask: every must match /^\\d+(s|m|h)$/')
  }
  if (typeof spec.run !== 'function') throw new Error('defineRefreshTask: run is required')
  const mountedOnly = spec.mountedOnly ?? true
  const warmup = spec.warmup ?? mountedOnly
  return Object.freeze({ id: spec.id, every: spec.every, mountedOnly, warmup, run: spec.run })
}
