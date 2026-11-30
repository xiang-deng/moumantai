/**
 * Accepted chat requests — "has this message already reached a turn?".
 *
 * The durable fact is the claim: the moment an agent pulls a `chat` message out
 * of its inbox (`agent/inbox/claimed`), its `source.requestId` is recorded in
 * the control domain's `command_receipts` table, so a device resending the same
 * id — after a reconnect, or after a restart — is answered rather than run
 * twice. Only the `chat` channel is recorded: it is the only one whose ids the
 * shell asks about. A message still in the inbox has no row; the shell's
 * in-flight set covers that stretch.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ControlDomainHandle } from '@moumantai/runtime'
import '../message-source.ts'

/** How long an accepted request id is kept before the sweep drops it. */
export const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000

/** The Moumantai request id a message carries, when it carries one. */
export function requestIdOf(message: UserMessage): string | undefined {
  const source = message.source
  return source.kind === 'moumantai' ? source.requestId : undefined
}

/**
 * The accepted-request record for every live agent.
 *
 * Owned by `mmt-app-agents` rather than by the shell: the claim is seen on the
 * agent's own context, where `agent/inbox/claimed` is scope-filtered to one
 * agent, and the shell must not have to know that.
 */
export class Receipts {
  constructor(
    private readonly ctx: Context,
    private readonly control: ControlDomainHandle,
    private readonly ttlMs: number = RECEIPT_TTL_MS,
  ) {}

  /** Whether an agent has claimed a chat message with this request id. */
  has(requestId: string): boolean {
    return this.control.table('command_receipts').get(requestId) !== undefined
  }

  /**
   * Record every chat message this agent claims, until `agentCtx` unwinds.
   *
   * @param agentCtx - the agent's own context (`handle.agent.ctx`).
   * @returns the disposer that stops recording.
   */
  attach(agentCtx: Context): () => void {
    return agentCtx.on('agent/inbox/claimed', ({ message }) => {
      const { source } = message
      if (source.kind !== 'moumantai' || source.channel !== 'chat') return
      // Fire-and-forget: a failed write must never become an unhandled
      // rejection, and one racing host shutdown (the control domain closes
      // under a turn that is still settling) is expected, not a defect.
      void this.control
        .table('command_receipts')
        .put(source.requestId, { createdAt: Date.now() })
        .catch((error: unknown) => {
          if ((error as { code?: string } | null)?.code === 'closed') return
          this.ctx.logger.warn('receipt %s not written: %s', source.requestId, String(error))
        })
    })
  }

  /**
   * Drop request ids older than the TTL.
   * @returns how many rows were removed.
   */
  async sweep(now = Date.now()): Promise<number> {
    const table = this.control.table('command_receipts')
    const stale: string[] = []
    for (const [key, value] of table.entries()) {
      if (now - value.createdAt >= this.ttlMs) stale.push(key)
    }
    for (const key of stale) await table.delete(key)
    return stale.length
  }
}
