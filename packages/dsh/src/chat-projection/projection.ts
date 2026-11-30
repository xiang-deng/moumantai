/**
 * The `moumantaiChat` projection unit — the durable half of Moumantai's chat.
 *
 * `ctx.sessionProjections` drives `apply` over every committed session event and
 * owns the watermark cache, so this file holds nothing but a pure fold and its
 * wire view. There is no hand-rolled subscription and no `sessionEventFromArgs`
 * shape-guessing any more: `SessionEvent` is a discriminated union, so
 * `switch (event.type)` narrows `event.data` without a cast.
 *
 * What is folded, and why:
 * - `user/message` — only the sources a person can see: a real user prompt, and
 *   a person-facing Moumantai channel (`chat`, a delegated `relay`).
 *   Plugin context (`dsh-time-context`'s clock line, skill sections, cron
 *   notices) is model-facing, never chat — and so are Moumantai's own `view`
 *   note and an escalated tap's `ui-action` line.
 * - `assistant/message` — the assembled reply's text blocks; `reasoning` is
 *   dropped and a tool-call-only step contributes no row.
 * - `turn/start` / `turn/end` — the turn status a client renders as "thinking",
 *   and, for a turn that ended without success, that ending stamped onto the
 *   user rows it was answering (v1's per-row `status` + `failure_reason`).
 * - `command/run` / `command/done` — a UI-action tap and its outcome, which v1
 *   showed as a system row in the log.
 * - `assistant/chunk` is IGNORED: it is durable at this pin, and folding it
 *   would duplicate every reply.
 */
import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import '../message-source.ts'

/** How many rows a snapshot carries. Older rows come from `fetchOlder`. */
export const CHAT_WINDOW = 50

/**
 * Bump whenever the fold semantics or the serialized state change, so persisted
 * `(sessionId, key, ver, seq, val)` rows from an older unit are discarded
 * instead of forward-applied into garbage.
 */
export const CHAT_STATE_VERSION = 4

/**
 * Turn lifecycle as the wire renders it. `none` is a log no turn has run in —
 * a fresh conversation, a reset one, an unbound scope — and is NOT a turn
 * waiting to start: a client renders `pending` as "thinking".
 */
export type ChatTurnStatus = 'none' | 'running' | 'completed' | 'failed' | 'aborted'

const turnStatusSchema = z.enum(['none', 'running', 'completed', 'failed', 'aborted'])

const entrySchema = z.object({
  /** Message id (DSH message id, command id, or a synthetic divider id). */
  id: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  text: z.string(),
  /** The session event seq this row was folded from — the fetch-older cursor. */
  seq: z.number(),
  /** Unix ms of the source event. */
  time: z.number(),
  /** Device the user row came from, when the source recorded one. */
  originDeviceId: z.string().optional(),
  /** Moumantai request id, for optimistic-bubble reconciliation. */
  clientCommandId: z.string().optional(),
  /** `home` on a row a Home delegation produced inside an app's log (v1 parity). */
  source: z.string().optional(),
  /** A `command/done` outcome once the paired `command/run` settles. */
  outcome: z.enum(['success', 'error']).optional(),
  /**
   * On a user row: its turn ended without success. `reason` is a short tag —
   * the failure's `code`, or the ending's kind (`aborted`, `interrupted`).
   */
  failure: z.object({ status: z.enum(['failed', 'aborted']), reason: z.string() }).optional(),
})

/** One row in the visible chat log. */
export type ChatEntry = z.infer<typeof entrySchema>

const stateSchema = z.object({
  entries: z.array(entrySchema),
  /** Seq of the last event folded in; -1 for an empty log. */
  throughSeq: z.number(),
  turnStatus: turnStatusSchema,
  /** Seq of the latest `turn/start`: user rows after it belong to that turn. */
  turnStartSeq: z.number(),
})

/** The unit's host state. Plain JSON — the persisted-cache precondition. */
export type ChatFoldState = z.infer<typeof stateSchema>

const viewSchema = z.object({
  messages: z.array(entrySchema),
  throughSessionSeq: z.number(),
  turnStatus: turnStatusSchema,
})

/** The unit's client value: the newest {@link CHAT_WINDOW} rows plus turn status. */
export type ChatView = z.infer<typeof viewSchema>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    moumantaiChat: ChatView
  }
}

/** The empty fold — also what `init` returns. */
export function emptyChatState(): ChatFoldState {
  return { entries: [], throughSeq: -1, turnStatus: 'none', turnStartSeq: -1 }
}

/** Text a client shows for one message's content blocks; `reasoning` is private. */
export function contentText(content: readonly { type: string; text?: string }[]): string {
  return content
    .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('')
}

/** The Moumantai channels that carry something a person said. */
const PERSON_CHANNELS: ReadonlySet<string> = new Set(['chat', 'relay'])

/**
 * Whether a `user/message` source is one a person should see in the log.
 *
 * `kind: 'moumantai'` is not enough on its own. Two channels are the host
 * talking to the model: `view` is the `[viewing] …` note the shell injects so
 * the model knows which face is on screen, and `ui-action` is the
 * `[ui_action] …` line an escalated tap runs on (v1 never wrote it to the
 * conversation either — the user sees the question it produces). Folding
 * either in put a bracketed pseudo-message into the user's own transcript,
 * attributed to them.
 */
function visibleUserSource(source: MessageSource): boolean {
  if (source.kind === 'user') return true
  return source.kind === 'moumantai' && PERSON_CHANNELS.has(source.channel)
}

/** Per-row attribution carried by Moumantai's own message source. */
function attribution(
  source: MessageSource,
): Pick<ChatEntry, 'originDeviceId' | 'clientCommandId' | 'source'> {
  if (source.kind !== 'moumantai') return {}
  return {
    ...(source.deviceId === undefined ? {} : { originDeviceId: source.deviceId }),
    clientCommandId: source.requestId,
    ...(source.delegatedFrom === undefined ? {} : { source: 'home' }),
  }
}

/** Map a DSH turn-end reason onto the wire's turn status. */
export function turnStatusOf(reason: { kind: string }): ChatTurnStatus {
  switch (reason.kind) {
    case 'completed':
    case 'max-tokens':
      return 'completed'
    // `blocked` is an `agent/pre-step` policy returning `{ kind: 'reject' }` —
    // nothing ran, by policy rather than by error, so it reads like the user's
    // own cancel rather than a failure. (No Moumantai row rejects a step.)
    case 'aborted':
    case 'interrupted':
    case 'blocked':
      return 'aborted'
    default:
      return 'failed'
  }
}

/**
 * How much scrollback the PERSISTED fold keeps: bounded so a year-long session
 * does not grow a projection row without limit. Past it the oldest half goes,
 * which always leaves a full {@link CHAT_WINDOW} for the snapshot. Nothing else
 * reads the persisted rows — a page-back (`fetchOlderPage`) refolds the log.
 */
export const CHAT_RETAIN = CHAT_WINDOW * 2

/**
 * What to show the user for a turn that did not complete, or `undefined` when
 * there is nothing worth saying.
 *
 * `aborted` is the user's own cancel and needs no message. Everything else
 * carries a structured `LlmFailure` whose `message` is already human-readable;
 * the `code` rides along because it is what distinguishes an exhausted
 * subscription from a bad key when the provider's message is unhelpful — the
 * real case that sent us reading logs instead of the screen.
 */
function failureTextOf(reason: {
  kind: string
  error?: { message: string; code: string }
}): string | undefined {
  if (reason.kind === 'completed' || reason.kind === 'max-tokens') return undefined
  // `blocked`: a pre-step policy withheld the step — the same "nothing worth
  // saying" bucket as the user's own cancel, not a real error.
  if (reason.kind === 'aborted' || reason.kind === 'interrupted' || reason.kind === 'blocked') {
    return undefined
  }
  const error = reason.error
  if (!error) return 'The turn failed.'
  return error.code
    ? `The turn failed: ${error.message} (${error.code})`
    : `The turn failed: ${error.message}`
}

/**
 * Stamp a turn's unsuccessful ending onto the user rows it was answering — the
 * rows folded since its `turn/start` — as v1 did (`markTurnFailed`), so each
 * sender's own bubble says what happened to it. A `blocked` turn has none:
 * the pre-step policy that produced it withheld its messages from the log.
 */
function markTurnRows(
  state: ChatFoldState,
  status: 'failed' | 'aborted',
  reason: { kind: string; error?: { code: string } },
): ChatFoldState {
  const failure = { status, reason: reason.error?.code || reason.kind }
  let changed = false
  const entries = state.entries.map((entry) => {
    if (entry.role !== 'user' || entry.seq <= state.turnStartSeq) return entry
    changed = true
    return { ...entry, failure }
  })
  return changed ? { ...state, entries } : state
}

/** Append `entry`, keeping at most `retain` rows of scrollback in state. */
function push(state: ChatFoldState, entry: ChatEntry, seq: number, retain: number): ChatFoldState {
  const entries = [...state.entries, entry]
  return {
    ...state,
    entries: entries.length > retain ? entries.slice(-Math.ceil(retain / 2)) : entries,
    throughSeq: seq,
  }
}

/**
 * The pure transition. Returns the SAME reference for an event this unit does
 * not care about — an unchanged reference produces zero downstream work.
 * @param state - state covering every prior event.
 * @param event - the next committed session event.
 * @returns the next state.
 */
export function applyChatEvent(
  state: ChatFoldState,
  event: SessionEvent,
  retain: number = CHAT_RETAIN,
): ChatFoldState {
  switch (event.type) {
    case 'user/message': {
      if (!visibleUserSource(event.data.source)) return state
      return push(
        state,
        {
          id: String(event.data.id),
          role: 'user',
          text: contentText(event.data.content),
          seq: event.seq,
          time: event.time,
          ...attribution(event.data.source),
        },
        event.seq,
        retain,
      )
    }
    case 'assistant/message': {
      const text = contentText(event.data.message.content)
      if (text === '') return state
      return push(
        state,
        {
          id: String(event.data.message.id),
          role: 'assistant',
          text,
          seq: event.seq,
          time: event.time,
        },
        event.seq,
        retain,
      )
    }
    case 'turn/start':
      return { ...state, turnStatus: 'running', throughSeq: event.seq, turnStartSeq: event.seq }
    case 'turn/end': {
      const turnStatus = turnStatusOf(event.data.reason)
      const settled = { ...state, turnStatus, throughSeq: event.seq }
      const ended =
        turnStatus === 'failed' || turnStatus === 'aborted'
          ? markTurnRows(settled, turnStatus, event.data.reason)
          : settled
      const failure = failureTextOf(event.data.reason)
      if (failure === undefined) return ended
      // A failure says what failed — an exhausted subscription, a rejected key
      // and a compaction that could not shrink the history must not all read
      // as a turn that simply said nothing.
      return push(
        ended,
        {
          id: `turn-failed:${String(event.seq)}`,
          role: 'system',
          text: failure,
          seq: event.seq,
          time: event.time,
        },
        event.seq,
        retain,
      )
    }
    case 'command/run': {
      const args = event.data.args ?? ''
      return push(
        state,
        {
          id: String(event.data.commandId),
          role: 'system',
          text: args === '' ? `/${event.data.name}` : `/${event.data.name} ${args.trimStart()}`,
          seq: event.seq,
          time: event.time,
        },
        event.seq,
        retain,
      )
    }
    case 'command/done': {
      const id = String(event.data.commandId)
      const at = state.entries.findIndex((e) => e.id === id)
      if (at < 0) return state
      const entries = [...state.entries]
      entries[at] = {
        ...entries[at]!,
        outcome: event.data.kind,
        ...(event.data.text === undefined
          ? {}
          : { text: `${entries[at]!.text} — ${event.data.text}` }),
      }
      return { ...state, entries, throughSeq: event.seq }
    }
    default:
      return state
  }
}

/** Exactly what the client-visible `register` overload accepts: `wire` is mandatory. */
type ChatProjectionDefinition = Omit<
  ProjectionDefinition<'moumantaiChat', ChatFoldState>,
  'wire'
> & {
  wire: NonNullable<ProjectionDefinition<'moumantaiChat', ChatFoldState>['wire']>
}

/** The registration passed to `ctx.sessionProjections.register`. */
export const chatProjectionDefinition: ChatProjectionDefinition = {
  key: 'moumantaiChat',
  stateVersion: CHAT_STATE_VERSION,
  stateSchema,
  init: () => emptyChatState(),
  apply: applyChatEvent,
  wire: {
    viewSchema,
    view: (state) => ({
      messages: state.entries.slice(-CHAT_WINDOW),
      throughSessionSeq: state.throughSeq,
      turnStatus: state.turnStatus,
    }),
  },
}
