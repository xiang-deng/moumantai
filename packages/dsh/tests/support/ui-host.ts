/**
 * A real UI-action world: real `ToolRuntime`, real `CommandRuntime`, real
 * `MmtUiActions` — and a fake agent.
 *
 * Everything a tap actually touches is the pinned DSH implementation: the tool
 * registry that validates and dispatches, the command registry that writes
 * `command/run` / `command/done`, and the FIFO in `MmtUiActions` itself. Only
 * the neighbours a tap merely *addresses* are stubbed — the activator that hands
 * over a leased app, the agent registry that hands over a handle, and the
 * binding that remembers a device — because none of them decide anything about
 * the tap's outcome.
 *
 * The fake agent is the interesting stub: `commands.execute` appends straight to
 * `agent.session`, so the durable record a tap leaves is observable here, and
 * `status` / `whenIdle()` are driven by the test so the "queued behind a running
 * turn" cases are deterministic rather than timing-dependent.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import TimerService from '@deepseek-ai/cordis-plugin-timer'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ActiveApp, LeaseKind } from '@moumantai/runtime'
import { CommandNameMap } from '../../src/ui-actions/command-names.ts'
import { registerUiActionCommands } from '../../src/ui-actions/commands.ts'
import { MmtUiActions } from '../../src/ui-actions/index.ts'
import { registerAppTools, type ToolContextSource } from '../../src/tool-adapter.ts'
import { fakeToolSource } from './host.ts'

/** One durable session event a tap left behind. */
export type LoggedEvent = [type: string, data: Record<string, unknown>]

/**
 * An agent with a session log and a turn state the test drives.
 *
 * `whenIdle()` is the promise `MmtUiActions` races against its bounded wait,
 * and `runMaintenance` is what it runs the command under — refused while a
 * turn (`status: 'running'`) or another task owns the agent, as DSH's is — so a
 * test can hold a turn open for exactly as long as it wants.
 */
export class FakeAgent {
  readonly id = 'session-1'
  status: 'idle' | 'running' = 'idle'
  readonly events: LoggedEvent[] = []
  readonly followups: UserMessage[] = []
  readonly injected: UserMessage[] = []
  /** The agent's own scope, set once the harness has created it. */
  ctx!: Context
  private waiters: Array<() => void> = []
  /** The maintenance task holding the agent, and its signal's controller. */
  private task: { done: Promise<unknown>; abort: AbortController } | undefined

  readonly session = {
    append: (type: string, data: Record<string, unknown>) => {
      this.events.push([type, data])
    },
  }

  /** Open a turn: `whenIdle()` now blocks until {@link goIdle}. */
  goRunning(): void {
    this.status = 'running'
  }

  /** Close the turn and release everything waiting on it. */
  goIdle(): void {
    this.status = 'idle'
    const waiters = this.waiters
    this.waiters = []
    for (const resolve of waiters) resolve()
  }

  whenIdle(): Promise<void> {
    const task = this.task
    if (task) return task.done.then(() => this.whenIdle())
    if (this.status === 'idle') return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.status === 'running' || this.task) throw new Error('agent already has active work')
    const abort = new AbortController()
    const run = (async () => {
      try {
        return await job(abort.signal)
      } finally {
        this.task = undefined
      }
    })()
    this.task = { done: run.then(noop, noop), abort }
    return run
  }

  followup(message: UserMessage): void {
    this.followups.push(message)
  }

  inject(message: UserMessage): void {
    this.injected.push(message)
  }

  cancel(): void {
    this.task?.abort.abort({ kind: 'user' })
  }

  /** Every `command/*` record, in order. */
  commandEvents(): LoggedEvent[] {
    return this.events.filter(([type]) => type.startsWith('command/'))
  }
}

function noop(): void {}

/** The activator, reduced to handing out a lease on one already-open app. */
class StubActivator extends Service {
  leases = 0
  released = 0
  /** Set to make `lease()` reject the way an uninstalled app does. */
  failure: Error | undefined

  constructor(
    ctx: Context,
    private readonly app: ActiveApp,
  ) {
    super(ctx, 'mmtActivator')
  }

  async lease(appId: string, kind: LeaseKind) {
    if (this.failure) throw this.failure
    this.leases += 1
    let held = true
    return {
      appId,
      scope: `app:${appId}`,
      kind,
      app: this.app,
      release: () => {
        if (!held) return
        held = false
        this.released += 1
      },
    }
  }

  peek(): ActiveApp {
    return this.app
  }
}

/** The agent registry, reduced to one always-available handle. */
class StubAppAgents extends Service {
  resumes = 0
  /** Set to make `getOrResume()` reject the way an unopenable agent does. */
  failure: Error | undefined
  /** What `conversationOf` answers; a test changes it to stand for a reset. */
  conversation = 'conv-1'

  constructor(
    ctx: Context,
    private readonly handle: AgentHandle,
  ) {
    super(ctx, 'mmtAppAgents')
  }

  peek(): AgentHandle {
    return this.handle
  }

  async getOrResume(): Promise<AgentHandle> {
    if (this.failure) throw this.failure
    this.resumes += 1
    return this.handle
  }

  conversationOf(): string {
    return this.conversation
  }
}

/** The binding, reduced to the device memory, the tap in flight and the command-name map. */
class StubAgentBinding extends Service {
  deviceByScope = new Map<string, string>()
  /** The tap whose command is running, as `AgentBinding.runTap` keeps it. */
  tap: { deviceId: string; missing?: readonly string[] } | undefined

  constructor(
    ctx: Context,
    private readonly names: CommandNameMap,
  ) {
    super(ctx, 'mmtAgentBinding')
  }

  noteDeviceFocus(scope: string, deviceId: string): void {
    this.deviceByScope.set(scope, deviceId)
  }

  deviceFocus(scope: string): string | undefined {
    return this.deviceByScope.get(scope)
  }

  async runTap<T>(
    scope: string,
    deviceId: string,
    run: () => Promise<T>,
  ): Promise<{ value: T; missing?: readonly string[] }> {
    this.noteDeviceFocus(scope, deviceId)
    const tap: { deviceId: string; missing?: readonly string[] } = { deviceId }
    this.tap = tap
    try {
      const value = await run()
      return { value, ...(tap.missing ? { missing: tap.missing } : {}) }
    } finally {
      this.tap = undefined
    }
  }

  commandNameFor(_scope: string, toolName: string): string | undefined {
    return this.names.commandFor(toolName)
  }
}

/** A booted UI-action world. */
export interface UiHost {
  ctx: Context
  agentCtx: Context
  agent: FakeAgent
  uiActions: MmtUiActions
  names: CommandNameMap
  activator: StubActivator
  appAgents: StubAppAgents
  binding: StubAgentBinding
  /**
   * A SECOND `MmtUiActions` on its own child fiber, for tests about teardown.
   *
   * The service registers `mmtUiActions` on the context it is constructed with,
   * and a key can only be claimed once per fiber, so `host.uiActions` cannot be
   * unloaded without unloading the tool and command registries it dispatches
   * through — which is not the real shutdown order (`mmt-ui-actions` unloads
   * ABOVE the kernel rows) and turns a drain assertion into a teardown race.
   * `ctx.isolate('mmtUiActions')` gives the child its own slot for the key, so
   * the second registration is legal and disposing the child unloads only it.
   *
   * @returns the child's service and a disposer for its fiber alone.
   */
  mountChild(): Promise<{ service: MmtUiActions; dispose: () => Promise<void> }>
}

/** What {@link withUiHost} lets a test vary. */
export interface UiHostOptions {
  app: ActiveApp
  /** Row config for `MmtUiActions`. */
  config?: Record<string, unknown>
  /** Extra tool definitions to register beside the app's (synthesized ones). */
  extras?: Parameters<typeof registerAppTools>[4]
  /** Extra tappable tools to give a command, as `tappableTools` would. */
  commands?: ReadonlyArray<{ toolName: string; description: string }>
  /** Overrides for the tool context the app's tools receive. */
  source?: Partial<ToolContextSource>
}

/**
 * Boot the world, register the app exactly as `AgentBinding.install` would, and
 * hand it to `body`.
 */
export async function withUiHost(
  options: UiHostOptions,
  body: (host: UiHost) => Promise<void>,
): Promise<void> {
  const root = new Context()
  await root.plugin(TimerService)
  await root.plugin(SystemPrompt, {})
  await root.plugin(ToolRuntime, {})
  await root.plugin(NativeToolExecutor)
  await root.plugin(CommandRuntime)

  let failure: unknown
  await root.inject(['tools', 'commands', 'timer'], async (ctx) => {
    const agent = new FakeAgent()
    const handle: AgentHandle = { agent: agent as unknown as Agent, dispose: async () => {} }
    const names = new CommandNameMap()
    const activator = new StubActivator(ctx, options.app)
    const appAgents = new StubAppAgents(ctx, handle)
    const binding = new StubAgentBinding(ctx, names)
    const uiActions = new MmtUiActions(ctx, options.config ?? {})

    const scope = createScope(ctx, agent as unknown as Agent)
    agent.ctx = scope.ctx
    const source = fakeToolSource({
      scope: `app:${options.app.appId}`,
      deviceId: (origin) =>
        (origin === 'ui' ? binding.tap?.deviceId : undefined) ??
        binding.deviceFocus(`app:${options.app.appId}`),
      missingInputs: (fields) => {
        if (binding.tap) binding.tap.missing = fields
      },
      ...options.source,
    }) as ToolContextSource
    registerAppTools(scope.ctx, ctx, options.app, source, options.extras)
    await registerUiActionCommands(scope.ctx, names, [
      ...[...options.app.toolRegistry.values()]
        .filter((tool) => tool.invocation.ui === 'direct')
        .map((tool) => ({ toolName: tool.name, description: tool.description })),
      ...(options.commands ?? []),
    ])

    const mountChild = async (): Promise<{
      service: MmtUiActions
      dispose: () => Promise<void>
    }> => {
      let service: MmtUiActions | undefined
      // No `inject` list: this harness constructs its stub services directly
      // rather than through `ctx.plugin`, so they are reachable as context
      // properties (all the service uses) but not through the injection gate.
      const fiber = ctx.isolate('mmtUiActions').plugin({
        name: 'mmt-ui-actions-child',
        apply(child: Context) {
          service = new MmtUiActions(child, options.config ?? {})
        },
      })
      await fiber.await()
      if (!service) throw new Error(`child ui-actions fiber never applied (state ${fiber.state})`)
      return { service, dispose: () => fiber.dispose() }
    }

    try {
      await body({
        ctx,
        agentCtx: scope.ctx,
        agent,
        uiActions,
        names,
        activator,
        appAgents,
        binding,
        mountChild,
      })
    } catch (error) {
      failure = error
    } finally {
      await scope.dispose()
    }
  })
  await root.fiber.dispose()
  if (failure) throw failure
}
