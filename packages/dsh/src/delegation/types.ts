/**
 * The published delegation contract — the exact shape Home's `talk_to_app`
 * calls and the exact shape it gets back.
 *
 * Kept in its own module so the agent binding can `import type` it without
 * pulling the service (delegation injects `mmtAppAgents`, which injects
 * `mmtAgentBinding`: a value edge from the binding back to delegation would
 * close a cycle and neither fiber would activate).
 */

/** One delegated turn, addressed by the app id and correlated to Home's own turn. */
export interface DelegationRequest {
  /** Wire app id (kebab-case) of the app to ask. */
  appId: string
  /** The request, in the user's own terms. */
  text: string
  /**
   * Identity Moumantai stamps on the followup and correlates the claim by. Home
   * uses its tool `callId`, which is unique within its own turn.
   */
  requestId: string
  /** Home's session id, recorded on the app-side message as `delegatedFrom`. */
  homeSessionId: string
  /** Home's message (or tool call) id, recorded as `delegatedFrom`. */
  homeMessageId: string
  /** Home's own tool-execution signal; aborting it discards the delegated turn. */
  signal?: AbortSignal
  /** Override the configured wait for the app to claim the message. */
  claimTimeoutMs?: number
  /** Override the configured wait for the delegated turn to end. */
  turnTimeoutMs?: number
}

/** The delegated turn ran and produced a reply. */
export interface DelegationCompleted {
  discarded?: false
  appId: string
  /** The app agent's session id. */
  sessionId: string
  /** The turn number inside that session. */
  turn: number
  /** The assistant text produced by that turn, newest last. */
  summary: string
  /** Ids of the assistant messages the summary was built from. */
  messageIds: string[]
}

/**
 * The turn never produced an answer for Home. `reason` says why:
 * - `aborted` — Home's own turn was cancelled.
 * - `claim-timeout` — the app never picked the message up.
 * - `turn-timeout` — the app picked it up but did not finish in time.
 * - `failed` — the app's turn ended without completing (a model error, a
 *   cancel from elsewhere, a restart).
 * `cancelled` reports whether Moumantai stopped the app's work because nobody
 * is waiting for it any more: the queued message pulled back out of its inbox,
 * or its running turn cancelled once claimed. It is `false` when the call was
 * aborted before anything was sent, and on `failed`, a turn that ended on its
 * own.
 */
export interface DelegationDiscarded {
  discarded: true
  appId: string
  reason: 'aborted' | 'claim-timeout' | 'turn-timeout' | 'failed'
  cancelled: boolean
}

/** What `delegate()` resolves with. It never rejects on a discarded turn. */
export type DelegationOutcome = DelegationCompleted | DelegationDiscarded

/**
 * The service surface Home's `talk_to_app` programs against.
 *
 * ```ts
 * const outcome = await ctx.mmtDelegation.delegate({
 *   appId, text, requestId, homeSessionId, homeMessageId, signal,
 * })
 * ```
 */
export interface DelegationApi {
  delegate(request: DelegationRequest): Promise<DelegationOutcome>
}
