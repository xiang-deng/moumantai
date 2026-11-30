/**
 * How one request's turn ended, read from a session log.
 *
 * Structural, because this package does not import the agent plane: any
 * `{ snapshotEvents() }` — an `Agent.session` — will do.
 */

/** A turn ending, as the chat projection names it. */
export type TurnEnding = 'completed' | 'failed' | 'aborted'

/** The slice of a DSH `Session` the reader needs. */
export interface SessionLog {
  snapshotEvents(): readonly { type: string; data: unknown }[]
}

/**
 * How the turn that ran the message carrying `requestId` ended, or
 * `undefined` while it has not (or the message never entered a step).
 *
 * The message's `user/message` event belongs to the latest `turn/start`
 * before it; that turn's `turn/end` reason maps as the chat fold maps it.
 */
export function turnEndingOf(
  session: SessionLog | undefined,
  requestId: string,
): TurnEnding | undefined {
  if (session === undefined) return undefined
  let current: number | undefined
  let claimed: number | undefined
  for (const { type, data } of session.snapshotEvents()) {
    if (type === 'turn/start') current = (data as { turn: number }).turn
    else if (type === 'user/message' && claimed === undefined) {
      const source = (data as { source?: { kind?: string; requestId?: string } }).source
      if (source?.kind === 'moumantai' && source.requestId === requestId) claimed = current
    } else if (type === 'turn/end' && claimed !== undefined) {
      const { turn, reason } = data as { turn: number; reason: { kind: string } }
      if (turn !== claimed) continue
      if (reason.kind === 'completed' || reason.kind === 'max-tokens') return 'completed'
      if (['aborted', 'interrupted', 'blocked'].includes(reason.kind)) return 'aborted'
      return 'failed'
    }
  }
  return undefined
}
