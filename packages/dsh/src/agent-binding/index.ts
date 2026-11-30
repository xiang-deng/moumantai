/**
 * `mmt-agent-binding` — composing one agent's world.
 *
 * Every Moumantai agent is created or resumed with a `setup(agentCtx)` callback,
 * and this service is that callback. Everything the agent can see, say or do is
 * registered here, on the agent's own scope, in an order that is not
 * negotiable:
 *
 *  1. **Mount the preset first.** `tools.restrict` validates names against what
 *     the scope inherits *at call time*, so a preset mounted afterwards would
 *     read as unknown (P7). Mounting also has to be asserted rather than
 *     assumed: `dsh-agent-presets` only logs a warning for an agent that joined
 *     none (P1), so a missed mount would silently produce an agent with an
 *     empty world.
 *  2. **Register the world**: the app's tools through the adapter, the
 *     synthesized `view_<face>` and `update_context` tools, one slash command
 *     per tappable tool, the app's skill text, and its live context.
 *  3. **Restrict last**, from the inherited surface snapshotted in step 1.
 *
 * Home is the same shape with a different world: its directory section is a
 * *live* provider (re-read on every assembly, so an app installed a minute ago
 * shows up without recreating the agent), and its `talk_to_app` runs a
 * delegated turn on another app's agent.
 *
 * A draft's edit agent is the same shape again, but its world is not an app's:
 * `packages/drafts` pushes it in (`registerEditWorld`). It keeps exactly the
 * file tools its `mmt-edit` preset composes — DSH's own, which the world's
 * guard confines to the draft — beside the world's build and review tools, and
 * no global at all.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { appIdToScope } from '@moumantai/protocol'
import { presetIdFor } from '@moumantai/runtime'
import type { ActiveApp, BindingTarget } from '@moumantai/runtime'
import type { DelegationApi } from '../delegation/types.ts'
import '../message-source.ts'
import { registerAppTools, type ToolContextSource } from '../tool-adapter.ts'
import { originForCallId, type ToolOrigin } from '../tool-origin.ts'
import {
  synthesizeUpdateContextTool,
  synthesizeViewTool,
  viewToolNameFor,
  type FaceViewPort,
} from '../synthesize/index.ts'
import {
  registerUiActionCommands,
  UI_ACTION_PROMPT_SECTION,
  CommandNameMap,
  type UiCommandTarget,
} from '../ui-actions/index.ts'
import { capabilityFacades } from './deps.ts'
import { capabilityToolNames, computeRestriction } from './restrict.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtAgentBinding: AgentBinding
  }
}

/** The preset every Home agent joins, and the fallback for a missing one. */
export const HOME_PRESET = 'mmt-home'

/** The preset every draft's edit agent joins. */
const EDIT_PRESET = 'mmt-edit'

/**
 * A draft agent's world, implemented by `packages/drafts`.
 *
 * Declared here so the binding can compose an edit agent without importing the
 * drafts plane: the dependency points drafts → dsh, and the drafts service
 * publishes its implementation through `registerEditWorld`.
 */
export interface EditWorld {
  /**
   * Register everything the edit agent for `draftId` can see and do — tools,
   * prompt sections, guards, listeners — on `agentCtx`'s own layer, as Cordis
   * effects so they unwind with the agent. Runs after the `mmt-edit` preset is
   * mounted and before the restriction that removes every global.
   */
  bind(agentCtx: Context, draftId: string): Promise<void>
  /**
   * The directory the edit agent for `draftId` works in. It becomes the
   * session's `cwd`, which DSH's file tools resolve relative paths against and
   * fence writes to.
   */
  dir(draftId: string): string
  /**
   * The agent plane started the draft's conversation over on its own — a
   * stored session that works outside `dir(draftId)` cannot be resumed — so
   * whatever the world counts per conversation starts over too.
   */
  restarted(draftId: string): Promise<void>
}

/** Section orders. Moumantai's own band, above the harness's tool guidance. */
const ORDER = { skill: 100, faces: 110, uiAction: 120, directory: 130, context: 200 } as const

/**
 * Home's agent-world tools. `list_apps` is declared in Home's app spec too, but
 * the agent plane owns the implementation — delegation and the directory are
 * not things a mini-app plane spec can reach — so the adapter skips these
 * names, and ONE implementation answers each. Home's `navigate` is not here:
 * the spec's tool IS the implementation (it raises
 * `moumantai/navigate/requested`), and it reaches the model and the launcher
 * tap through the adapter like any app tool.
 */
const HOME_AGENT_TOOLS = new Set(['talk_to_app', 'list_apps'])

/** Per-agent state the binding keeps for the life of one composed agent. */
interface BoundScope {
  commands: CommandNameMap
  /** The device whose message opened the current turn, captured at its claim. */
  turnDevice?: string
  /** The tap whose command is running now; the UI-action queue runs one per scope. */
  tap?: TapRun
}

/** One tap's command, from the binding's side. */
interface TapRun {
  deviceId: string
  /** What the tapped tool answered `{ missing }` with, if it did. */
  missing?: readonly string[]
}

export class AgentBinding extends Service {
  static inject = ['mmtDirectory', 'mmtActivator', 'mmtFaces', 'agentPresets']

  private readonly bound = new Map<string, BoundScope>()
  /**
   * Which device each scope is being watched on.
   *
   * Keyed by scope rather than by agent on purpose: a screen is looking at an
   * app before its agent exists, and it is still looking at it after that agent
   * is evicted, so the fact outlives any one composition. One string per
   * installed app.
   */
  private readonly deviceByScope = new Map<string, string>()

  /**
   * The delegation runtime, pushed in by `DelegationRuntime` itself.
   *
   * It cannot be an `inject`: delegation injects `mmtAppAgents`, which injects
   * this service, so a pull edge from here would close a cycle and neither
   * fiber would activate. Inverting the direction — the provider registers
   * itself from its own `ctx.effect` — keeps the dependency acyclic AND keeps it
   * tracked, which an untyped `ctx.get` back-edge did not: the registration is
   * a Cordis effect, so a delegation restart takes the reference with it.
   */
  private delegation: DelegationApi | undefined
  /** The drafts plane's edit world, pushed in the same way as `delegation`. */
  private editWorld: EditWorld | undefined

  constructor(ctx: Context) {
    super(ctx, 'mmtAgentBinding')
  }

  // -------------------------------------------------------------------------
  // Public surface used by the UI-action runtime
  // -------------------------------------------------------------------------

  /**
   * Publish the delegation runtime for Home's `talk_to_app`.
   *
   * @param api - the live delegation service.
   * @returns a disposer that withdraws it; register it with `ctx.effect` so a
   *   restart cannot leave a dangling reference behind.
   */
  registerDelegation(api: DelegationApi): () => void {
    this.delegation = api
    return () => {
      if (this.delegation === api) this.delegation = undefined
    }
  }

  /**
   * Publish the drafts plane's edit world for `edit:<draftId>` agents.
   *
   * @param world - the live drafts implementation.
   * @returns a disposer that withdraws it; register it with `ctx.effect` so a
   *   restart cannot leave a dangling reference behind.
   */
  registerEditWorld(world: EditWorld): () => void {
    this.editWorld = world
    return () => {
      if (this.editWorld === world) this.editWorld = undefined
    }
  }

  /**
   * The directory an `edit:<draftId>` agent works in — the `cwd` its session
   * is created with.
   *
   * @throws {DraftsUnavailableError} when no edit world is registered.
   */
  editDir(draftId: string): string {
    if (!this.editWorld) throw new DraftsUnavailableError()
    return this.editWorld.dir(draftId)
  }

  /** Tell the edit world its draft's conversation was started over; see {@link EditWorld.restarted}. */
  async editRestarted(draftId: string): Promise<void> {
    await this.editWorld?.restarted(draftId)
  }

  /**
   * Record the last device that interacted with this scope.
   *
   * A tool run is device-scoped — `view_<face>` changes what one screen shows,
   * `navigate` moves one device — but the model has no device to name. A run
   * acts for the device its work came from (a tap's, or the one whose message
   * opened the turn); this is the fallback for work that names none, such as a
   * turn Home delegated.
   */
  noteDeviceFocus(scope: string, deviceId: string): void {
    this.deviceByScope.set(scope, deviceId)
  }

  /** The last device that interacted with this scope. */
  deviceFocus(scope: string): string | undefined {
    return this.deviceByScope.get(scope)
  }

  /**
   * Run one tap's command on `scope`'s agent, for `deviceId`.
   *
   * The tool the command dispatches (a `mmt-ui-` call) acts for the tapping
   * device, and a tool that answers `{ missing }` leaves its fields here for
   * the caller to escalate with. Keyed by scope, which is unambiguous because
   * the UI-action queue runs one tap per scope at a time.
   *
   * @returns what `run` returned, and the tool's missing fields if it reported any.
   */
  async runTap<T>(
    scope: string,
    deviceId: string,
    run: () => Promise<T>,
  ): Promise<{ value: T; missing?: readonly string[] }> {
    this.noteDeviceFocus(scope, deviceId)
    const bound = this.bound.get(scope)
    const tap: TapRun = { deviceId }
    if (bound) bound.tap = tap
    try {
      const value = await run()
      return { value, ...(tap.missing ? { missing: tap.missing } : {}) }
    } finally {
      if (bound?.tap === tap) delete bound.tap
    }
  }

  /** The slash command a tool was registered as for this scope's agent. */
  commandNameFor(scope: string, toolName: string): string | undefined {
    return this.bound.get(scope)?.commands.commandFor(toolName)
  }

  // -------------------------------------------------------------------------
  // setup(agentCtx)
  // -------------------------------------------------------------------------

  /** Compose one agent's world. Called from `agents.create`/`resume` setup. */
  async install(agentCtx: Context, target: BindingTarget): Promise<void> {
    const scope = scopeFor(target)
    const presetId = target.kind === 'app' ? presetIdFor(target.app.appId) : presetFor(target)
    await this.mountPreset(agentCtx, scope, presetId)

    // Snapshot the inherited surface now: own-layer registrations do not appear
    // in it, and `restrict` is validated against exactly this set.
    const inherited = agentCtx.tools.schemas(scopeOf(agentCtx)).map((schema) => schema.name)

    const bound: BoundScope = { commands: new CommandNameMap() }
    this.bound.set(scope, bound)
    // Only this composition's own entry: an agent disposed after its
    // replacement bound must not delete the replacement's command map.
    agentCtx.effect(() => () => {
      if (this.bound.get(scope) === bound) this.bound.delete(scope)
    })
    // A turn acts for the device whose message opened it, fixed at the claim:
    // a second screen looking at the app mid-turn must not become the one its
    // `view_` calls steer. The `[viewing]` notes a step also claims name no
    // work of their own. A chat input is also an interaction, so it moves the
    // scope's focus the way a tap does.
    agentCtx.on('agent/inbox/claimed', ({ message }) => {
      const { source } = message
      if (source.kind === 'moumantai' && source.channel === 'view') return
      const deviceId = source.kind === 'moumantai' ? source.deviceId : undefined
      if (deviceId !== undefined) this.noteDeviceFocus(scope, deviceId)
      bound.turnDevice = deviceId ?? this.deviceFocus(scope)
    })

    let allowed: ReadonlySet<string>
    if (target.kind === 'edit') {
      const world = this.editWorld
      if (!world) throw new DraftsUnavailableError()
      await world.bind(agentCtx, target.draftId)
      // It keeps what its preset composed — `mmt-edit`'s file tools, which the
      // world's guard confines — and no global: whatever the deployment
      // registers was never meant for a draft. Derived from the live registry,
      // never a literal: the preset decides its own tool names.
      // (`run_code`, DSH's reserved PTC transport, is never restrictable, but
      // it only calls the tools the agent already has.)
      const global = new Set(agentCtx.tools.schemas().map((schema) => schema.name))
      allowed = new Set(inherited.filter((name) => !global.has(name)))
    } else {
      const app = target.kind === 'home' ? this.ctx.mmtActivator.peek('home') : target.app
      if (!app) throw new HomeNotMountedError()
      await this.bindApp(agentCtx, scope, app, bound, target.kind === 'home')
      allowed = capabilityToolNames(app.grants)
    }

    // Every registration in this method — tools, sections, commands, listeners,
    // this filter — is a Cordis effect on `agentCtx`, so all of it unwinds when
    // the agent is disposed. Nothing here needs its own disposer bookkeeping.
    const restriction = computeRestriction(inherited, allowed)
    if (restriction) agentCtx.tools.restrict(restriction)

    // The world closes here. A restriction masks names it knows, and the
    // `deny` form — every agent with no capability, every edit agent — knows
    // only what was inherited at this moment: a global tool registered later
    // (a plugin loaded after the agent composed) would be visible and callable.
    // A guard is monotonic (no later listener can allow what it denies), so
    // anything this agent was not composed with stays unreachable.
    const composed = new Set(agentCtx.tools.schemas(scopeOf(agentCtx)).map((tool) => tool.name))
    agentCtx.tools.guard((exec) =>
      composed.has(exec.name) ? undefined : `"${exec.name}" is not part of this agent's tools`,
    )
  }

  /**
   * Join the agent to its preset, and prove it joined.
   *
   * An app whose derived preset has not been written yet (a fresh install, or a
   * profile restored without `$DSH_HOME/moumantai/presets`)
   * falls back to Home's preset rather than failing the agent: a chat that
   * answers with a reduced world beats a chat that will not open. Not an edit
   * agent: `mmt-edit` ships with Moumantai, so a failure to mount it is a
   * broken install, and an edit agent on Home's preset would answer with no
   * file tools at all. That failure is the agent's.
   */
  private async mountPreset(agentCtx: Context, scope: string, presetId: string): Promise<void> {
    try {
      await this.ctx.agentPresets.mount(agentCtx, presetId)
    } catch (error) {
      if (presetId === EDIT_PRESET) throw error
      this.ctx.logger.warn(
        'agent preset "%s" is unusable (%s); falling back to "%s"',
        presetId,
        messageOf(error),
        HOME_PRESET,
      )
      await this.ctx.agentPresets.mount(agentCtx, HOME_PRESET)
    }
    // `dsh-agent-presets` only logs a warning for a preset-less agent (P1), so
    // the assertion has to be ours — here, where the mount happened.
    if (this.ctx.agentPresets.composedPreset(agentCtx) === undefined) {
      throw new PresetNotMountedError(scope)
    }
  }

  // -------------------------------------------------------------------------
  // The app's world
  // -------------------------------------------------------------------------

  private async bindApp(
    agentCtx: Context,
    scope: string,
    app: ActiveApp,
    bound: BoundScope,
    isHome: boolean,
  ): Promise<void> {
    const source = this.toolContextSource(scope, app, bound)
    const facePort = this.faceViewPort(scope, app, bound)

    // --- prompt ------------------------------------------------------------
    if (app.spec.skill) {
      agentCtx.systemPrompt.section({
        name: 'moumantai:skill',
        order: ORDER.skill,
        text: app.spec.skill,
      })
    }
    agentCtx.systemPrompt.section({
      name: 'moumantai:faces',
      order: ORDER.faces,
      text: () => faceSection(app),
    })
    agentCtx.systemPrompt.section({
      name: 'moumantai:ui-action',
      order: ORDER.uiAction,
      text: UI_ACTION_PROMPT_SECTION,
    })
    if (isHome) {
      // LIVE: re-read on every assembly, so an app installed after this agent
      // was created is visible on its very next turn.
      agentCtx.systemPrompt.section({
        name: 'moumantai:directory',
        order: ORDER.directory,
        text: () => this.directorySection(),
      })
    }
    // A live SECTION, not a `systemPrompt.context`: the kernel composes
    // `dsh-system-prompt` with `includeRuntimeContext: false`, a global
    // suppressor under which every assembly drops all contexts — so a context
    // registered here never reached the model. v1 put these in the system
    // prompt too. Re-read on every assembly, so an `update_context` is in force
    // on the next request; an empty bag renders nothing and the section drops.
    agentCtx.systemPrompt.section({
      name: 'moumantai:app-context',
      order: ORDER.context,
      text: () => preferencesSection(app.context),
    })

    // --- tools -------------------------------------------------------------
    const extras: ToolDefinition[] = []
    // Every face, not only the parameterized ones: `view_<face>` is the model's
    // only way to change what the user is looking at (v1 parity).
    for (const face of app.faceRegistry.list()) {
      extras.push(synthesizeViewTool(face, facePort))
    }
    const updateContext = synthesizeUpdateContextTool(app.spec, {
      set: (field, value) => source.setContext(field, value),
    })
    if (updateContext) extras.push(updateContext)
    if (isHome) extras.push(this.talkToAppTool(), this.listAppsTool())

    registerAppTools(agentCtx, this.ctx, app, source, extras, isHome ? HOME_AGENT_TOOLS : undefined)

    // --- model visibility ---------------------------------------------------
    const hidden = new Set(
      [...app.toolRegistry.values()]
        .filter((tool) => tool.invocation.model === false)
        .map((tool) => tool.name),
    )
    if (hidden.size > 0) hideToolsFromModel(agentCtx, hidden)

    // --- commands -----------------------------------------------------------
    await registerUiActionCommands(
      agentCtx,
      bound.commands,
      tappableTools(app, isHome ? HOME_AGENT_TOOLS : undefined),
    )
  }

  /** Where an app tool's `ToolContext` comes from. */
  private toolContextSource(scope: string, app: ActiveApp, bound: BoundScope): ToolContextSource {
    const facades = capabilityFacades(app)
    return {
      scope,
      http: facades.http,
      cacheAsset: facades.cacheAsset,
      secrets: facades.secrets,
      // `ActiveApp.setContext` is the one writer for the context bag — the
      // mini-app plane's refresh path calls the same member. The face
      // invalidation is this plane's to add: `update_context` changes what a
      // resolver reads, and it is a synthesized tool, so no
      // `moumantai/tool/executed` announces it.
      setContext: async (field, value) => {
        await app.setContext(field, value)
        this.ctx.mmtFaces.invalidate(app.appId)
      },
      deviceId: (origin) => this.actingDevice(scope, bound, origin),
      missingInputs: (fields) => {
        if (bound.tap) bound.tap.missing = fields
      },
    }
  }

  /** The device a run from `origin` acts for; see {@link ToolContextSource.deviceId}. */
  private actingDevice(scope: string, bound: BoundScope, origin: ToolOrigin): string | undefined {
    const captured = origin === 'ui' ? bound.tap?.deviceId : bound.turnDevice
    return captured ?? this.deviceFocus(scope)
  }

  /**
   * Where a `view_<face>` call lands. The face runtime owns merging, validation
   * and the refresh — the synthesized tool only carries the model's arguments.
   */
  private faceViewPort(scope: string, app: ActiveApp, bound: BoundScope): FaceViewPort {
    return {
      deviceId: (origin) => this.actingDevice(scope, bound, origin),
      write: (deviceId, faceId, params) =>
        this.ctx.mmtFaces.setParams(deviceId, app.appId, faceId, params),
      navigate: (deviceId, faceId) =>
        this.ctx.emit('moumantai/navigate/requested', { deviceId, appId: app.appId, faceId }),
    }
  }

  // -------------------------------------------------------------------------
  // Home
  // -------------------------------------------------------------------------

  private directorySection(): string {
    const apps = this.ctx.mmtDirectory.listActive()
    if (apps.length === 0) return 'No apps are installed yet.'
    const lines = apps.map((app) => `- ${app.appId}: ${app.displayName} — ${app.description}`)
    return `Installed apps:\n${lines.join('\n')}`
  }

  private talkToAppTool(): ToolDefinition {
    return {
      name: 'talk_to_app',
      description:
        'Hand a request to one installed app and wait for its answer. Use it whenever the request is about data an app owns.',
      parameters: {
        type: 'object',
        properties: {
          app_id: { type: 'string', description: 'The app id from the installed-apps list.' },
          message: { type: 'string', description: 'The request, in the user’s own terms.' },
        },
        required: ['app_id', 'message'],
        additionalProperties: false,
      },
      output: { schema: { description: 'The delegated turn’s outcome.' }, render: renderJson },
      execute: async (args, exec) => {
        const { app_id: appId, message } = args as { app_id: string; message: string }
        // Home asking Home would wait on its own inbox, which its running turn
        // cannot claim until it ends: a claim timeout, every time.
        if (appId === 'home') throw new SelfDelegationError()
        const delegation = this.delegation
        if (!delegation) throw new DelegationUnavailableError()
        const outcome = await delegation.delegate({
          appId,
          text: message,
          requestId: String(exec.callId),
          homeSessionId: String(exec.agent?.id ?? ''),
          // The tool call is the message identity Home correlates on; the
          // assistant message that requested it is not addressable from here.
          homeMessageId: String(exec.callId),
          signal: exec.signal,
        })
        return outcome as unknown as JsonValue
      },
    }
  }

  private listAppsTool(): ToolDefinition {
    return {
      name: 'list_apps',
      description: 'List the installed apps the user can open or delegate to.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              appId: { type: 'string' },
              displayName: { type: 'string' },
              description: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
        render: renderJson,
      },
      execute: async () =>
        this.ctx.mmtDirectory.listActive().map((app) => ({
          appId: app.appId,
          displayName: app.displayName,
          description: app.description,
        })),
    }
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * An agent was composed without joining an agent preset.
 *
 * `dsh-agent-presets` only `logger.warn`s about that (P1), so an agent composed
 * without a preset would have a silently empty inherited layer — and
 * `tools.restrict` would then validate its allow-list against nothing.
 *
 * A `HarnessError` with a `code`, so the agent plane's failures classify the way
 * every other DSH failure does: a caller switches on `err.code`, and a shell can
 * report it to a device instead of logging a stack. Defence in depth at the
 * current pin — `agentPresets.mount()` always binds the scope when it resolves,
 * so the reachable failure is `mount()` itself throwing (a missing or broken
 * preset), which `mountPreset` handles by falling back to Home's preset. This
 * assertion is the tripwire for that invariant changing.
 */
export class PresetNotMountedError extends HarnessError {
  constructor(readonly scope: string) {
    super(
      `agent for scope "${scope}" was composed without joining an agent preset; ` +
        'mmtAgentBinding.install must mount one (dsh-agent-presets only warns)',
      'MOUMANTAI_PRESET_NOT_MOUNTED',
    )
    this.name = 'PresetNotMountedError'
  }
}

/** Home's data plane is not mounted, so there is no Home world to compose. */
export class HomeNotMountedError extends HarnessError {
  constructor() {
    super(
      'home is not mounted; the launcher app must be active before its agent opens',
      'MOUMANTAI_HOME_NOT_MOUNTED',
    )
    this.name = 'HomeNotMountedError'
  }
}

/** `talk_to_app` without the delegation runtime composed. */
export class DelegationUnavailableError extends HarnessError {
  constructor() {
    super('delegation is not available in this deployment', 'MOUMANTAI_DELEGATION_UNAVAILABLE')
    this.name = 'DelegationUnavailableError'
  }
}

/** `talk_to_app` naming Home itself. */
export class SelfDelegationError extends HarnessError {
  constructor() {
    super(
      'talk_to_app delegates to an installed app, not to home itself',
      'MOUMANTAI_SELF_DELEGATION',
    )
    this.name = 'SelfDelegationError'
  }
}

/** An `edit:` agent without the drafts plane's edit world registered. */
export class DraftsUnavailableError extends HarnessError {
  constructor() {
    super('drafts are not available in this deployment', 'MOUMANTAI_DRAFTS_UNAVAILABLE')
    this.name = 'DraftsUnavailableError'
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The chat scope string a binding target belongs to. */
export function scopeFor(target: BindingTarget): string {
  if (target.kind === 'home') return 'home'
  if (target.kind === 'edit') return `edit:${target.draftId}`
  return appIdToScope(target.app.appId)
}

function presetFor(target: BindingTarget): string {
  return target.kind === 'edit' ? EDIT_PRESET : HOME_PRESET
}

/**
 * The app's persisted preferences, for the prompt — v1's "User Preferences"
 * block (`formatUserPreferencesBlock`), one line per field.
 */
function preferencesSection(context: Readonly<Record<string, unknown>> | undefined): string {
  const entries = Object.entries(context ?? {})
  if (entries.length === 0) return ''
  return [
    '## User Preferences',
    "Persisted preferences for this app. Use them as defaults when the user doesn't specify; call `update_context` to change them.",
    ...entries.map(([name, value]) => `- ${name}: ${JSON.stringify(value)}`),
  ].join('\n')
}

/** The faces the model may steer, listed for the prompt. */
function faceSection(app: ActiveApp): string {
  const faces = app.faceRegistry.list()
  if (faces.length === 0) return ''
  const lines = faces.map((face) => `- ${face.id} (${viewToolNameFor(face.id)}): ${face.label}`)
  return `Faces you can steer:\n${lines.join('\n')}`
}

/**
 * Keep tools callable from taps while withholding them from the model.
 *
 * `invocation: { model: false }` means "tappable, not callable": a tap
 * dispatches through the same registry the model calls, so the tool has to BE
 * registered. For own-layer app tools, `adaptAppTool` attaches a conditional
 * `when` predicate backed by `withTapToolSet`, so the model's `schemas()` omits
 * them while taps activate them during dispatch. For inherited global tools
 * (when any appear in `hidden`), `tools.restrict({ deny })` hides them from the
 * model's schemas.
 *
 * Not offering a tool is not the same as refusing it: a model can still name
 * one it was never shown (from its training, an older turn, a `run_code`
 * sub-dispatch). So this helper also registers a `tools.guard` that denies
 * every call whose id does not carry the tap `mmt-ui-` prefix (`tool-origin.ts`).
 *
 * @param agentCtx - the agent's scope; the restriction and guard are scope-filtered to it.
 * @param hidden - tool names to withhold from model calls.
 * @returns one disposer for both registrations.
 */
export function hideToolsFromModel(agentCtx: Context, hidden: ReadonlySet<string>): () => void {
  const globals = new Set(agentCtx.tools.schemas().map((tool) => tool.name))
  const denyGlobals = [...hidden].filter((name) => globals.has(name))
  const offRestrict =
    denyGlobals.length > 0 ? agentCtx.tools.restrict({ deny: denyGlobals }) : undefined
  const offGuard = agentCtx.tools.guard((exec) =>
    hidden.has(exec.name) && originForCallId(String(exec.callId)) !== 'ui'
      ? `"${exec.name}" can only be run from the app's own controls`
      : undefined,
  )
  return () => {
    offRestrict?.()
    offGuard()
  }
}

/**
 * Every tool a device may tap: `ui: 'direct'` app tools plus the view tools.
 * `skip` is the set the adapter did not register, so a command can never name a
 * tool that is not there.
 */
function tappableTools(app: ActiveApp, skip: ReadonlySet<string> = new Set()): UiCommandTarget[] {
  const targets: UiCommandTarget[] = []
  for (const tool of app.toolRegistry.values()) {
    if (tool.invocation.ui !== 'direct' || skip.has(tool.name)) continue
    targets.push({ toolName: tool.name, description: tool.description })
  }
  for (const face of app.faceRegistry.list()) {
    targets.push({
      toolName: viewToolNameFor(face.id),
      description: `Change the ${face.label} view.`,
    })
  }
  return targets
}

function renderJson(_args: unknown, value: JsonValue) {
  return [{ type: 'text' as const, text: JSON.stringify(value) }]
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default AgentBinding
