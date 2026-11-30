/**
 * One message, followed from an agent's inbox to the end of the turn that
 * claims it.
 *
 * `agent/inbox/claimed` reports the exact message the loop pulled out of the
 * inbox and the turn it opened, and that turn's `turn/end` carries the same
 * `data.turn` — so the correlation is the message's own identity, never
 * "whatever turn ended next", which two devices talking to one scope break.
 *
 * Both promises always settle: with `undefined` when the agent is disposed
 * first (its inbox, and the message in it, go with it) or the caller stops
 * following. Every listener is removed by then, so a long-lived agent never
 * accumulates one per message.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { TurnEndReason } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent'

/** What {@link trackMessage} hands back. */
export interface TrackedMessage {
  /** The turn that claimed the message; `undefined` if following ended first. */
  readonly claimed: Promise<number | undefined>
  /** How that turn ended; `undefined` if following ended first. */
  readonly ended: Promise<TurnEndReason | undefined>
  /** Stop following: what has not settled settles `undefined`. Idempotent. */
  stop(): void
}

/**
 * Follow the first message `match` accepts out of the agent's inbox.
 *
 * @param agentCtx - the agent's own context (`handle.agent.ctx`); its
 *   `agent/inbox/claimed` and `session/event` dispatch is scope-filtered to it.
 * @param match - which claimed message is the one being followed.
 * @returns the claim and the turn end, plus a way to stop early.
 */
export function trackMessage(
  agentCtx: Context,
  match: (message: UserMessage) => boolean,
): TrackedMessage {
  let claim!: (turn: number | undefined) => void
  let end!: (reason: TurnEndReason | undefined) => void
  const claimed = new Promise<number | undefined>((resolve) => (claim = resolve))
  const ended = new Promise<TurnEndReason | undefined>((resolve) => (end = resolve))
  let offTurn: (() => void) | undefined
  let offDisposed: () => unknown = () => undefined
  let stopped = false
  const stop = (byDisposal = false): void => {
    if (stopped) return
    stopped = true
    offClaimed()
    offTurn?.()
    if (!byDisposal) void offDisposed()
    claim(undefined)
    end(undefined)
  }
  const offClaimed = agentCtx.on('agent/inbox/claimed', ({ message, turn }) => {
    if (!match(message)) return
    offClaimed()
    claim(turn)
    offTurn = agentCtx.on('session/event', (_session, event) => {
      if (event.type !== 'turn/end' || event.data.turn !== turn) return
      end(event.data.reason)
      stop()
    })
  })
  try {
    offDisposed = agentCtx.effect(() => () => stop(true), 'mmt:track-message')
  } catch {
    // Disposed already: its inbox, the message in it, went with it.
    stop(true)
  }
  return { claimed, ended, stop: () => stop() }
}
