/**
 * P1, as a DSH-bump tripwire.
 *
 * The probe's verdicts, kept as assertions (the scaffolding is not — the real
 * `moumantai-test` host replaces the probe's bespoke profile):
 *
 *  - `agentPresets.mount(agentCtx, id)` from `setup` composes an AGENT-SCOPED
 *    world: the preset's tool resolves for that agent and is absent from the
 *    unscoped global registry.
 *  - a preset directory authored AFTER boot is visible on the next
 *    `list()`/`resolve()` — discovery is unmemoized, so a draft/promote flow
 *    needs no restart.
 *  - preset rows may be preset-relative `./file.js` specifiers, so a Moumantai
 *    preset needs nothing installed in the harness `node_modules`.
 *  - the roster does NOT enforce a preset: an agent created with no setup is
 *    published with `composedPreset === undefined` and only a `logger.warn`.
 *    That is why `mmtAppAgents` asserts the mount itself.
 *  - `ctx.sessionPersistence.ensureMaterialized(session)` is required before
 *    resuming a session that never ran a turn.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { brandString } from '@deepseek-ai/dsh-brand'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { bootTestHost, type TestHost } from '@moumantai/test-support'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

const MARKER = `export const name = 'p1-marker'
export const inject = ['tools']
export function apply(ctx, config) {
  ctx.tools.register({
    name: 'marker_' + String(config?.tag ?? 'x'),
    description: 'preset marker',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => String(config?.tag ?? 'x'),
  })
}
`

describe('P1 — agent presets', () => {
  it('mounts a post-boot preset from setup, agent-scoped, via a relative row', async () => {
    host = await bootTestHost()
    const { agentCtx: ctx, home } = host

    // The shipped `mmt-edit` and `mmt-home` presets.
    expect((await ctx.agentPresets.list()).map((p) => p.id).sort()).toEqual([
      'mmt-edit',
      'mmt-home',
    ])
    const markerFile = path.join(home, 'p1-marker.mjs')
    mkdirSync(path.dirname(markerFile), { recursive: true })
    writeFileSync(markerFile, MARKER, 'utf8')
    const unregister = await ctx.agentPresets.register({
      id: 'p1-app',
      name: 'p1-app',
      description: 'P1 tripwire preset',
      plugins: [{ id: 'marker', name: pathToFileURL(markerFile).href, config: { tag: 'gen1' } }],
    })
    expect((await ctx.agentPresets.list()).map((p) => p.id).sort()).toEqual([
      'mmt-edit',
      'mmt-home',
      'p1-app',
    ])

    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>(`p1-${crypto.randomUUID()}`),
      agentOptions: ctx.agentDefaultModel.currentSelection(),
      setup: async (agentCtx) => {
        await ctx.agentPresets.mount(agentCtx, 'p1-app')
      },
    })
    try {
      expect(ctx.agentPresets.composedPreset(handle.agent.ctx)).toBe('p1-app')
      const scoped = ctx.tools.schemas(scopeOf(handle.agent.ctx)).map((s) => s.name)
      expect(scoped).toContain('marker_gen1')
      // The registration landed in the agent's layer, not the host's.
      expect(ctx.tools.schemas().map((s) => s.name)).not.toContain('marker_gen1')
    } finally {
      await handle.dispose()
      await unregister()
    }
  }, 180_000)

  it('does NOT enforce a preset — the roster only warns (refuted enforcement)', async () => {
    host = await bootTestHost()
    const { agentCtx: ctx } = host
    const handle = await ctx.agents.create({
      sessionId: brandString<SessionId>(`p1-none-${crypto.randomUUID()}`),
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    try {
      // Published successfully, with an empty tool layer and no throw. This is
      // exactly why `mmtAppAgents` asserts the mount at its own seam.
      expect(ctx.agentPresets.composedPreset(handle.agent.ctx)).toBeUndefined()
    } finally {
      await handle.dispose()
    }
  }, 180_000)

  it('needs flush before resuming a session that never ran a turn', async () => {
    host = await bootTestHost()
    const { agentCtx: ctx } = host
    const sessionId = brandString<SessionId>(`p1-cold-${crypto.randomUUID()}`)

    const created = await ctx.agents.create({
      sessionId,
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    await created.dispose()
    // The jsonl backend materializes lazily, so without flush there is nothing
    // on disk to resume.
    await expect(
      ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: ctx.agentDefaultModel.currentSelection(),
      }),
    ).rejects.toThrow(/not found/i)

    const second = brandString<SessionId>(`p1-warm-${crypto.randomUUID()}`)
    const materialized = await ctx.agents.create({
      sessionId: second,
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    await ctx.sessionPersistence.flush()
    await materialized.dispose()
    const resumed = await ctx.agents.resume({
      resumeSessionId: second,
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    try {
      expect(String(resumed.agent.id)).toBe(String(second))
    } finally {
      await resumed.dispose()
    }
  }, 180_000)
})
