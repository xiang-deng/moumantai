/**
 * `mmtChat` — the shell-facing read model of a scope's conversation.
 *
 * The durable half is a `ctx.sessionProjections` unit (`./projection.ts`); this
 * service owns only what the log cannot hold: which Session a scope is bound to,
 * the binding generation, and the reset/update dividers a generation bump
 * inserts. The publication feed is the registry's own `onChanged`, so nothing
 * here subscribes to `session/event` or re-folds a log for a publication.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { SessionLogOffset, type Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  applyChatEvent,
  CHAT_WINDOW,
  chatProjectionDefinition,
  emptyChatState,
  type ChatEntry,
  type ChatFoldState,
  type ChatView,
} from './projection.ts'

export {
  applyChatEvent,
  chatProjectionDefinition,
  contentText,
  emptyChatState,
  turnStatusOf,
  CHAT_STATE_VERSION,
  CHAT_WINDOW,
  CHAT_RETAIN,
  type ChatEntry,
  type ChatFoldState,
  type ChatTurnStatus,
  type ChatView,
} from './projection.ts'

/** The payload the device server puts in a `projectionSnapshot` / `projectionDelta`. */
export type ChatSnapshot = ChatView

/** Monotonic staleness stamp: `epoch` per process, `generation` per binding, `revision` per publish. */
export interface ChatStamp {
  epoch: number
  generation: number
  revision: number
}

/** What `snapshot(scope)` returns. */
export interface ChatSnapshotFrame {
  stamp: ChatStamp
  payload: ChatSnapshot
}

/** How a publication should be applied by the client. */
export type PublishKind = 'snapshot' | 'delta'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtChat: ChatProjection
  }
}

/** A divider row a generation bump inserts, exactly as v1's reset notice read. */
interface Divider extends ChatEntry {
  /** Insertion order, so two dividers at the same seq keep their order. */
  ordinal: number
}

interface ScopeState {
  session: Session
  revision: number
  dividers: Divider[]
  /**
   * Set by a reset: `session` is the conversation the scope has LEFT, so none
   * of its rows are this scope's window any more. Never cleared — the next
   * `attach` brings the new conversation's session in a fresh state.
   */
  left?: true
}

/** Default divider text for each reason a divider row is inserted. */
const DIVIDER_TEXT: Record<string, string> = {
  reset: 'Conversation reset. Earlier messages are no longer part of this chat.',
  updated: 'This app was updated. The assistant reloaded its tools and views.',
}

/** Largest page `fetchOlder` will serve, however much a client asks for. */
export const MAX_FETCH_LIMIT = 200

export class ChatProjection extends Service {
  static inject = ['sessionProjections']

  private readonly scopes = new Map<string, ScopeState>()
  /**
   * Each scope's binding generation, kept apart from its state because it has
   * to outlive `forget`: a scope that comes back must not restart at a stamp a
   * client already holds, or that client merges the new conversation into the
   * old one's rows. One number per scope ever bound.
   */
  private readonly generations = new Map<string, number>()
  private readonly bySession = new Map<string, string>()
  private readonly publishers = new Set<
    (scope: string, kind: PublishKind, frame: ChatSnapshotFrame) => void
  >()
  private readonly epoch = Date.now()
  private ordinal = 0
  private projectionHandle?: ProjectionHandle<ChatFoldState>

  constructor(ctx: Context) {
    super(ctx, 'mmtChat')
  }

  protected async [Service.init](): Promise<void> {
    const handle = await this.ctx.sessionProjections.register(chatProjectionDefinition)
    this.projectionHandle = handle
    this.ctx.effect(() => () => handle.dispose())
    this.ctx.effect(() =>
      this.ctx.sessionProjections.onChanged((session, key) => {
        if (key !== 'moumantaiChat') return
        const scope = this.bySession.get(String(session.id))
        if (scope !== undefined) this.publish(scope, 'delta')
      }),
    )
  }

  /**
   * Bind `scope` to the session behind `agent` and start publishing.
   * @param scope - the chat scope (`home`, `app:<id>`, `edit:<draftId>`).
   * @param agent - the live agent (or any object exposing its `session`).
   * @returns a disposer that unbinds the scope; call it when the handle is disposed.
   */
  attach(scope: string, agent: Pick<Agent, 'session'>): () => void {
    if (agent?.session === undefined) {
      throw new TypeError(`mmtChat.attach(${scope}): the target carries no session`)
    }
    const previous = this.scopes.get(scope)
    const state: ScopeState = {
      session: agent.session,
      revision: 0,
      // A different session is a different conversation: its dividers do not carry over.
      dividers:
        previous !== undefined && previous.session.id === agent.session.id ? previous.dividers : [],
    }
    this.scopes.set(scope, state)
    this.bySession.set(String(agent.session.id), scope)
    this.publish(scope, 'snapshot')

    return () => {
      const live = this.scopes.get(scope)
      if (live?.session.id === agent.session.id) {
        this.bySession.delete(String(agent.session.id))
      }
    }
  }

  /**
   * Drop a scope entirely: it no longer exists.
   *
   * Called when an app is uninstalled (`moumantai/app/removed`). Without it the
   * scope keeps its binding and `fetchOlder`/`snapshot` keep answering with the
   * conversation of code that is no longer on the machine — and the
   * session→scope index keeps a `Session` alive for a projection nobody can
   * reach. An unbound scope publishes nothing.
   *
   * The generation moves on, so whatever the scope shows next — its unbound
   * window, or a reinstalled app's new conversation — reads to a client as a
   * rebind rather than as more of the forgotten one.
   *
   * @param scope - the chat scope to forget.
   */
  forget(scope: string): void {
    const state = this.scopes.get(scope)
    if (state === undefined) return
    this.scopes.delete(scope)
    this.generations.set(scope, this.generationOf(scope) + 1)
    if (this.bySession.get(String(state.session.id)) === scope) {
      this.bySession.delete(String(state.session.id))
    }
  }

  /**
   * Start a new binding generation: bump the stamp and insert one divider row.
   * Called on `reset(scope)` and on `moumantai/app/updated` (contract §2).
   *
   * A `reset` also empties the window: the attached session is the
   * conversation the scope just left, and its rows under the new
   * conversation's id would contradict the id itself (v1 answered a reset
   * with an empty `ChatWindowMsg`). The divider is all that is left to say.
   *
   * @param scope - the chat scope.
   * @param reason - which divider text to insert; `reset` by default.
   */
  bumpGeneration(scope: string, reason: 'reset' | 'updated' = 'reset'): void {
    const state = this.scopes.get(scope)
    if (state === undefined) return
    const generation = this.generationOf(scope) + 1
    this.generations.set(scope, generation)
    state.revision = 0
    if (reason === 'reset') {
      state.left = true
      state.dividers = []
    }
    this.ordinal += 1
    const text = DIVIDER_TEXT[reason] ?? DIVIDER_TEXT.reset!
    const last = state.dividers[state.dividers.length - 1]
    // Coalesce consecutive `updated` dividers at the same session seq (e.g.
    // rapid file-watcher hot-reloads during an edit) into one fresh divider.
    if (
      reason === 'updated' &&
      last !== undefined &&
      last.text === text &&
      last.seq === state.session.seq
    ) {
      state.dividers[state.dividers.length - 1] = {
        ...last,
        id: `mmt-divider-${String(generation)}-${String(this.ordinal)}`,
        time: Date.now(),
        ordinal: this.ordinal,
      }
    } else {
      state.dividers.push({
        id: `mmt-divider-${String(generation)}-${String(this.ordinal)}`,
        role: 'system',
        text,
        seq: state.session.seq,
        time: Date.now(),
        ordinal: this.ordinal,
      })
    }
    this.publish(scope, 'snapshot')
  }

  /**
   * The authoritative window for one scope.
   * @param scope - the chat scope.
   * @returns the stamped payload; an empty frame no turn has run in (`none`) for an unbound scope.
   */
  snapshot(scope: string): ChatSnapshotFrame {
    const state = this.scopes.get(scope)
    const generation = this.generationOf(scope)
    if (state === undefined) {
      return {
        stamp: { epoch: this.epoch, generation, revision: 0 },
        payload: { messages: [], throughSessionSeq: -1, turnStatus: 'none' },
      }
    }
    const view = this.viewOf(state)
    return {
      stamp: { epoch: this.epoch, generation, revision: state.revision },
      payload: {
        messages: this.merge(view.messages, state.dividers),
        throughSessionSeq: view.throughSessionSeq,
        turnStatus: view.turnStatus,
      },
    }
  }

  /**
   * One page of history plus whether an older one exists.
   *
   *  - `beforeSeq <= 0` (and a non-finite one) is the NEWEST page, not an empty
   *    result: it is what a client with no cursor yet sends to load history.
   *  - `limit` is clamped into `[1, MAX_FETCH_LIMIT]`, so a client cannot ask
   *    the host to fold and serialize an unbounded page.
   *  - `hasMore` is measured, not inferred: it is true iff at least one visible
   *    row exists strictly older than the first row returned.
   *
   * The page is folded from the session log itself, with retention disabled —
   * not from the persisted window — so any row of the conversation can be
   * paged back to.
   *
   * @param scope - the chat scope.
   * @param beforeSeq - exclusive upper bound; `<= 0` means the newest page.
   * @param limit - requested page size.
   * @returns the rows in log order and whether older rows remain.
   */
  fetchOlderPage(
    scope: string,
    beforeSeq: number,
    limit = CHAT_WINDOW,
  ): { entries: ChatEntry[]; hasMore: boolean } {
    const state = this.scopes.get(scope)
    if (state === undefined || state.left) return { entries: [], hasMore: false }
    const size = Math.min(
      MAX_FETCH_LIMIT,
      Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : CHAT_WINDOW),
    )
    const upper =
      Number.isFinite(beforeSeq) && beforeSeq > 0
        ? SessionLogOffset(Math.floor(beforeSeq))
        : undefined
    // One fold answers both: with nothing trimmed, a row is appended exactly
    // once, at the event that creates it, and never removed — so every row
    // older than the page's first is in `visible` before it.
    const visible = this.foldRange(state.session, upper).entries
    return { entries: visible.slice(-size), hasMore: visible.length > size }
  }

  /**
   * Fold `[0, toExclusive)` of one log with retention disabled, so a page-back
   * sees every visible row in the range rather than the persisted window.
   */
  private foldRange(session: Session, toExclusive?: SessionLogOffset) {
    const events =
      toExclusive === undefined
        ? session.snapshotEvents()
        : session.snapshotEvents(SessionLogOffset(0), toExclusive)
    let fold = emptyChatState()
    for (const event of events) fold = applyChatEvent(fold, event, Number.POSITIVE_INFINITY)
    return fold
  }

  /**
   * Subscribe to every scope's publications (what the shell fan-out uses).
   * @param fn - called with the scope, how to apply it, and the fresh frame.
   * @returns the unsubscribe function.
   */
  onPublish(fn: (scope: string, kind: PublishKind, frame: ChatSnapshotFrame) => void): () => void {
    this.publishers.add(fn)
    return () => {
      this.publishers.delete(fn)
    }
  }

  private viewOf(state: ScopeState): ChatView {
    if (state.left) return { messages: [], throughSessionSeq: -1, turnStatus: 'none' }
    // A turn the previous process died in needs no repair here: loading its log
    // balances it with an `interrupted` `turn/end` (dsh-session-persistence's
    // `interruptedTurnClosers`), which the fold reads as `aborted`.
    const fold = this.projectionHandle?.stateOf(state.session) ?? emptyChatState()
    return {
      messages: fold.entries.slice(-CHAT_WINDOW),
      throughSessionSeq: fold.throughSeq,
      turnStatus: fold.turnStatus,
    }
  }

  private generationOf(scope: string): number {
    return this.generations.get(scope) ?? 1
  }

  /** Interleave divider rows into a window without disturbing log order. */
  private merge(messages: readonly ChatEntry[], dividers: readonly Divider[]): ChatEntry[] {
    if (dividers.length === 0) return [...messages]
    const rows = messages.map((m, index) => ({
      row: m,
      seq: m.seq,
      ordinal: index - messages.length,
    }))
    for (const d of dividers) {
      const { ordinal: _ordinal, ...row } = d
      rows.push({ row, seq: d.seq, ordinal: d.ordinal })
    }
    rows.sort((a, b) => a.seq - b.seq || a.ordinal - b.ordinal)
    return rows.slice(-CHAT_WINDOW).map((r) => r.row)
  }

  private publish(scope: string, kind: PublishKind): void {
    const state = this.scopes.get(scope)
    if (state === undefined) return
    if (kind === 'delta') state.revision += 1
    const frame = this.snapshot(scope)
    for (const fn of this.publishers) fn(scope, kind, frame)
  }
}

export default ChatProjection
