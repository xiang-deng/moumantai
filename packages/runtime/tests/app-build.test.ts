/**
 * `buildOf` — which version of an app's code a screen was rendered from.
 *
 * It replaced a per-process counter, and the properties that made that counter
 * wrong are exactly what these assert: the value has to survive a restart, has
 * to be the same on two hosts running the same build, and must not collide
 * between two different apps that both happen to be "the first one".
 *
 * It is compared for equality and nothing else — no site in the tree orders two
 * builds — which is what lets a digest stand in for a counter at all.
 */
import { describe, expect, it } from 'vitest'
import { AppRowConfig, buildOf, pinnedBuildOf, shortBuild } from '../src/app/config.ts'

function config(overrides: Partial<Record<string, unknown>> = {}) {
  return AppRowConfig.parse({
    appId: 'spend-tracker',
    package: '@moumantai-apps/spend-tracker',
    packageDir: 'C:/profile/node_modules/@moumantai-apps/spend-tracker',
    artifact: 'file:///profile/.moumantai/builds/aaaa.js',
    artifactHash: 'aaaa',
    displayName: 'Spend Tracker',
    ...overrides,
  })
}

describe('buildOf', () => {
  it('is stable for the same config — a remount is not a new build', () => {
    expect(buildOf(config())).toBe(buildOf(config()))
  })

  it('moves when the code moves', () => {
    const before = buildOf(config())
    const after = buildOf(
      config({ artifact: 'file:///profile/.moumantai/builds/bbbb.js', artifactHash: 'bbbb' }),
    )
    expect(after).not.toBe(before)
  })

  it('moves when anything else about what the app IS changes', () => {
    // Not only the artifact: a regranted capability or a migrated schema
    // changes the app a screen is looking at, and the old counter needed an
    // explicit `sameConfig` comparison to notice.
    const base = buildOf(config())
    expect(buildOf(config({ grants: ['http'] }))).not.toBe(base)
    expect(buildOf(config({ dbSchemaHash: 'deadbeef' }))).not.toBe(base)
    expect(buildOf(config({ displayName: 'Spending' }))).not.toBe(base)
  })

  it('does not depend on key order', () => {
    // `JSON.stringify` preserves insertion order, so without canonical
    // serialization two equal configs could hash differently and invalidate
    // every screen for nothing.
    const a = config()
    const reordered = Object.fromEntries(Object.entries(a).reverse()) as unknown as typeof a
    expect(buildOf(reordered)).toBe(buildOf(a))
  })

  it('separates two different apps', () => {
    expect(buildOf(config({ appId: 'todo', package: '@moumantai-apps/todo' }))).not.toBe(
      buildOf(config()),
    )
    // The failure the counter had: every app's first build was 1, so a tap
    // carrying `1` matched any app it happened to be routed to.
    expect(pinnedBuildOf('home')).not.toBe(pinnedBuildOf('drafts'))
  })

  it('stays inside the range a number, JSON and a uint64 all carry exactly', () => {
    for (const value of [buildOf(config()), pinnedBuildOf('home')]) {
      expect(Number.isSafeInteger(value)).toBe(true)
      expect(value).toBeGreaterThan(0)
      expect(JSON.parse(JSON.stringify({ value })).value).toBe(value)
      expect(Number(BigInt(value))).toBe(value)
    }
  })
})

describe('shortBuild', () => {
  it('is 8 hex digits, the way a git short SHA reads', () => {
    const text = shortBuild(buildOf(config()))
    expect(text).toMatch(/^[0-9a-f]{8}$/)
  })

  it('distinguishes what the full value distinguishes, for the cases a person sees', () => {
    const a = shortBuild(buildOf(config()))
    const b = shortBuild(buildOf(config({ artifactHash: 'bbbb' })))
    expect(a).not.toBe(b)
  })
})
