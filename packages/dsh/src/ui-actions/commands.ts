/**
 * Registering one slash command per tappable tool, inside `setup(agentCtx)`.
 *
 * A tap is a durable fact, not a side effect: routing it through
 * `dsh-commands` writes `command/run` + `command/done` into the same session
 * log the conversation lives in, so the chat surface can show "you tapped Add"
 * beside the model's own turns and a restart replays both.
 *
 * Two pins from P12 shape this file:
 *  - `agentCtx.commands` is NOT reachable — the agent context inherits
 *    `dsh-agent-loop`'s dependency API, which does not inject `commands`.
 *    Registration goes through `agentCtx.inject(['commands'], …)`.
 *  - `commands.execute` does not stop a handler when the caller aborts, so the
 *    handler checks `invocation.signal` itself before it dispatches.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-commands'
import { withTapToolSet } from '../tool-adapter.ts'
import { mintUiCallId } from '../tool-origin.ts'
import { CommandNameMap, parseCommandInputs } from './command-names.ts'

/** One tappable tool, as the binding hands it over. */
export interface UiCommandTarget {
  toolName: string
  description: string
}

/**
 * Register one command per target on the agent's own command layer.
 *
 * @param agentCtx - the unpublished agent scope from `setup`.
 * @param names - the agent's tool↔command map; mutated with the assignments.
 * @param targets - every `ui: 'direct'` tool plus the synthesized view tools.
 * @returns after the injected child fiber has settled, so the commands exist
 *   before the agent is published.
 */
export async function registerUiActionCommands(
  agentCtx: Context,
  names: CommandNameMap,
  targets: readonly UiCommandTarget[],
): Promise<void> {
  if (targets.length === 0) return
  await agentCtx.inject(['commands'], (ctx) => {
    for (const target of targets) {
      const name = names.assign(target.toolName)
      ctx.effect(() =>
        ctx.commands.register({
          name,
          description: target.description,
          // The tap payload IS the audit record of what the user asked for
          // (plan §1.3, README privacy note), so it stays in `command/run`.
          recordInput: true,
          handler: (invocation) => runTapCommand(agentCtx, target.toolName, invocation),
        }),
      )
    }
  })
}

/** The body every tap command shares. Exported for the unit test. */
export async function runTapCommand(
  agentCtx: Context,
  toolName: string,
  invocation: {
    rawInput: string
    agent: Parameters<Context['tools']['execute']>[0]['agent']
    signal: AbortSignal
  },
): Promise<CommandResult> {
  if (invocation.signal.aborted) {
    return { kind: 'error', text: `${toolName} was cancelled before it ran` }
  }
  let inputs: Record<string, unknown>
  try {
    inputs = parseCommandInputs(invocation.rawInput)
  } catch (error) {
    return {
      kind: 'error',
      text: `${toolName} received an unreadable payload: ${messageOf(error)}`,
    }
  }
  const batch = await withTapToolSet(agentCtx, invocation.agent, invocation.signal, (toolSet) =>
    agentCtx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: mintUiCallId(),
          name: toolName,
          arguments: JSON.stringify(inputs),
        },
      ],
      ...(invocation.agent ? { agent: invocation.agent } : {}),
      ...(toolSet ? { toolSet } : {}),
      signal: invocation.signal,
    }),
  )
  const outcome = batch.results[0]?.result
  if (!outcome) return { kind: 'error', text: `${toolName} produced no result` }
  if (outcome.isError) return { kind: 'error', text: outcome.error.message }
  return { kind: 'success', text: `${toolName} ran` }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
