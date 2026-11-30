/**
 * The smallest real DSH tool world a unit test can hold.
 *
 * `ToolRuntime` + `SystemPrompt` on a bare Cordis `Context`, plus one
 * `dsh-scope` scope standing in for an agent. That is enough to exercise
 * everything the agent plane does to the registry — register, restrict,
 * execute — against the pinned implementation rather than a mock of it, and it
 * boots in milliseconds because no loader, session or model is involved.
 *
 * A scope key is any object (`ScopeKey`), and `tools.execute({ agent })` only
 * ever uses it for identity, so the same object doubles as the `agent` a
 * command handler would receive.
 */
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Fiber } from '@deepseek-ai/cordis'
import { createInflight, FaceRegistry } from '@moumantai/runtime'
import type { ActiveApp, Inflight } from '@moumantai/runtime'
import type { AppSpec, FaceDefinition, ToolDefinition as AppTool } from '@moumantai/app'
import { withTapToolSet } from '../../src/tool-adapter.ts'
import { originForCallId } from '../../src/tool-origin.ts'

/** One booted tool world. */
export interface ToolHost {
  /** Root context; `ctx.tools` is injected. */
  ctx: Context
  /** The agent-scoped context registrations go through in `setup`. */
  agentCtx: Context
  /** The scope key, usable as `tools.execute({ agent })`. */
  agent: Agent
  /** Names the scope currently sees. */
  visible(): string[]
  /** Run one tool as the scope's agent. */
  run(name: string, args: unknown, callId?: string): Promise<ToolExecutionResult>
  dispose(): Promise<void>
}

/**
 * Boot a tool world and hand it to `body`, disposing it afterwards.
 *
 * @param body - the test body; it receives the booted host.
 */
export async function withToolHost(body: (host: ToolHost) => Promise<void>): Promise<void> {
  const root = new Context()
  await root.plugin(SystemPrompt, {})
  await root.plugin(ToolRuntime, {})
  await root.plugin(NativeToolExecutor)
  let failure: unknown
  await root.inject(['tools', 'systemPrompt'], async (ctx) => {
    const key = {} as Agent
    const scope = createScope(ctx, key)
    const host: ToolHost = {
      ctx,
      agentCtx: scope.ctx,
      agent: key,
      visible: () =>
        ctx.tools
          .schemas(key)
          .map((schema) => schema.name)
          .sort(),
      run: async (name, args, callId = `call-${name}`) => {
        const signal = new AbortController().signal
        const exec = (toolSet?: Parameters<Context['tools']['execute']>[0]['toolSet']) =>
          ctx.tools.execute({
            calls: [
              {
                type: 'tool-call',
                id: callId as ToolCallId,
                name,
                arguments: JSON.stringify(args ?? {}),
              },
            ],
            agent: key,
            ...(toolSet ? { toolSet } : {}),
            signal,
          })
        const batch =
          originForCallId(callId) === 'ui'
            ? await withTapToolSet(scope.ctx, key, signal, exec)
            : await exec()
        return batch.results[0]!.result
      },
      dispose: () => scope.dispose(),
    }
    try {
      await body(host)
    } catch (error) {
      failure = error
    }
  })
  await root.fiber.dispose()
  if (failure) throw failure
}

/** Everything `fakeActiveApp` lets a test vary. */
export interface FakeAppOptions {
  appId?: string
  tools?: readonly AppTool[]
  faces?: readonly FaceDefinition[]
  context?: Record<string, unknown>
  settings?: Record<string, unknown>
  grants?: readonly string[]
  spec?: Partial<AppSpec>
  /** Pass one in to observe what `track` is holding open, or to drain it. */
  inflight?: Inflight
}

/**
 * An `ActiveApp` with no data plane behind it.
 *
 * The agent plane reads an `ActiveApp` and never mounts one, so a unit test can
 * hand it the same record the data plane would build. Anything the test does
 * not name is inert rather than absent, so a tool that reaches for `db` fails
 * loudly instead of reading `undefined`.
 */
export function fakeActiveApp(ctx: Context, options: FakeAppOptions = {}): ActiveApp {
  const tools = options.tools ?? []
  const faces = options.faces ?? []
  const inflight = options.inflight ?? createInflight()
  const faceRegistry = new FaceRegistry()
  for (const face of faces) faceRegistry.register(face, { skipValidation: true })
  const spec: AppSpec = {
    tools: [...tools],
    faces: [...faces],
    ...options.spec,
  }
  return {
    appId: options.appId ?? 'test-app',
    spec,
    fiber: ctx.fiber as Fiber,
    db: undefined,
    kv: {
      get: () => undefined,
      put: async () => {},
      update: async () => {},
      delete: async () => {},
    },
    settings: options.settings ?? {},
    context: options.context ?? {},
    grants: options.grants ?? [],
    capabilities: {
      kv: {
        get: () => undefined,
        put: async () => {},
        update: async () => {},
        delete: async () => {},
      },
      // Every facade is present and refuses when ungranted, so a test that
      // reaches one it did not grant reads the same error production does.
      http: {
        fetch: async () => {
          throw new Error('CAPABILITY_DENIED: http')
        },
      },
      cacheAsset: async () => {
        throw new Error('CAPABILITY_DENIED: assets')
      },
      secrets: {
        get(name: string): string {
          throw new Error(`no secret "${name}" in this test`)
        },
        names: [],
      },
      grants: new Set(options.grants ?? []),
      has: (capability) => (options.grants ?? []).includes(capability),
      dispose: () => {},
    },
    artifactHash: 'test-hash',
    generation: 1,
    toolRegistry: new Map(tools.map((tool) => [tool.name, tool])),
    faceRegistry,
    refreshTasks: [],
    lastUsedAt: Date.now(),
    // The real tracker, not a pass-through: a test that disposes an app while a
    // tool is in flight should see the same settle-then-close ordering the data
    // plane gives production. `inflight.settle()` is reachable through the
    // returned handle for exactly that.
    track: (promise) => inflight.track(promise),
    setContext: async () => {},
  }
}

/** A `ToolContextSource` whose facades all fail loudly unless a test overrides them. */
export function fakeToolSource(
  overrides: Partial<import('@moumantai/dsh').ToolContextSource> = {},
) {
  return {
    scope: 'app:test-app',
    secrets: {
      get(name: string): string {
        throw new Error(`no secret "${name}" in this test`)
      },
    },
    setContext: async () => {},
    deviceId: () => undefined,
    ...overrides,
  }
}
