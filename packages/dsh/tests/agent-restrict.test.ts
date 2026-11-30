/**
 * T3.9 — the filter an app agent runs under.
 *
 * `computeRestriction` decides one thing: given what this scope inherits right
 * now and what its capabilities buy, which `ToolRestriction` (if any) to apply.
 * Every rule it encodes comes from P7, and every one of them is a way to get it
 * wrong that DSH punishes with a throw at agent-creation time.
 */
import { describe, expect, it } from 'vitest'
import { allowList } from '@moumantai/runtime'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { capabilityToolNames, computeRestriction } from '../src/agent-binding/restrict.ts'
import { withToolHost } from './support/host.ts'

const tool = (name: string): ToolDefinition => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  output: { schema: { description: 'ok' }, render: () => [{ type: 'text', text: 'ok' }] },
  execute: async () => ({ ok: true }),
})

describe('capability → allow-list', () => {
  it('reads the same table the installer writes the preset from', () => {
    expect([...capabilityToolNames(['http'])]).toEqual(allowList(['http']))
    expect([...capabilityToolNames(['http'])]).toContain('web_fetch')
    expect([...capabilityToolNames([])]).toEqual([])
    // An app whose grant list drifted out of the SDK's vocabulary denies rather
    // than widens; the installer is what refuses the capability outright.
    expect([...capabilityToolNames(['telepathy'])]).toEqual([])
  })
})

describe('computeRestriction', () => {
  it('keeps exactly the capability-derived globals the scope actually inherits', () => {
    expect(computeRestriction(['pwsh', 'read', 'web_fetch'], new Set(['web_fetch']))).toEqual({
      allow: ['web_fetch'],
    })
    // A capability whose tool is not in this deployment is simply not allowed —
    // naming it would throw "unknown global tool".
    expect(computeRestriction(['pwsh', 'read'], new Set(['web_fetch']))).toEqual({
      deny: ['pwsh', 'read'],
    })
  })

  it('an app with no capabilities denies the whole inherited surface', () => {
    // `restrict({ allow: [] })` is rejected at this pin, so the empty case has
    // to be expressed as a deny of everything the scope can see.
    expect(computeRestriction(['pwsh', 'read', 'write'], new Set())).toEqual({
      deny: ['pwsh', 'read', 'write'],
    })
  })

  it('inherits nothing → restricts nothing, because an empty filter throws', () => {
    expect(computeRestriction([], new Set())).toBeUndefined()
    expect(computeRestriction([], new Set(['web_fetch']))).toBeUndefined()
  })

  it('never names the reserved PTC transport, which restrict refuses outright', () => {
    expect(computeRestriction(['run_code', 'read'], new Set())).toEqual({ deny: ['read'] })
    expect(computeRestriction(['run_code'], new Set())).toBeUndefined()
  })

  it('tolerates a duplicated name in the inherited snapshot', () => {
    expect(computeRestriction(['read', 'read'], new Set())).toEqual({ deny: ['read'] })
  })
})

describe('the filter applied to a real registry', () => {
  it('collapses a kernel-sized global surface to the app’s own world', async () => {
    await withToolHost(async (host) => {
      for (const name of ['pwsh', 'read', 'write', 'web_fetch']) host.ctx.tools.register(tool(name))

      // Snapshot taken the way `install` does: after the preset, before the
      // app's own registrations.
      const inherited = host.ctx.tools.schemas(host.agent).map((schema) => schema.name)
      host.agentCtx.tools.register(tool('add_entry'))
      host.agentCtx.tools.register(tool('view_today'))

      const restriction = computeRestriction(inherited, capabilityToolNames([]))
      expect(restriction).toBeDefined()
      host.agentCtx.tools.restrict(restriction!)

      expect(host.visible()).toEqual(['add_entry', 'view_today'])
    })
  })

  it('an `http` grant keeps web_fetch and nothing else', async () => {
    await withToolHost(async (host) => {
      for (const name of ['pwsh', 'read', 'web_fetch']) host.ctx.tools.register(tool(name))
      const inherited = host.ctx.tools.schemas(host.agent).map((schema) => schema.name)
      host.agentCtx.tools.register(tool('add_entry'))

      host.agentCtx.tools.restrict(computeRestriction(inherited, capabilityToolNames(['http']))!)

      expect(host.visible()).toEqual(['add_entry', 'web_fetch'])
    })
  })
})
