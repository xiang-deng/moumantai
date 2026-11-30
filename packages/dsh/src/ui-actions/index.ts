/**
 * `mmt-ui-actions` — the device's side of an agent.
 *
 * Two things a screen does to an agent live here: it **taps** a control, and it
 * **looks** at a face. Both are the same relationship — a device asking an agent
 * for something, bounded by whatever that agent is already doing — which is why
 * one service owns them.
 *
 * A tap is not a tool call with a nicer name. It is a request that has to be
 * *placed*: against the app generation the device is actually looking at,
 * behind whatever turn the agent is already running, with the values the
 * component could supply and a way to collect the ones it could not. This
 * service is that placement, and it lives in the agent plane because every
 * mechanism it needs — the agent's command layer, its tool layer, its inbox —
 * belongs to the agent (plan §1.4; the mini-app plane must not reach here).
 *
 * The shape of one tap:
 *
 *  1. **Block** while an escalation question for this scope is unanswered — a
 *     second tap must not ask the model the same thing twice. The block lifts
 *     when the user replies, when the question's own turn fails, when the
 *     scope's conversation changes (a reset, an uninstall), or on a timeout.
 *  2. **Lease** the app (`chat`), so the artifact under the tap stays mounted.
 *  3. **Resolve** the component id to its `Action`, and the action to a tool.
 *     The component id is the ONLY accepted identity: a tool name could not
 *     tell two controls wired to one tool apart, and would mask a face
 *     registry that failed to index a component.
 *  4. **Validate** the inputs against the tool's own Zod *before* anything is
 *     logged. Missing required values end as a `missing_inputs` modal — the
 *     zero-token path — unless the component says to ask the agent instead.
 *  5. **Queue** behind the running turn (`UiActionQueue`), because
 *     `commands.execute` takes no turn lock of its own (P12).
 *  6. **Run** it as the agent's own slash command, so the log records it,
 *     inside `Agent.runMaintenance`, so no turn starts until it is done. A
 *     tool that finds only at run time that it needs more (`{ missing }`)
 *     escalates, as in v1: the tap carried everything its schema asked for.
 *
 * Every one of those steps can end the tap, and each ending is a distinct
 * `UiActionResult` variant rather than a boolean plus a message.
 *
 * Looking is cheaper: a `moumantai/view/changed` tells the binding which device
 * this agent is answering for (so a model-issued `view_<face>` has a screen to
 * steer) and leaves a one-line note for the agent's next request, so "make it
 * weekly" resolves against the face in front of the user. At most one such
 * note waits per agent: a newer view replaces it.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type MessageId } from '@deepseek-ai/dsh-llm'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { appIdToScope } from '@moumantai/protocol'
import { zodToJsonSchema } from '@moumantai/app'
import type { ToolDefinition as AppTool } from '@moumantai/app'
import type { ActiveApp, ViewChangedEvent } from '@moumantai/runtime'
import type {} from '@moumantai/runtime'
import '../message-source.ts'
import { turnStatusOf } from '../chat-projection/projection.ts'
import { settlesWithin } from '../settles-within.ts'
import { isViewToolName } from '../synthesize/index.ts'
import { parseAppToolArgs } from '../tool-adapter.ts'
import { trackMessage } from '../turn-tracker.ts'
import { commandLine } from './command-names.ts'
import {
  formatUiActionPrompt,
  PendingEscalations,
  type MissingParam,
  type PendingEscalation,
} from './escalation.ts'
import { TapLedger, TAP_LEDGER_CAPACITY } from './ledger.ts'
import { UiActionQueue, type QueueSlot } from './queue.ts'
import { Config, type UiActionConfig, type UiActionRequest, type UiActionResult } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtUiActions: MmtUiActions
  }
}

export * from './types.ts'
export * from './command-names.ts'
export { formatUiActionPrompt, PendingEscalations, UI_ACTION_PROMPT_SECTION } from './escalation.ts'
export type { MissingParam, PendingEscalation, UiActionPromptArgs } from './escalation.ts'
export { UiActionQueue, type QueueSlot } from './queue.ts'
export { TapLedger, TAP_LEDGER_CAPACITY } from './ledger.ts'
export { registerUiActionCommands, type UiCommandTarget } from './commands.ts'

/** `'view_'.length` — the prefix a synthesized face tool carries. */
const VIEW_PREFIX_LENGTH = 5

/** What the tap resolved to, before anything durable happened. */
export interface ResolvedTapAction {
  toolName: string
  /** The app tool, or `undefined` for a synthesized `view_<face>` tool. */
  tool: AppTool | undefined
  /** The component's `ask_agent` text, when it declares one. */
  askAgentText?: string
}

/**
 * Component id → `Action` → tool.
 *
 * The face registry of the LEASED generation is the authority, and it indexes
 * components by id. Component id is the ONLY tap identity — every client sends
 * one — so an `action_id` that names no component on this face resolves to
 * nothing rather than being retried as a tool name, which could not tell two
 * controls wired to one tool apart and would hide a face registry that failed
 * to index a component.
 *
 * Pure, so a tap that never reaches an agent — a draft preview's, which runs
 * against its shadow instance — resolves by exactly the same rule.
 *
 * @param app - the leased generation's registries.
 * @param faceId - the face the component is on.
 * @param actionId - the tapped component's id.
 * @returns the resolved tool, or `undefined` when the tap names nothing tappable.
 */
export function resolveTapAction(
  app: Pick<ActiveApp, 'faceRegistry' | 'toolRegistry'>,
  faceId: string,
  actionId: string,
): ResolvedTapAction | undefined {
  const action = app.faceRegistry.actionFor(faceId, actionId)
  if (action === undefined) return undefined
  const toolName = action.tool
  const tool = app.toolRegistry.get(toolName)
  if (tool) {
    if (tool.invocation.ui !== 'direct') return undefined
    return {
      toolName,
      tool,
      ...(action.askAgent ? { askAgentText: action.askAgent } : {}),
    }
  }
  // A synthesized `view_<faceId>` tool lives on the agent's layer, not in the
  // app's registry; it is tappable for every face the artifact declares —
  // a tab or chip that navigates to a paramless face is the common case.
  if (isViewToolName(toolName)) {
    const target = app.faceRegistry.get(toolName.slice(VIEW_PREFIX_LENGTH))
    if (target) {
      return {
        toolName,
        tool: undefined,
        ...(action.askAgent ? { askAgentText: action.askAgent } : {}),
      }
    }
  }
  return undefined
}

export class MmtUiActions extends Service {
  static inject = ['mmtActivator', 'mmtAppAgents', 'mmtAgentBinding', 'commands', 'timer']
  static Config = Config

  private readonly config: UiActionConfig
  private readonly queue: UiActionQueue
  private readonly pending = new PendingEscalations()
  private readonly taps = new TapLedger(TAP_LEDGER_CAPACITY)
  /** The last `[viewing]` note each agent was given. */
  private readonly viewNotes = new WeakMap<Agent, { id: MessageId; text: string }>()

  constructor(ctx: Context, config?: Partial<UiActionConfig>) {
    super(ctx, 'mmtUiActions')
    // Cordis has already validated a ROW's config through `static Config`; the
    // parse stays for the programmatic construction the unit tests use, where
    // `{ queueDepth: 1 }` must still come back with every other default.
    this.config = Config.parse(config ?? {})
    this.queue = new UiActionQueue(this.config.queueDepth)
    ctx.effect(() => ctx.on('moumantai/app/updating', ({ appId }) => this.onAppUpdating(appId)))
    ctx.effect(() => ctx.on('moumantai/view/changed', (payload) => this.onViewChanged(payload)))
    // ONE disposer, and it is ordered. A tap in flight is a command already
    // written to the agent's log and a tool already touching the app's
    // database: dropping the escalation state first and walking away would
    // unload this service — and the agent under it — mid-write. Awaiting the
    // queue makes the teardown quiescent, which is the same contract the data
    // plane's `track`/`settle` pair gives the database.
    ctx.effect(() => async () => {
      await this.queue.drain()
      this.pending.clearAll()
      this.taps.clearAll()
    })
  }

  /**
   * An app generation is about to be replaced. Waiting taps targeted the old
   * artifact, so they are refused (`busy`, safe to retry against the new one);
   * the one already running has committed and is awaited.
   */
  private async onAppUpdating(appId: string): Promise<void> {
    const scope = appIdToScope(appId)
    this.pending.clear(scope)
    // The remembered outcomes belong to the OLD generation. Keeping them would
    // answer a retry against the new artifact with the old artifact's result.
    this.taps.clear(scope)
    await this.queue.cancelApp(appId)
  }

  /**
   * A device changed what it is looking at.
   *
   * Two effects, both cheap: the binding learns which screen this scope's agent
   * is answering for — a `view_<face>` call the MODEL makes has no device of its
   * own — and the agent gets a queued note so the next request knows what the
   * user can see. `inject` never wakes the driver, so this costs nothing until
   * the user says something.
   *
   * One note per agent at most: a note the agent was already given is not
   * given again, and one still waiting in the inbox is replaced by the newer
   * view rather than joined by it — the model needs where the user IS, not
   * every screen they passed through.
   */
  private onViewChanged(payload: ViewChangedEvent): void {
    const { deviceId, scope, faceId } = payload
    this.ctx.mmtAgentBinding.noteDeviceFocus(scope, deviceId)
    if (!faceId) return
    const handle = this.ctx.mmtAppAgents.peek(scope)
    if (!handle) return
    const params =
      payload.params && Object.keys(payload.params).length > 0
        ? ` ${JSON.stringify(payload.params)}`
        : ''
    const text = `[viewing] The user is looking at the "${faceId}" face${params}.`
    const { agent } = handle
    const last = this.viewNotes.get(agent)
    if (last?.text === text) return
    const note = createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'moumantai',
        // Its own channel: the chat projection folds only what a person said,
        // and a `[viewing]` note is the host talking to the model.
        channel: 'view',
        requestId: `view:${deviceId}:${faceId}`,
        deviceId,
      },
    })
    this.viewNotes.set(agent, { id: note.id, text })
    if (last === undefined || !agent.inbox.replace(last.id, note)) agent.inject(note)
  }

  /** Drop the unanswered escalation question for a scope (the user replied). */
  clearEscalation(scope: string): void {
    this.pending.clear(scope)
  }

  /**
   * The scope's unanswered question — only while the scope is still in the
   * conversation it was asked in. A reset rebinds the scope and an uninstall
   * unbinds it; either way the question belongs to a conversation that is
   * over, and blocking on it would wedge the new one for half an hour.
   */
  private question(scope: string): PendingEscalation | undefined {
    const entry = this.pending.get(scope)
    if (entry === undefined) return undefined
    const current = this.ctx.mmtAppAgents.conversationOf(scope)
    if (entry.conversation === undefined || entry.conversation === current) return entry
    this.pending.clear(scope)
    return undefined
  }

  /**
   * Run one tap. Never throws: every ending is a `UiActionResult`.
   *
   * Idempotent in `clientCommandId`: the same id delivered again gets the
   * first call's answer and does not run the tool twice. See `./ledger.ts` for
   * which outcomes are remembered.
   */
  invoke(request: UiActionRequest): Promise<UiActionResult> {
    const scope = appIdToScope(request.appId)
    return this.taps.once(scope, request.clientCommandId, () => this.runTap(scope, request))
  }

  private async runTap(scope: string, request: UiActionRequest): Promise<UiActionResult> {
    const { clientCommandId } = request

    if (this.question(scope)) return { status: 'escalated', clientCommandId }

    let lease
    try {
      lease = await this.ctx.mmtActivator.lease(request.appId, 'chat')
    } catch (error) {
      return this.error(clientCommandId, messageOf(error))
    }
    try {
      const app = lease.app
      // `!== undefined`, not truthiness: a client that states a build is
      // checked against it, and a client that states none is not. Truthiness
      // conflated "no claim" with "claimed zero" and let the guard lapse.
      if (request.appBuild !== undefined && request.appBuild !== app.generation) {
        return this.error(clientCommandId, 'stale app_build; reload the app and try again')
      }

      const resolved = resolveTapAction(app, request.faceId, request.actionId)
      if (!resolved) return this.error(clientCommandId, `unknown action "${request.actionId}"`)

      const askAgent = request.askAgent === true || resolved.askAgentText !== undefined
      const gate = this.preValidate(resolved, request, askAgent)
      if (gate) return gate

      const queued = this.queue.run(scope, request.appId, (slot) =>
        this.dispatch(scope, resolved, request, slot),
      )
      if (!queued) return { status: 'busy', clientCommandId }
      return await queued
    } catch (error) {
      // `invoke` above documents "never throws", and the shell depends on it:
      // a rejection answers the device with no frame at all and its tap bubble
      // hangs forever. Anything that throws past the lease — `getOrResume` in
      // `dispatch` is the reachable one — ends as a `UiActionResult` too.
      return this.error(clientCommandId, messageOf(error))
    } finally {
      lease.release()
    }
  }

  // -------------------------------------------------------------------------
  // Validation — before anything is written
  // -------------------------------------------------------------------------

  /**
   * Check the tap's inputs against the author's schema. Returns the terminal
   * result when the tap cannot proceed, or `undefined` to continue.
   */
  private preValidate(
    resolved: ResolvedTapAction,
    request: UiActionRequest,
    askAgent: boolean,
  ): UiActionResult | undefined {
    if (!resolved.tool) return undefined
    const parsed = parseAppToolArgs(resolved.tool, request.inputs)
    if (parsed.ok) return undefined
    if (askAgent) {
      const missing = describeParams(resolved.tool, parsed.missingRequired)
      return this.escalate(request, resolved.toolName, missing)
    }
    const fields = parsed.missingRequired.length > 0 ? parsed.missingRequired : parsed.violations
    return {
      status: 'missing_inputs',
      clientCommandId: request.clientCommandId,
      fields,
      jsonSchema: JSON.stringify(zodToJsonSchema(resolved.tool.input)),
    }
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  /**
   * Run the tap as the agent's own command, once it reaches the head of the
   * queue and the agent is idle.
   *
   * The three outcomes of `commands.execute` are all distinct (P12) and none of
   * them writes a second `command/done`: a thrown handler already logged one.
   */
  private async dispatch(
    scope: string,
    resolved: ResolvedTapAction,
    request: UiActionRequest,
    slot: QueueSlot,
  ): Promise<UiActionResult> {
    const { clientCommandId } = request
    if (slot.cancelled) return { status: 'busy', clientCommandId }

    const handle = await this.ctx.mmtAppAgents.getOrResume(scope)

    // Serialize behind a running turn. DSH would happily interleave the two
    // command events into the open turn's log region; v1's semantics are that
    // a tap waits, and only gives up after a bounded wait.
    await settlesWithin(this.ctx, handle.agent.whenIdle(), this.config.maxWaitMs)
    if (slot.cancelled) return { status: 'busy', clientCommandId }
    if (request.signal?.aborted) return { status: 'busy', clientCommandId }

    // Every tappable tool the binding registered has a command; a tool without
    // one (Home's own `list_apps`, which the adapter skips) cannot run as a tap.
    const commandName = this.ctx.mmtAgentBinding.commandNameFor(scope, resolved.toolName)
    if (commandName === undefined) {
      return this.error(clientCommandId, `"${resolved.toolName}" is not available on this app`)
    }
    const line = commandLine(commandName, request.inputs)

    // The command runs as the agent's maintenance task (DSH's `/compact` runs
    // the same way): it claims the idle phase, so a chat message that arrives
    // meanwhile waits in the inbox and its turn opens only once the tap is
    // done, and `cancel()` — a reset, an update — aborts the tap's signal.
    // The claim throws synchronously when a turn (one that outlasted the wait,
    // or started just after it) or other maintenance owns the agent: busy.
    // The binding holds the tap's device for the tool run from here — not from
    // before the wait, when another screen's view change could still move it.
    const run: { signal?: AbortSignal } = {}
    let held
    try {
      held = handle.agent.runMaintenance((owned) => {
        const signal = request.signal ? AbortSignal.any([owned, request.signal]) : owned
        run.signal = signal
        return this.ctx.mmtAgentBinding.runTap(scope, request.deviceId, () =>
          this.ctx.commands.execute(handle.agent, line, [], signal),
        )
      })
    } catch {
      return { status: 'busy', clientCommandId }
    }
    let tap
    try {
      tap = await held
    } catch (error) {
      if (run.signal?.aborted) return { status: 'busy', clientCommandId }
      return this.error(clientCommandId, messageOf(error))
    }
    if (tap.missing !== undefined && resolved.tool !== undefined) {
      return this.escalate(request, resolved.toolName, describeParams(resolved.tool, tap.missing))
    }
    const execution = tap.value
    if (execution === undefined) {
      return this.error(clientCommandId, `"${resolved.toolName}" is not available on this app`)
    }
    if (execution.result.kind === 'error') {
      return this.error(clientCommandId, execution.result.text)
    }
    return { status: 'ok', clientCommandId }
  }

  // -------------------------------------------------------------------------
  // Escalation
  // -------------------------------------------------------------------------

  /**
   * Turn the tap into a chat question on the app's own agent.
   *
   * The device gets `escalated` at once so it can refocus chat; the model's
   * question arrives on the chat surface through the projection like any
   * other assistant message. The follow-up itself is sent in the background.
   */
  private escalate(
    request: UiActionRequest,
    toolName: string,
    missing: readonly MissingParam[],
  ): UiActionResult {
    const { clientCommandId } = request
    const scope = appIdToScope(request.appId)
    // Check-and-set in one synchronous step: of two taps that both got past
    // `runTap`'s check, the first asks and the second joins its question.
    if (this.question(scope)) return { status: 'escalated', clientCommandId }
    const entry = this.pending.start(
      scope,
      clientCommandId,
      this.config.pendingEscalationMs,
      (fn, ms) => this.ctx.timeout(fn, ms),
    )
    const prompt = formatUiActionPrompt({
      faceId: request.faceId,
      toolName,
      missing,
      provided: request.inputs,
    })
    const ask = async (): Promise<void> => {
      const handle = await this.ctx.mmtAppAgents.getOrResume(scope)
      // The conversation the question is asked in, once opening has settled
      // which one that is: a never-bound scope gets its first one here.
      entry.conversation = this.ctx.mmtAppAgents.conversationOf(scope)
      const message = createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: {
          kind: 'moumantai',
          channel: 'ui-action',
          requestId: clientCommandId,
          deviceId: request.deviceId,
          uiAction: {
            appId: request.appId,
            faceId: request.faceId,
            actionId: request.actionId,
            clientCommandId,
          },
        },
      })
      this.liftUnlessAsked(handle, message.id, scope, entry)
      handle.agent.followup(message)
    }
    ask().catch((error: unknown) => {
      // Nothing was asked, so nothing should be blocked.
      if (this.pending.get(scope) === entry) this.pending.clear(scope)
      this.ctx.logger.warn('ui-action escalation failed for %s: %s', scope, messageOf(error))
    })
    return { status: 'escalated', clientCommandId }
  }

  /**
   * Lift the block when the question's own turn does not complete, or has not
   * ended within `escalationTimeoutMs`.
   *
   * A turn that failed or was cancelled asked nothing, and a wedged model must
   * not hold the re-tap block for half an hour (v1's 60 s safety timeout), so
   * either way the next tap can ask again. Matched by message identity, then by
   * that message's turn; guarded on identity too, because a newer question on
   * the scope is not this one's to clear.
   */
  private liftUnlessAsked(
    handle: AgentHandle,
    messageId: MessageId,
    scope: string,
    entry: PendingEscalation,
  ): void {
    const lift = (): void => {
      if (this.pending.get(scope) === entry) this.pending.clear(scope)
    }
    const stopTimer = this.ctx.timeout(lift, this.config.escalationTimeoutMs)
    // An agent disposed first leaves the block to the timer — or to the reset
    // or update that disposed it, which lift it themselves.
    void trackMessage(handle.agent.ctx, (message) => message.id === messageId).ended.then(
      (reason) => {
        if (reason === undefined) return
        stopTimer()
        if (turnStatusOf(reason) !== 'completed') lift()
      },
    )
  }

  private error(clientCommandId: string, message: string): UiActionResult {
    return { status: 'error', clientCommandId, message }
  }
}

/** The parameters an escalation line should name, typed from the tool's schema. */
function describeParams(tool: AppTool, names: readonly string[]): MissingParam[] {
  const schema = zodToJsonSchema(tool.input) as {
    properties?: Record<string, { type?: string; description?: string }>
  }
  return names.map((name) => {
    const property = schema.properties?.[name]
    return {
      name,
      type: property?.type ?? 'string',
      ...(property?.description ? { description: property.description } : {}),
    }
  })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default MmtUiActions
