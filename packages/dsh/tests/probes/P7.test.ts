/**
 * Tool-restriction contract tripwire (`tools.restrict`).
 *
 * Verifies the five `tools.restrict` invariants on a minimal tree, so a DSH
 * bump that changes any of them fails here instead of silently letting an app
 * agent read the user's filesystem.
 */
import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { withToolHost } from '../support/host.ts'

const tool = (name: string): ToolDefinition => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  output: { schema: { description: 'ok' }, render: () => [{ type: 'text', text: 'ok' }] },
  execute: async () => ({ ok: true }),
})

describe('P7 — tools.restrict over an inherited global surface', () => {
  it('(a) a scope sees the globals it inherits plus its own registrations', async () => {
    await withToolHost(async (host) => {
      host.ctx.tools.register(tool('probe_global'))
      host.agentCtx.tools.register(tool('probe_own'))
      expect(host.visible()).toEqual(['probe_global', 'probe_own'])
    })
  })

  it('(b) an allow-list keeps the named globals and every own-layer tool', async () => {
    await withToolHost(async (host) => {
      host.ctx.tools.register(tool('probe_global'))
      host.ctx.tools.register(tool('probe_other'))
      host.agentCtx.tools.register(tool('probe_own'))

      host.agentCtx.tools.restrict({ allow: ['probe_global'] })

      // `probe_other` is gone; `probe_own` was never filterable.
      expect(host.visible()).toEqual(['probe_global', 'probe_own'])
    })
  })

  it('(c) naming an own-layer tool in `allow` throws — this is what forces the shape of T4.8', async () => {
    await withToolHost(async (host) => {
      host.ctx.tools.register(tool('probe_global'))
      host.agentCtx.tools.register(tool('probe_own'))

      expect(() => host.agentCtx.tools.restrict({ allow: ['probe_own'] })).toThrow(
        /unknown global tool/,
      )
      // The capability-derived allow-list must therefore contain global names
      // only: an app tool or a synthesized `view_*` in it fails agent creation.
    })
  })

  it('(d) an empty filter is rejected, so "no capabilities" has to be a deny', async () => {
    await withToolHost(async (host) => {
      host.ctx.tools.register(tool('probe_global'))
      host.agentCtx.tools.register(tool('probe_own'))

      expect(() => host.agentCtx.tools.restrict({})).toThrow(/no-op/)

      host.agentCtx.tools.restrict({ deny: ['probe_global'] })
      expect(host.visible()).toEqual(['probe_own'])
    })
  })

  it('(e) successive restrictions intersect and never widen; each disposer lifts only its own', async () => {
    await withToolHost(async (host) => {
      host.ctx.tools.register(tool('probe_global'))
      host.ctx.tools.register(tool('probe_other'))
      host.agentCtx.tools.register(tool('probe_own'))

      const first = host.agentCtx.tools.restrict({ allow: ['probe_global'] })
      expect(host.visible()).toEqual(['probe_global', 'probe_own'])

      // A second, disjoint allow-list leaves nothing inherited — not `probe_other`.
      const second = host.agentCtx.tools.restrict({ allow: ['probe_other'] })
      expect(host.visible()).toEqual(['probe_own'])

      second()
      expect(host.visible()).toEqual(['probe_global', 'probe_own'])
      first()
      expect(host.visible()).toEqual(['probe_global', 'probe_other', 'probe_own'])
    })
  })

  it('(f) one scope’s own-layer tools never leak to a sibling', async () => {
    await withToolHost(async (host) => {
      host.ctx.tools.register(tool('probe_global'))
      host.agentCtx.tools.register(tool('probe_own'))
      // The root view is the global layer only.
      expect(host.ctx.tools.schemas().map((schema) => schema.name)).toEqual(['probe_global'])
    })
  })
})
