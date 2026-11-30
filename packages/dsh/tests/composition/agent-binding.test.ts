/**
 * T3.9 — what an agent can see, on a real Loader-booted host.
 *
 * The unit tests pin the pieces; this one pins the composition, which is where
 * the ordering rule actually bites: the preset has to be mounted before
 * `restrict` runs, and `restrict` has to run after the app's own tools are
 * registered, or DSH throws at agent creation and the chat never opens.
 *
 * Home is the scope used throughout: its data plane is mounted by the `mmt-home`
 * row, so no installer is needed (that is lane J's seam). An `app:<id>` scope
 * exercises the same code path with a different preset id and a different
 * tool set.
 */
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { create } from '@bufbuild/protobuf'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-commands'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  bootTestHost,
  buildFixtureArtifact,
  fixtureAppDir,
  waitFor,
  type TestHost,
} from '@moumantai/test-support'
import * as AppRow from '@moumantai/runtime/app'
import type { AppRowConfig } from '@moumantai/runtime'
import { viewToolNameFor } from '@moumantai/dsh'
import { defineFace, defineTool } from '@moumantai/app'
import { ComponentDefSchema } from '@moumantai/protocol/generated/moumantai/v1'
import { fakeActiveApp } from '../support/host.ts'
import { say, stubEditWorld } from './harness.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/** Tool names visible to one agent, sorted. */
function visible(current: TestHost, agentCtx: Parameters<typeof scopeOf>[0]): string[] {
  return current.agentCtx.tools
    .schemas(scopeOf(agentCtx))
    .map((schema) => schema.name)
    .sort()
}

/** A tool with no behaviour worth testing — only its name matters here. */
function namedTool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { description: 'ok' }, render: () => [{ type: 'text', text: 'ok' }] },
    execute: async () => ({ ok: true }),
  }
}

describe('agent binding', () => {
  it('mounts the preset, and the agent runs on it', async () => {
    host = await bootTestHost()
    const handle = await host.ctx.mmtAppAgents.getOrResume('home')

    expect(host.agentCtx.agentPresets.composedPreset(handle.agent.ctx)).toBe('mmt-home')
  }, 120_000)

  it('an agent sees its own world and none of the deployment’s globals (P7)', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host

    // The Moumantai kernel registers no model-facing globals of its own, so the
    // interesting case — a user running Moumantai inside a `dsh-base` profile
    // with 27 shell, file and web tools — is reproduced by registering some.
    const stop = agentCtx.tools.register({
      name: 'host_shell',
      description: 'Run a shell command.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: { description: 'ok' }, render: () => [{ type: 'text', text: 'ok' }] },
      execute: async () => ({ ok: true }),
    })
    try {
      expect(agentCtx.tools.schemas().map((schema) => schema.name)).toContain('host_shell')

      const handle = await ctx.mmtAppAgents.getOrResume('home')
      const seen = visible(host, handle.agent.ctx)

      // Home's own world: the agent-plane tools the binding registers.
      expect(seen).toContain('talk_to_app')
      expect(seen).toContain('list_apps')
      // Home requests no capabilities, so the whole inherited surface is denied.
      expect(seen).not.toContain('host_shell')
    } finally {
      stop()
    }
  }, 120_000)

  it('registers one slash command per tappable tool, on the agent’s own layer', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    const handle = await ctx.mmtAppAgents.getOrResume('home')

    const commands = new Set(
      agentCtx.commands.list(handle.agent).map((descriptor) => descriptor.name),
    )
    // Every command names a tool that is actually registered for this agent —
    // a command for a tool the adapter skipped would return `UNKNOWN_TOOL`.
    // Commands are assigned only to Home's spec tools and its view tools.
    const home = ctx.mmtActivator.peek('home')!
    const candidates = [
      ...[...home.toolRegistry.values()].map((tool) => tool.name),
      ...home.faceRegistry.list().map((face) => viewToolNameFor(face.id)),
    ]
    const tools = new Set(visible(host, handle.agent.ctx))
    let assigned = 0
    for (const toolName of candidates) {
      const command = ctx.mmtAgentBinding.commandNameFor('home', toolName)
      if (command === undefined) continue
      assigned += 1
      expect(commands).toContain(command)
      expect(tools).toContain(toolName)
    }
    expect(assigned).toBeGreaterThan(0)
  }, 120_000)

  it('Home lists an app installed after the agent was created, without recreating it', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    const handle = await ctx.mmtAppAgents.getOrResume('home')
    const scope = scopeOf(handle.agent.ctx)

    const before = await agentCtx.systemPrompt.assemble({ scope, agent: handle.agent })
    const beforeText = before.sections.map((section) => section.text).join('\n')
    expect(beforeText).not.toContain('spend-tracker')

    // The directory changes underneath the live agent.
    await ctx.mmtDirectory.put({
      appId: 'spend-tracker',
      packageName: '@moumantai-apps/spend-tracker',
      packageDir: '/tmp/spend-tracker',
      version: '1.0.0',
      displayName: 'Spend Tracker',
      description: 'Track what you spend.',
      icon: 'payments',
      color: '#336699',
      sourceKind: 'local',
      source: '/tmp/spend-tracker',
      artifact: 'file:///tmp/spend-tracker/artifact.js',
      artifactHash: 'hash',
      manifestDigest: 'digest',
      dbSchemaHash: '',
      sdk: '^0.2.0',
      requestedCapabilities: [],
      grantedCapabilities: [],
      presetCapabilities: [],
      settingsVersion: 1,
      state: 'active',
      installedAt: Date.now(),
      updatedAt: Date.now(),
    })

    const after = await agentCtx.systemPrompt.assemble({ scope, agent: handle.agent })
    const afterText = after.sections.map((section) => section.text).join('\n')
    // The section is a provider, not a snapshot: the same agent sees it.
    expect(afterText).toContain('spend-tracker')
    expect(afterText).toContain('Spend Tracker')
    expect(ctx.mmtAppAgents.peek('home')).toBe(handle)
  }, 120_000)

  it('teaches the model what a [ui_action] line means', async () => {
    host = await bootTestHost()
    const handle = await host.ctx.mmtAppAgents.getOrResume('home')
    const assembly = await host.agentCtx.systemPrompt.assemble({
      scope: scopeOf(handle.agent.ctx),
      agent: handle.agent,
    })
    const text = assembly.sections.map((section) => section.text).join('\n')
    expect(text).toContain('[ui_action]')
  }, 120_000)

  it('a view change reaches the binding through the event, not a call', async () => {
    host = await bootTestHost()
    const { ctx } = host
    await ctx.mmtAppAgents.getOrResume('home')

    expect(ctx.mmtAgentBinding.deviceFocus('home')).toBeUndefined()
    ctx.emit('moumantai/view/changed', { deviceId: 'pwa-1', scope: 'home', faceId: 'launcher' })
    // `mmt-ui-actions` listens and tells the binding; the two rows never call
    // each other across the shell boundary.
    expect(ctx.mmtAgentBinding.deviceFocus('home')).toBe('pwa-1')
  }, 120_000)

  it('gives every face a view_ tool whose call navigates the originating device', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    const handle = await ctx.mmtAppAgents.getOrResume('home')

    // Home's launcher declares no params, and before Stage 6 the synthesizer
    // skipped it — leaving the model no way to put the user back on the
    // launcher. v1 synthesized one for every face.
    const viewMain = viewToolNameFor('main')
    expect(visible(host, handle.agent.ctx)).toContain(viewMain)

    const navigations: Array<Record<string, unknown>> = []
    ctx.on('moumantai/navigate/requested', (payload) => {
      navigations.push(payload as unknown as Record<string, unknown>)
    })

    // The agent has to be answering for a device before it can steer one.
    ctx.emit('moumantai/view/changed', { deviceId: 'pwa-1', scope: 'home' })
    const batch = await agentCtx.tools.execute({
      agent: handle.agent,
      calls: [
        {
          type: 'tool-call',
          id: 'call-view-1' as ToolCallId,
          name: viewMain,
          arguments: '{}',
        },
      ],
      signal: new AbortController().signal,
    })

    expect(batch.results[0]?.result.isError).toBe(false)
    expect(navigations).toEqual([{ deviceId: 'pwa-1', appId: 'home', faceId: 'main' }])
  }, 120_000)

  it('the model’s request carries exactly the agent’s own tool schemas', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { ctx } = host
    const handle = await ctx.mmtAppAgents.getOrResume('home')

    const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
    handle.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'hello' }],
        source: { kind: 'moumantai', channel: 'chat', requestId: crypto.randomUUID() },
      }),
    )
    await handle.agent.whenIdle()

    const request = ctx.mmtTestLlm.lastRequest()
    const sent = (request?.tools ?? []).map((tool) => tool.name).sort()
    expect(sent).toEqual(visible(host, handle.agent.ctx))
    expect(sent).toContain('talk_to_app')
  }, 120_000)
})

/** Every `moumantai/navigate/requested` the host raises from here on. */
function navigations(current: TestHost): Array<Record<string, unknown>> {
  const seen: Array<Record<string, unknown>> = []
  current.ctx.on('moumantai/navigate/requested', (payload) => {
    seen.push({ ...payload })
  })
  return seen
}

describe('Home’s navigate (v1 parity)', () => {
  it('the model calling it moves the device that asked', async () => {
    host = await bootTestHost()
    const { ctx } = host
    const seen = navigations(host)
    ctx.mmtTestLlm.scriptNext([
      { toolCalls: [{ name: 'navigate', arguments: JSON.stringify({ app_id: 'notes' }) }] },
      'there you go',
    ])

    await say(host, 'home', 'open my notes', { deviceId: 'phone-1' })

    expect(seen).toEqual([{ deviceId: 'phone-1', appId: 'notes' }])
  }, 120_000)

  it('a launcher tap on it moves the tapping device', async () => {
    host = await bootTestHost()
    const seen = navigations(host)

    // Exactly what the launcher's `app_row` sends once the client has
    // substituted the row's `$.appId`.
    const result = await host.ctx.mmtUiActions.invoke({
      deviceId: 'phone-1',
      appId: 'home',
      faceId: 'main',
      actionId: 'app_row',
      inputs: { app_id: 'notes' },
      clientCommandId: 'tap-1',
    })

    expect(result).toEqual({ status: 'ok', clientCommandId: 'tap-1' })
    expect(seen).toEqual([{ deviceId: 'phone-1', appId: 'notes' }])
  }, 120_000)
})

describe('which device a run acts for', () => {
  it('a turn acts for the device whose message opened it, not one that looked meanwhile', async () => {
    host = await bootTestHost()
    const { ctx } = host
    const seen = navigations(host)
    ctx.mmtTestLlm.scriptNext([
      { toolCalls: [{ name: viewToolNameFor('main') }], delayMs: 800 },
      'done',
    ])
    const handle = await ctx.mmtAppAgents.getOrResume('home')

    const turn = say(host, 'home', 'take me home', { deviceId: 'phone-1' })
    await waitFor(() => handle.agent.status === 'running')
    // A watch opens Home while the model is still thinking.
    ctx.emit('moumantai/view/changed', { deviceId: 'watch-1', scope: 'home', faceId: 'main' })
    await turn

    expect(seen).toEqual([{ deviceId: 'phone-1', appId: 'home', faceId: 'main' }])
  }, 120_000)

  it('a chat input records the device’s focus', async () => {
    host = await bootTestHost({ reply: 'hi' })
    await say(host, 'home', 'hello', { deviceId: 'phone-1' })
    expect(host.ctx.mmtAgentBinding.deviceFocus('home')).toBe('phone-1')
  }, 120_000)
})

describe('the edit agent', () => {
  it('will not compose without the drafts plane’s edit world', async () => {
    host = await bootTestHost()
    const { ctx } = host

    const error = await ctx.mmtAppAgents.getOrResume('edit:no-world').then(
      () => undefined,
      (e: unknown) => e,
    )

    // By name, not `instanceof`: the Loader imports the binding natively and
    // this file gets vitest's copy of the class.
    expect((error as Error | undefined)?.name).toBe('DraftsUnavailableError')
    expect(ctx.mmtAppAgents.peek('edit:no-world')).toBeUndefined()
    // Nothing was minted for a scope that never composed.
    expect(ctx.mmtAppAgents.conversationOf('edit:no-world')).toBe('')
  }, 120_000)

  it('sees its world’s tools and its preset’s file tools, and none of the globals an app or Home agent may keep', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    // `web_fetch` is what an `http` grant keeps; `host_shell` nothing keeps.
    const stops = ['host_shell', 'web_fetch'].map((name) =>
      agentCtx.tools.register(namedTool(name)),
    )
    const bound: string[] = []
    stubEditWorld(host, async (draftAgentCtx, draftId) => {
      bound.push(draftId)
      draftAgentCtx.tools.register(namedTool('validate_app'))
    })
    try {
      const draft = await ctx.mmtAppAgents.getOrResume('edit:d1')
      expect(bound).toEqual(['d1'])
      expect(agentCtx.agentPresets.composedPreset(draft.agent.ctx)).toBe('mmt-edit')
      // DSH's file tools come from `mmt-edit` (`read_image` because the host
      // mounts attachments); the world's own tools beside them; no global.
      expect(visible(host, draft.agent.ctx)).toEqual([
        'edit',
        'glob',
        'grep',
        'read',
        'read_image',
        'validate_app',
        'write',
      ])
      // Its session works in the directory the world names.
      expect(draft.agent.session.header.cwd).toBe(path.join(host.home, 'stub-drafts', 'd1'))

      // An app agent composed in the same boot still keeps its capability's
      // global, so the edit agent's empty allow-list is its own, not a
      // deployment that happens to have nothing to keep.
      const app = fakeActiveApp(ctx, { appId: 'cap-app', grants: ['http'] })
      const handle = await agentCtx.agents.create({
        sessionId: brandString<SessionId>(`mmt-test-${crypto.randomUUID()}`),
        setup: (appAgentCtx) => ctx.mmtAgentBinding.install(appAgentCtx, { kind: 'app', app }),
        agentOptions: ctx.agentDefaultModel.currentSelection(),
      })
      try {
        const seen = visible(host, handle.agent.ctx)
        expect(seen).toContain('web_fetch')
        expect(seen).not.toContain('host_shell')
        expect(seen).not.toContain('validate_app')
        // An app agent never sees the edit preset's file tools.
        for (const name of ['read', 'write', 'edit', 'glob', 'grep'])
          expect(seen).not.toContain(name)
        expect(handle.agent.session.header.cwd).toBeUndefined()
      } finally {
        await handle.dispose()
      }

      const home = await ctx.mmtAppAgents.getOrResume('home')
      const seen = visible(host, home.agent.ctx)
      expect(seen).toContain('talk_to_app')
      expect(seen).not.toContain('host_shell')
      expect(seen).not.toContain('web_fetch')
      for (const name of ['read', 'write', 'edit', 'glob', 'grep']) expect(seen).not.toContain(name)
      expect(home.agent.session.header.cwd).toBeUndefined()
    } finally {
      for (const stop of stops) stop()
    }
  }, 120_000)

  it('fails when mmt-edit will not mount, where an app agent falls back to Home', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    stubEditWorld(host)
    // Stand in for a broken install: the roster refuses both presets.
    const presets = agentCtx.agentPresets
    const mount = presets.mount.bind(presets)
    presets.mount = (targetCtx, id) =>
      id === 'mmt-edit' || id === 'mmt-fallback-app'
        ? Promise.reject(new Error(`preset ${id} is broken`))
        : mount(targetCtx, id)

    // `mmt-edit` ships with Moumantai: an edit agent on Home's preset would
    // have no file tools, so the open fails instead.
    const error = await ctx.mmtAppAgents.getOrResume('edit:broken').then(
      () => undefined,
      (e: unknown) => e,
    )
    expect((error as Error | undefined)?.message).toContain('preset mmt-edit is broken')
    expect(ctx.mmtAppAgents.peek('edit:broken')).toBeUndefined()

    // An app's derived preset may simply not be written yet: still a reduced
    // world rather than a chat that will not open.
    const app = fakeActiveApp(ctx, { appId: 'fallback-app' })
    const handle = await agentCtx.agents.create({
      sessionId: brandString<SessionId>(`mmt-test-${crypto.randomUUID()}`),
      setup: (targetCtx) => ctx.mmtAgentBinding.install(targetCtx, { kind: 'app', app }),
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    try {
      expect(agentCtx.agentPresets.composedPreset(handle.agent.ctx)).toBe('mmt-home')
    } finally {
      await handle.dispose()
    }
  }, 120_000)

  it('cannot call a global tool registered after it composed', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    const stops = [agentCtx.tools.register(namedTool('host_shell'))]
    stubEditWorld(host, async (draftAgentCtx) => {
      draftAgentCtx.tools.register(namedTool('validate_app'))
    })
    try {
      const draft = await ctx.mmtAppAgents.getOrResume('edit:late')
      // A plugin that loads after the agent composed: its `deny` restriction
      // never heard of this name.
      stops.push(agentCtx.tools.register(namedTool('late_shell')))

      const run = async (name: string) =>
        (
          await agentCtx.tools.execute({
            agent: draft.agent,
            calls: [
              {
                type: 'tool-call',
                id: `call-${name}` as ToolCallId,
                name,
                arguments: '{}',
              },
            ],
            signal: new AbortController().signal,
          })
        ).results[0]!.result
      expect((await run('late_shell')).isError).toBe(true)
      // Its own world still runs.
      expect((await run('validate_app')).isError).toBe(false)
    } finally {
      for (const stop of stops) stop()
    }
  }, 120_000)
})

/** System prompt text sent on the most recent request (system messages + legacy `system` slot). */
function systemTextOf(current: TestHost): string {
  const request = current.ctx.mmtTestLlm.lastRequest()
  const parts: string[] = []
  if (request?.system) parts.push(request.system)
  for (const message of request?.messages ?? []) {
    if (message.role !== 'system') continue
    for (const block of message.content) if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

/** Everything the model was sent on one request: the system slot and every text block. */
function requestText(current: TestHost): string {
  const request = current.ctx.mmtTestLlm.lastRequest()
  const parts = [systemTextOf(current)]
  for (const message of request?.messages ?? []) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    for (const block of message.content) if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

describe('an app’s preferences (v1 parity)', () => {
  it('reach the model once update_context records one, and say nothing while empty', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const app = fakeActiveApp(host.ctx, {
      appId: 'diet-log',
      spec: { context: z.object({ daily_goal: z.number() }) },
    })
    // The fake's writer is inert; this one keeps the bag the way the data
    // plane's `ActiveApp.setContext` does.
    app.setContext = async (field, value) => {
      app.context = { ...app.context, [field]: value }
    }
    const unpin = host.ctx.mmtActivator.registerPinned(app)
    try {
      await say(host, 'app:diet-log', 'hello')
      expect(requestText(host)).not.toContain('User Preferences')

      host.ctx.mmtTestLlm.scriptNext([
        {
          toolCalls: [
            {
              name: 'update_context',
              arguments: JSON.stringify({ field: 'daily_goal', value: 1800 }),
            },
          ],
        },
        'saved',
      ])
      await say(host, 'app:diet-log', 'my goal is 1800 a day')
      expect(app.context).toEqual({ daily_goal: 1800 })

      await say(host, 'app:diet-log', 'what is my goal?')
      const system = systemTextOf(host)
      expect(system).toContain('User Preferences')
      expect(system).toContain('- daily_goal: 1800')
    } finally {
      unpin()
    }
  }, 120_000)
})

describe('a tap-only tool (`invocation.model: false`)', () => {
  /** Runs once per call that reached its body. */
  let ran = 0
  const confirmWipe = defineTool({
    name: 'confirm_wipe',
    description: 'Wipe the log. Only ever a tap.',
    input: z.object({}),
    invocation: { model: false, ui: 'direct' },
    execute: async () => {
      ran += 1
      return { result: 'wiped' }
    },
  })

  function pinWipeApp(current: TestHost): () => void {
    return current.ctx.mmtActivator.registerPinned(
      fakeActiveApp(current.ctx, {
        appId: 'wipe-app',
        tools: [confirmWipe],
        faces: [
          defineFace({
            id: 'main',
            label: 'Main',
            position: 0,
            viewToolDescription: 'Show the log.',
            components: [
              create(ComponentDefSchema, {
                id: 'wipe-btn',
                component: {
                  case: 'button',
                  value: {
                    text: { value: { case: 'literal', value: 'Wipe' } },
                    action: { tool: 'confirm_wipe' },
                  },
                },
              }),
            ],
            resolve: () => ({}),
          }),
        ],
      }),
    )
  }

  it('is refused when the model names it anyway', async () => {
    host = await bootTestHost()
    ran = 0
    const unpin = pinWipeApp(host)
    try {
      host.ctx.mmtTestLlm.scriptNext([{ toolCalls: [{ name: 'confirm_wipe' }] }, 'done'])
      await say(host, 'app:wipe-app', 'wipe everything')

      // Never offered…
      const offered = (host.ctx.mmtTestLlm.requests[0]?.tools ?? []).map((tool) => tool.name)
      expect(offered).not.toContain('confirm_wipe')
      // …and a call by name never reaches the body.
      expect(ran).toBe(0)
      const results = (host.ctx.mmtTestLlm.lastRequest()?.messages ?? []).filter(
        (message) => message.role === 'tool',
      )
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ isError: true })
    } finally {
      unpin()
    }
  }, 120_000)

  it('still runs from a tap', async () => {
    host = await bootTestHost()
    ran = 0
    const unpin = pinWipeApp(host)
    try {
      const result = await host.ctx.mmtUiActions.invoke({
        deviceId: 'phone-1',
        appId: 'wipe-app',
        faceId: 'main',
        actionId: 'wipe-btn',
        inputs: {},
        clientCommandId: 'tap-wipe',
      })
      expect(result).toEqual({ status: 'ok', clientCommandId: 'tap-wipe' })
      expect(ran).toBe(1)
    } finally {
      unpin()
    }
  }, 120_000)
})

describe('per-app preset registration through AppRow', () => {
  it('registers, updates, and unregisters mmt-<appId> without races or duplicate collisions', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    const appId = 'http-app'
    const presetId = `mmt-${appId}`
    const built = await buildFixtureArtifact(host.home)
    const configFor = (grants: string[]): AppRowConfig => ({
      appId,
      package: '@moumantai-apps/test-app',
      packageDir: fixtureAppDir,
      artifact: built.url,
      artifactHash: built.artifactHash,
      dbSchemaHash: '',
      displayName: 'HTTP App',
      description: 'App with http capability.',
      icon: 'public',
      color: '#1976D2',
      grants,
      settingsVersion: 1,
      sdk: '^0.2.0',
    })

    // Mount with `http`: AppRow awaits preset activation before returning, so
    // `mmt-http-app` is immediately in the roster and usable with no wait loop.
    ctx.mmtDatabases.create(appId, path.join(fixtureAppDir, 'drizzle'))
    await ctx.mmtDatabases.close(appId)
    const rowFiber = await agentCtx.plugin(AppRow, configFor(['http']))
    expect((await agentCtx.agentPresets.list()).map((preset) => preset.id)).toContain(presetId)

    const lease1 = await ctx.mmtActivator.lease(appId, 'chat')
    try {
      const withHttp = await ctx.mmtAppAgents.getOrResume(`app:${appId}`)
      expect(agentCtx.agentPresets.composedPreset(withHttp.agent.ctx)).toBe(presetId)
      expect(visible(host, withHttp.agent.ctx)).toContain('web_fetch')
      await ctx.mmtAppAgents.reset(`app:${appId}`)
    } finally {
      lease1.release()
    }

    // Update the row (drop `http`): Cordis disposes the old preset registration
    // before re-applying, so there is no duplicate preset error and the next
    // agent sees the updated world.
    await rowFiber.update(configFor([]))
    expect((await agentCtx.agentPresets.list()).map((preset) => preset.id)).toContain(presetId)

    const lease2 = await ctx.mmtActivator.lease(appId, 'chat')
    try {
      const withoutHttp = await ctx.mmtAppAgents.getOrResume(`app:${appId}`)
      expect(agentCtx.agentPresets.composedPreset(withoutHttp.agent.ctx)).toBe(presetId)
      expect(visible(host, withoutHttp.agent.ctx)).not.toContain('web_fetch')
      await ctx.mmtAppAgents.forget(`app:${appId}`)
    } finally {
      lease2.release()
    }

    // Dispose the row: the per-app preset is removed from the registry.
    await rowFiber.dispose()
    expect((await agentCtx.agentPresets.list()).map((preset) => preset.id)).not.toContain(presetId)
  }, 180_000)
})
