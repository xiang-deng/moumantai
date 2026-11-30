/**
 * `mmtDelegation` — Home asks an app, synchronously, and gets that turn's answer.
 *
 * Not the DSH subagent seam: a subagent provider cannot adopt the app's already
 * bound Session, and continuable children need `sessionQuery`, which Moumantai
 * forbids (P2, plan §1.5). So this is a Moumantai service built on two DSH
 * facts:
 *
 *  - the delegated message is followed by its own identity from its claim to
 *    the end of THAT turn (`trackMessage`), never "whatever turn ended next";
 *  - `agent.inbox.remove(messageId)` pulls an unclaimed followup back out, so an
 *    abort before the claim leaves no orphan turn behind.
 *
 * Both waits are bounded: a wedged app agent must not hold Home's turn open.
 * And the app's turn is Home's: when Home stops waiting for it — its own turn
 * aborted, or the wait timed out — that turn is cancelled, and a turn that ends
 * without completing is reported as a failure, never as an empty answer.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { appIdToScope } from '@moumantai/protocol'
import type {} from '@moumantai/runtime'
import '../message-source.ts'
import { turnStatusOf } from '../chat-projection/projection.ts'
import { settlesWithin } from '../settles-within.ts'
import { trackMessage } from '../turn-tracker.ts'
import type {
  DelegationApi,
  DelegationCompleted,
  DelegationDiscarded,
  DelegationOutcome,
  DelegationRequest,
} from './types.ts'

export type {
  DelegationApi,
  DelegationCompleted,
  DelegationDiscarded,
  DelegationOutcome,
  DelegationRequest,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtDelegation: DelegationRuntime
  }
}

const ConfigSchema = z
  .object({
    /** How long to wait for the app agent to claim the delegated message. */
    claimTimeoutMs: z.number().int().positive().default(30_000),
    /** How long to wait for the claimed turn to end. */
    turnTimeoutMs: z.number().int().positive().default(120_000),
    /** Upper bound on the summary handed back to Home. */
    maxSummaryChars: z.number().int().positive().default(4_000),
  })
  // A row with no `config:` block hands Cordis `undefined`; the whole schema
  // must therefore accept it and fall back to its own defaults.
  .prefault({})

/** Row config for `@moumantai/dsh/delegation`. */
export type DelegationConfig = z.infer<typeof ConfigSchema>

export class DelegationRuntime extends Service implements DelegationApi {
  // `mmtAgentBinding` is a hard dependency in the PUSH direction: this service
  // publishes itself to the binding for Home's `talk_to_app`. The binding must
  // never inject back — it is what `mmtAppAgents` injects, and that would close
  // a cycle — so the edge is declared here, once, and stays acyclic:
  // delegation → app-agents → agent-binding.
  static inject = ['timer', 'mmtActivator', 'mmtAppAgents', 'mmtAgentBinding']
  static Config = ConfigSchema

  private readonly config: DelegationConfig

  constructor(ctx: Context, config?: Partial<DelegationConfig>) {
    super(ctx, 'mmtDelegation')
    this.config = ConfigSchema.parse(config ?? {})
    ctx.effect(() => ctx.mmtAgentBinding.registerDelegation(this), 'mmtDelegation:publish')
  }

  /**
   * Run one delegated turn against `appId` and return its answer.
   * @param request - the app, the text, and Home's correlation identity.
   * @returns the turn's summary, or a discarded outcome with its reason.
   */
  async delegate(request: DelegationRequest): Promise<DelegationOutcome> {
    return this.run(request)
  }

  private async run(request: DelegationRequest): Promise<DelegationOutcome> {
    const { appId, signal } = request
    // Home's turn is already gone: never open a lease or wake an app for work
    // whose answer nobody is waiting for. Read through a local so a later
    // `signal.aborted` check is not narrowed away — the flag flips at runtime.
    const abortedBeforeSend = signal?.aborted === true
    if (abortedBeforeSend) return this.discarded(appId, 'aborted', false)
    const scope = appIdToScope(appId)
    const lease = await this.ctx.mmtActivator.lease(appId, 'delegate')
    try {
      const handle = await this.ctx.mmtAppAgents.getOrResume(scope)
      const message = createUserMessage({
        content: [{ type: 'text', text: request.text }],
        source: {
          kind: 'moumantai',
          channel: 'relay',
          requestId: request.requestId,
          delegatedFrom: { sessionId: request.homeSessionId, messageId: request.homeMessageId },
        },
      })

      const tracked = trackMessage(handle.agent.ctx, (claimed) => claimed.id === message.id)
      handle.agent.followup(message)
      try {
        const claimTimeoutMs = request.claimTimeoutMs ?? this.config.claimTimeoutMs
        const turn = (await settlesWithin(this.ctx, tracked.claimed, claimTimeoutMs, signal))
          ? await tracked.claimed
          : undefined
        if (turn === undefined) {
          // Not claimed as far as this wait saw: pull the message back out so no
          // turn opens for it — or, when the claim landed in the same instant,
          // stop the turn that did.
          if (!handle.agent.inbox.remove(message.id)) this.cancelTurn(handle)
          return this.discarded(appId, isAborted(signal) ? 'aborted' : 'claim-timeout', true)
        }

        const turnTimeoutMs = request.turnTimeoutMs ?? this.config.turnTimeoutMs
        const ended = (await settlesWithin(this.ctx, tracked.ended, turnTimeoutMs, signal))
          ? await tracked.ended
          : undefined
        if (ended === undefined) {
          this.cancelTurn(handle)
          return this.discarded(appId, isAborted(signal) ? 'aborted' : 'turn-timeout', true)
        }
        if (turnStatusOf(ended) !== 'completed') return this.discarded(appId, 'failed', false)
        return this.summarize(appId, handle, turn)
      } finally {
        tracked.stop()
      }
    } finally {
      lease.release()
    }
  }

  /**
   * Cancel the delegated turn nobody is waiting for any more. Its end has not
   * been seen, so it is the turn running; the inbox — other devices' messages
   * queued behind it — stays.
   */
  private cancelTurn(handle: AgentHandle): void {
    handle.agent.cancel({ kind: 'user' }, { keepInbox: true })
  }

  private discarded(
    appId: string,
    reason: DelegationDiscarded['reason'],
    cancelled: boolean,
  ): DelegationDiscarded {
    return { discarded: true, appId, reason, cancelled }
  }

  /** The assistant text produced by exactly one turn of the app's session. */
  private summarize(appId: string, handle: AgentHandle, turn: number): DelegationCompleted {
    const texts: string[] = []
    const messageIds: string[] = []
    for (const event of handle.agent.session.snapshotEvents()) {
      if (event.type !== 'assistant/message' || event.data.turn !== turn) continue
      const text = event.data.message.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
      if (text === '') continue
      texts.push(text)
      messageIds.push(String(event.data.message.id))
    }
    return {
      appId,
      sessionId: String(handle.agent.id),
      turn,
      summary: texts.join('\n').slice(-this.config.maxSummaryChars),
      messageIds,
    }
  }
}

/** `signal.aborted`, read so TypeScript cannot narrow the mutable flag away. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && Boolean(signal.aborted)
}

export const Config = ConfigSchema
export default DelegationRuntime
