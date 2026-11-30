/**
 * Turning a tap that cannot run into a chat question.
 *
 * A tap whose tool needs values the component did not carry has two endings.
 * The default is the **modal**: `missing_inputs` with the tool's JSON Schema,
 * answered on the device, costing no tokens. The other is **escalation**: when
 * the component declares `Action.ask_agent`, or the user chooses "ask", the tap
 * becomes a follow-up turn on the app's own agent, carrying the `[ui_action]`
 * context line v1 used verbatim — the model reads it, asks one short question,
 * and the user's typed answer lands in the same session, so the next turn calls
 * the tool with real values.
 *
 * While that question is unanswered every further tap on the scope short-
 * circuits to `escalated` instead of asking again. Two timeouts bound it, both
 * v1's: 60 s for the turn itself and 30 min for the unanswered question. The
 * user's reply lifts it, and so does a question turn that fails or a scope that
 * has moved to another conversation.
 */

/** One parameter as the escalation line describes it. */
export interface MissingParam {
  name: string
  type: string
  description?: string
}

export interface UiActionPromptArgs {
  faceId: string
  toolName: string
  missing: readonly MissingParam[]
  provided: Record<string, unknown>
}

/**
 * The synthetic user-role line an escalation turn runs on.
 *
 * Format is v1's, byte for byte, because it is also what the system prompt
 * teaches the model to recognize:
 *
 *   `[ui_action] face=<faceId> tool=<toolName> missing=[<name>:<type> "<desc>", …] provided=<json>`
 */
export function formatUiActionPrompt(args: UiActionPromptArgs): string {
  const missingSpec = args.missing
    .map(
      (param) => `${param.name}:${param.type}${param.description ? ` "${param.description}"` : ''}`,
    )
    .join(', ')
  let providedJson = '{}'
  try {
    providedJson = JSON.stringify(args.provided ?? {})
  } catch {
    providedJson = '{}'
  }
  return `[ui_action] face=${args.faceId} tool=${args.toolName} missing=[${missingSpec}] provided=${providedJson}`
}

/** The system-prompt rule that makes the line above actionable. */
export const UI_ACTION_PROMPT_SECTION = [
  'When you receive a user message that begins with "[ui_action]":',
  '- The format is "[ui_action] face=<id> tool=<name> missing=[<param>:<type> \\"<desc>\\", ...] provided=<json>".',
  '- The user tapped a control that needs values it could not supply. Ask ONE short,',
  '  natural question for the missing fields. Do not call the tool yet, and never',
  '  echo the [ui_action] line. Be concise — this is a chat-style prompt, not a form.',
  '- On the next user message, call the named tool with the values from `provided`',
  '  plus the answer.',
].join('\n')

/** One unanswered escalation question. */
export interface PendingEscalation {
  scope: string
  clientCommandId: string
  startedAt: number
  /**
   * The conversation the question was asked in (`mmtAppAgents.conversationOf`),
   * set once the agent is open; the block holds only while the scope is in it.
   */
  conversation?: string
}

/**
 * The unanswered questions, keyed by chat scope.
 *
 * In memory on purpose: a host restart drops the block, and a re-tap then costs
 * one extra question — while the durable session log still carries the
 * `[ui_action]` line, so a typed answer resolves correctly either way.
 */
export class PendingEscalations {
  private readonly pending = new Map<string, PendingEscalation>()
  /** Each entry's expiry disposer, as the host's timer seam returned it. */
  private readonly timers = new Map<string, () => void>()

  /** The unanswered question on a scope, if any. */
  get(scope: string): PendingEscalation | undefined {
    return this.pending.get(scope)
  }

  /**
   * Register a question and arm its expiry.
   *
   * @param setTimer - the host's timer seam (`ctx.setTimeout`), so a test and
   *   the shell both control expiry the same way.
   */
  start(
    scope: string,
    clientCommandId: string,
    ttlMs: number,
    setTimer: (fn: () => void, ms: number) => () => void,
  ): PendingEscalation {
    this.clear(scope)
    const entry: PendingEscalation = { scope, clientCommandId, startedAt: Date.now() }
    this.pending.set(scope, entry)
    this.timers.set(
      scope,
      setTimer(() => this.clear(scope), ttlMs),
    )
    return entry
  }

  /**
   * Drop a scope's question and disarm its expiry.
   * @returns the cleared entry, or `null` when there was none.
   */
  clear(scope: string): PendingEscalation | null {
    const entry = this.pending.get(scope) ?? null
    this.timers.get(scope)?.()
    this.timers.delete(scope)
    this.pending.delete(scope)
    return entry
  }

  /** Drop everything; the service disposer calls this. */
  clearAll(): void {
    for (const scope of [...this.pending.keys()]) this.clear(scope)
  }
}
