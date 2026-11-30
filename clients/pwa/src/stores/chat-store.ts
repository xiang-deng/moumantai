import { create } from 'zustand'
import {
  ChatRole,
  TurnStatus,
  VoiceStateValue,
  type ChatHistoryMsg,
  type ChatWindowEntry,
  type ComponentDef,
  type TodoStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import { appIdToScope, scopeToAppId, scopeToDraftId } from '@moumantai/protocol'
import type { WebSocketTransport } from '../transport/ws-transport'

/**
 * UI-display chat row. The wire `ChatMessage` proto shape is server-authored
 * and immutable; the renderer additionally tracks a delivery `status` (e.g.
 * `'sending'` → `'sent'`) for optimistic-UI bubbles. Lives client-side only.
 */
export interface ChatMessageDisplay {
  /**
   * Unique message identifier. An optimistic local bubble's id IS the
   * `clientMsgId` its send carried, which is what a correlated refusal
   * (`ErrorMessage.client_msg_id`) finds it by.
   */
  id: string
  /**
   * `ChatWindowEntry.client_msg_id`: on a server row, the id of the send that
   * produced it. A window carrying it is what retires the optimistic bubble.
   */
  clientMsgId?: string
  /**
   * Monotonic per-conversation sequence, straight off `ChatWindowEntry.seq`.
   * Absent on an optimistic local bubble — the server assigns it. This is the
   * cursor "load older" pages against, and the key that tells a locally-held
   * older page from the server's current window.
   */
  seq?: bigint
  /** Who sent this message. */
  role: 'user' | 'assistant' | 'system'
  /** Message text content. */
  text: string
  /** ISO 8601 timestamp. */
  timestamp: string
  /** Inline Moumantai UI components rendered within the message bubble. */
  uiBlocks?: ComponentDef[]
  /** Delivery/processing status. */
  status: 'sending' | 'sent' | 'error'
  /** Short failure tag from `ChatWindowEntry.failure_reason`, when terminal. */
  failureReason?: string
  /** Material icon name for the role (e.g. 'person', 'smart_toy'). */
  role_icon?: string
  /** Background color for the message bubble (e.g. '#1a1a2e'). */
  role_background?: string
}

/**
 * One row of the edit-agent's TodoWrite checklist, rendered as a pinned
 * progress card in the dev thread. Mirrors the wire `TodoItem`.
 */
export interface TodoItemDisplay {
  content: string
  status: TodoStatus
  activeForm: string
}

/**
 * Per-scope pagination state for "load older" paging.
 *
 * - `idle`: ready to fetch the next older page.
 * - `loading`: a FetchOlderMsg is in flight; additional scroll events are no-ops.
 * - `exhausted`: server confirmed no older entries exist; stop triggering.
 */
export type LoadOlderState = 'idle' | 'loading' | 'exhausted'

/** Full per-scope load-older state. */
export interface LoadOlder {
  state: LoadOlderState
  /**
   * Stamp `generation` the in-flight FetchOlderMsg was issued under; `null`
   * when nothing is in flight. The generation is what a reset / rebind bumps,
   * so a response that arrives after one is discarded. Keying this on
   * `conversationId` is what broke paging: the projection did not carry one at
   * the time, so every ChatHistoryMsg looked stale.
   */
  inflightGeneration: number | null
  /**
   * Whether older entries exist before the oldest one held locally. Seeded
   * from `ChatSnapshot.has_more` and re-set from `ChatHistoryMsg.hasMore`;
   * once false the state transitions to 'exhausted'.
   */
  hasMore: boolean
}

/**
 * Rows one thread holds: the host's 50-row window plus nine "load older"
 * pages. Android and Wear hold the same, so a scrolled-back log looks alike on
 * every client.
 */
export const CHAT_LOG_CAP = 500

const LOAD_OLDER_DEFAULT: LoadOlder = { state: 'idle', inflightGeneration: null, hasMore: true }

/**
 * The key a scope's chat thread is stored under in `messagesByApp`,
 * `inputTextByApp`, `pendingByApp` and `todosByApp`: `'home'` for home, the
 * bare appId for `app:<id>` (so components can do `messagesByApp.get(appId)`),
 * and the scope itself for `edit:<draftId>` — a draft's dev thread is its own
 * conversation and must never pour into the app's (or Home's) chat. Falls
 * back to `'home'` for malformed input.
 */
export function scopeToChatKey(scope: string): string {
  if (scopeToDraftId(scope) !== null) return scope
  return scopeToAppId(scope) ?? 'home'
}

/** Inverse of {@link scopeToChatKey}: the scope whose projection feeds `key`. */
function chatKeyToScope(key: string): string {
  return scopeToDraftId(key) !== null ? key : appIdToScope(key)
}

/**
 * The key of a dev thread whose draft does not exist yet (`'home'` for a new
 * app). It holds only what this device typed: no scope projects into it, so
 * its thinking dots are the local flag alone. `DraftStateChanged{CREATED}`
 * moves it onto the draft's edit scope (`adoptThread`).
 */
export function preDraftKey(appId: string): string {
  return `${appId}::dev`
}

/**
 * The `TurnStatus` values that mean the turn ended badly.
 *
 * `PENDING` and `RUNNING` are in-flight, not failures, and `COMPLETED` is the
 * happy path. Listing the bad ones explicitly rather than treating
 * "not COMPLETED" as failure keeps a row that is merely still running from
 * rendering as an error.
 */
const TERMINAL_FAILURES: ReadonlySet<TurnStatus> = new Set([
  TurnStatus.FAILED,
  TurnStatus.TIMED_OUT,
  TurnStatus.ABORTED,
])

/**
 * Project one wire `ChatWindowEntry` onto a display row.
 *
 * Since T5.5 the chat projection carries typed entries instead of JSON bytes,
 * so this is the whole decode path for a snapshot / delta window.
 *
 * `'sending'` belongs to the optimistic bubble the local send created, which
 * this row replaces once it carries that send's `clientMsgId` (see
 * `mergeWindow`) — a row that reached the client is committed server-side.
 * But committed is not the same as successful: the host projects
 * `TurnStatus.FAILED` (and `TIMED_OUT` / `ABORTED`) with a `failure_reason`
 * onto the wire, and this function used to hardcode `'sent'` and read
 * neither. A UI-action command that failed server-side then rendered as an
 * ordinary successful message on reload or on a second device, with the
 * toast fired at tap time being the only signal it ever went wrong.
 */
export function chatEntryToDisplay(entry: ChatWindowEntry): ChatMessageDisplay {
  return {
    id: entry.id,
    seq: entry.seq,
    role:
      entry.role === ChatRole.USER
        ? 'user'
        : entry.role === ChatRole.SYSTEM
          ? 'system'
          : 'assistant',
    text: entry.text,
    ...(entry.clientMsgId ? { clientMsgId: entry.clientMsgId } : {}),
    timestamp: entry.createdAt || new Date().toISOString(),
    status: entry.status !== undefined && TERMINAL_FAILURES.has(entry.status) ? 'error' : 'sent',
    ...(entry.failureReason ? { failureReason: entry.failureReason } : {}),
  }
}

interface ChatStoreState {
  /** Per-thread message lists, keyed by thread key (see `scopeToChatKey`). */
  messagesByApp: Map<string, ChatMessageDisplay[]>
  voiceState: VoiceStateValue
  /** Per-thread input text drafts, keyed by thread key. */
  inputTextByApp: Map<string, string>
  /** Per-thread pending-response flag (true while waiting for assistant reply), keyed by thread key. */
  pendingByApp: Map<string, boolean>
  /**
   * Minimum seq held locally — the `beforeSeq` cursor for "load older" paging.
   * Seeded from `ChatSnapshot.entries[0].seq` and lowered by each
   * `ChatHistoryMsg` page. Keyed by scope.
   */
  minSeqByScope: Map<string, bigint>
  /**
   * Server-side turn lifecycle per scope, from `ChatSnapshot.turn_status` /
   * `ChatDelta.turn_status`, so a device that never sent the prompt still
   * renders "thinking" — v1 parity. UNSPECIFIED is the host's "no turn yet"
   * (a fresh or reset conversation): it removes the entry instead of being
   * recorded, so a RUNNING from before a reset cannot outlive it, and the
   * local flag still covers this device's first send.
   */
  turnStatusByScope: Map<string, TurnStatus>
  /** Per-scope pagination state machine for "load older" paging. Keyed by scope. */
  loadOlderByScope: Map<string, LoadOlder>
  /**
   * Edit-agent progress checklist, keyed by the dev thread's key (its edit
   * scope). Replaced wholesale on each `ChatTodosUpdate`; cleared when the
   * draft ends.
   */
  todosByApp: Map<string, TodoItemDisplay[]>
  stampByScope: Map<string, { epoch: number; generation: number; revision: number }>

  addMessage: (key: string, msg: ChatMessageDisplay) => void
  updateMessage: (id: string, updates: Partial<ChatMessageDisplay>) => void
  getMessages: (key: string) => ChatMessageDisplay[]
  setVoiceState: (state: VoiceStateValue) => void
  setInputText: (key: string, text: string) => void
  setPending: (key: string, pending: boolean) => void
  /** Drop one thread's messages and pending flag, or every thread's state when `key` is omitted. */
  clearMessages: (key?: string) => void
  /**
   * Forget everything held for one scope: its thread (messages, unsent input,
   * pending flag, checklist) and its projection state (stamp, cursor, paging,
   * turn status). For an `edit:<draftId>` scope whose draft ended — nothing
   * reads those keys again.
   */
  forgetScope: (scope: string) => void
  /**
   * Move a thread's messages, pending flag and unsent input onto another key,
   * after anything already there (deduped by id). Used for the pre-draft dev
   * thread → the draft's edit scope on `DraftStateChanged{CREATED}`: the first
   * message the user typed is what created the draft, and must not vanish
   * when the surface switches keys. No-op when `from` holds nothing.
   */
  adoptThread: (from: string, to: string) => void
  /**
   * Trigger a FetchOlderMsg for `scope`. No-op if state is `loading` or
   * `exhausted`. Passes the current minimum seq as the cursor.
   */
  loadOlder: (scope: string, transport: WebSocketTransport) => void
  /**
   * Give up on every in-flight "load older" request, back to `idle`, so the
   * next scroll to the top asks again. For when the answer can no longer come:
   * a new hello (the socket it was asked on is gone) or an error in its place.
   * A page that lands after all is discarded by `handleChatHistory`'s guard.
   */
  abandonLoadOlder: () => void
  /**
   * Handle a ChatHistoryMsg from the server. Prepends entries (deduped by id),
   * advances minSeq, and transitions the LoadOlder state machine.
   * Discards the response if the scope was rebound since the request (stamp
   * generation moved on) or nothing is in flight.
   */
  handleChatHistory: (msg: ChatHistoryMsg) => void
  /** Replace the dev-thread progress checklist stored under `key`. */
  setTodos: (key: string, todos: TodoItemDisplay[]) => void
  /** Clear the dev-thread progress checklist stored under `key` (draft ended). */
  clearTodos: (key: string) => void
  applyChatSnapshot: (
    scope: string,
    stamp: { epoch: number; generation: number; revision: number },
    payload: {
      messages: ChatMessageDisplay[]
      throughSessionSeq?: number
      /** `ChatSnapshot.has_more` — seeds the load-older state machine. */
      hasMore?: boolean
      /** `ChatSnapshot.turn_status`. */
      turnStatus?: TurnStatus
    },
  ) => void
  /**
   * Apply one delta window. Returns `false` when the stamp shows a gap — the
   * caller must then request a snapshot and NOT treat the turn as settled.
   */
  applyChatDelta: (
    scope: string,
    stamp: { epoch: number; generation: number; revision: number },
    payload: { messages: ChatMessageDisplay[]; turnStatus?: TurnStatus },
    onGap: () => void,
  ) => boolean
}

/**
 * Whether the thinking indicator should show for a thread.
 *
 * The server's `turn_status` wins once it has said anything about the scope:
 * turn state is server state, so a second device that never sent the prompt
 * still renders "thinking". The local optimistic flag covers only the window
 * before the first server frame lands (and the pre-draft dev thread, which has
 * no projection).
 */
export function chatPending(
  state: Pick<ChatStoreState, 'turnStatusByScope' | 'pendingByApp'>,
  key: string,
): boolean {
  const status = state.turnStatusByScope.get(chatKeyToScope(key))
  if (status !== undefined) {
    return status === TurnStatus.RUNNING || status === TurnStatus.PENDING
  }
  return state.pendingByApp.get(key) ?? false
}

/**
 * Apply the server's window over what the thread holds.
 *
 * The window is authoritative for every server row it covers. Two kinds of
 * locally-held row survive it:
 *
 * - a "load older" page: anything strictly older than the window's first seq.
 *   The window is only the *visible* tail, so replacing wholesale would undo
 *   the user's scroll-back. A rebind passes `keepPaged: false` — those rows
 *   belong to another log.
 * - an optimistic bubble (no `seq`), until the window carries a row with its
 *   `clientMsgId`. A frame that lands between the send and the host
 *   committing it (a bootstrap snapshot, another device's delta) must not
 *   erase it, or a later refusal of that send has no bubble to mark. Android
 *   and Wear keep theirs by the same rule.
 */
function mergeWindow(
  existing: ChatMessageDisplay[] | undefined,
  window: ChatMessageDisplay[],
  keepPaged: boolean,
): ChatMessageDisplay[] {
  if (!existing || existing.length === 0) return window
  const oldest = window[0]?.seq
  const paged =
    keepPaged && oldest !== undefined
      ? existing.filter((m) => m.seq !== undefined && m.seq < oldest)
      : []
  const committed = new Set(window.map((m) => m.clientMsgId))
  const optimistic = existing.filter((m) => m.seq === undefined && !committed.has(m.id))
  if (paged.length === 0 && optimistic.length === 0) return window
  return [...paged, ...window, ...optimistic].slice(-CHAT_LOG_CAP)
}

/** Record a server turn status; UNSPECIFIED ("no turn yet") forgets the scope's. */
function nextTurnStatuses(
  current: Map<string, TurnStatus>,
  scope: string,
  status: TurnStatus | undefined,
): Map<string, TurnStatus> {
  if (status === undefined) return current
  if (status === TurnStatus.UNSPECIFIED) return without(current, scope)
  if (current.get(scope) === status) return current
  const next = new Map(current)
  next.set(scope, status)
  return next
}

/** `map` without `key` — the same map when it holds no such key. */
function without<K, V>(map: Map<K, V>, key: K): Map<K, V> {
  if (!map.has(key)) return map
  const next = new Map(map)
  next.delete(key)
  return next
}

export const useChatStore = create<ChatStoreState>((set, get) => ({
  messagesByApp: new Map(),
  voiceState: VoiceStateValue.IDLE,
  inputTextByApp: new Map(),
  pendingByApp: new Map(),
  minSeqByScope: new Map(),
  turnStatusByScope: new Map(),
  loadOlderByScope: new Map(),
  todosByApp: new Map(),
  stampByScope: new Map() as Map<string, { epoch: number; generation: number; revision: number }>,

  addMessage: (key, msg) => {
    set((state) => {
      const byApp = new Map(state.messagesByApp)
      const existing = byApp.get(key) ?? []
      byApp.set(key, [...existing, msg].slice(-CHAT_LOG_CAP))
      return { messagesByApp: byApp }
    })
  },

  updateMessage: (id, updates) =>
    set((state) => {
      const byApp = new Map(state.messagesByApp)
      for (const [key, msgs] of byApp) {
        byApp.set(
          key,
          msgs.map((m) => (m.id === id ? { ...m, ...updates } : m)),
        )
      }
      return { messagesByApp: byApp }
    }),

  getMessages: (key) => {
    return get().messagesByApp.get(key) ?? []
  },

  setVoiceState: (voiceState) => set({ voiceState }),

  setInputText: (key, text) => {
    set((state) => {
      const byApp = new Map(state.inputTextByApp)
      byApp.set(key, text)
      return { inputTextByApp: byApp }
    })
  },

  setPending: (key, pending) => {
    set((state) => {
      const byApp = new Map(state.pendingByApp)
      if (pending) byApp.set(key, true)
      else byApp.delete(key)
      return { pendingByApp: byApp }
    })
  },

  clearMessages: (key?) => {
    if (key === undefined) {
      set({ messagesByApp: new Map(), inputTextByApp: new Map(), pendingByApp: new Map() })
      return
    }
    set((state) => {
      const msgs = new Map(state.messagesByApp)
      msgs.delete(key)
      const pending = new Map(state.pendingByApp)
      pending.delete(key)
      return { messagesByApp: msgs, pendingByApp: pending }
    })
  },

  forgetScope: (scope) =>
    set((state) => {
      const key = scopeToChatKey(scope)
      return {
        messagesByApp: without(state.messagesByApp, key),
        inputTextByApp: without(state.inputTextByApp, key),
        pendingByApp: without(state.pendingByApp, key),
        todosByApp: without(state.todosByApp, key),
        stampByScope: without(state.stampByScope, scope),
        minSeqByScope: without(state.minSeqByScope, scope),
        loadOlderByScope: without(state.loadOlderByScope, scope),
        turnStatusByScope: without(state.turnStatusByScope, scope),
      }
    }),

  adoptThread: (from, to) =>
    set((state) => {
      const moved = state.messagesByApp.get(from) ?? []
      const wasPending = state.pendingByApp.get(from) ?? false
      const text = state.inputTextByApp.get(from) ?? ''
      if (moved.length === 0 && !wasPending && !text) return state

      const byApp = new Map(state.messagesByApp)
      const existing = byApp.get(to) ?? []
      const held = new Set(existing.map((m) => m.id))
      byApp.set(to, [...existing, ...moved.filter((m) => !held.has(m.id))].slice(-CHAT_LOG_CAP))
      byApp.delete(from)

      const pending = new Map(state.pendingByApp)
      if (wasPending) pending.set(to, true)
      pending.delete(from)

      const input = new Map(state.inputTextByApp)
      if (text && !input.get(to)) input.set(to, text)
      input.delete(from)

      return { messagesByApp: byApp, pendingByApp: pending, inputTextByApp: input }
    }),

  loadOlder: (scope, transport) => {
    const state = get()
    const current = state.loadOlderByScope.get(scope) ?? { ...LOAD_OLDER_DEFAULT }
    if (current.state !== 'idle') return

    // `0` means "the newest page" to the host, which is the right cursor before
    // any snapshot has seeded a seq.
    const beforeSeq = state.minSeqByScope.get(scope) ?? 0n
    const generation = state.stampByScope.get(scope)?.generation ?? 0

    // A request the transport dropped (socket down) is never answered, and
    // `loading` for it would stop every later scroll from asking again.
    if (!transport.sendFetchOlder(scope, beforeSeq, 50)) return

    set((s) => {
      const loadMap = new Map(s.loadOlderByScope)
      loadMap.set(scope, {
        state: 'loading',
        inflightGeneration: generation,
        hasMore: current.hasMore,
      })
      return { loadOlderByScope: loadMap }
    })
  },

  abandonLoadOlder: () =>
    set((state) => {
      let loadMap: Map<string, LoadOlder> | null = null
      for (const [scope, current] of state.loadOlderByScope) {
        if (current.state !== 'loading') continue
        loadMap ??= new Map(state.loadOlderByScope)
        loadMap.set(scope, { ...current, state: 'idle', inflightGeneration: null })
      }
      return loadMap ? { loadOlderByScope: loadMap } : state
    }),

  handleChatHistory: (msg) => {
    const state = get()
    const scope = msg.scope
    const current = state.loadOlderByScope.get(scope)
    const generation = state.stampByScope.get(scope)?.generation ?? 0

    // Stale: nothing is in flight for this scope, or the scope was rebound
    // (reset / new app generation) after the request went out. Either way the
    // page belongs to a log we no longer hold.
    if (!current || current.state !== 'loading' || current.inflightGeneration !== generation) {
      return
    }

    const appKey = scopeToChatKey(scope)

    set((s) => {
      // Prepend entries, deduping by id (existing entries may have a newer status).
      const byApp = new Map(s.messagesByApp)
      const existing = byApp.get(appKey) ?? []
      const existingIds = new Set(existing.map((m) => m.id))

      const toAdd: ChatMessageDisplay[] = msg.entries
        .filter((e) => !existingIds.has(e.id))
        .map(chatEntryToDisplay)

      // A page that would overflow the log keeps its newest rows — the ones
      // next to what is already held — and ends paging: offering it again
      // would only fetch rows the cap drops. Android and Wear do the same.
      const merged = [...toAdd, ...existing]
      const overflow = merged.length > CHAT_LOG_CAP
      const kept = overflow ? merged.slice(-CHAT_LOG_CAP) : merged
      byApp.set(appKey, kept)

      const seqMap = new Map(s.minSeqByScope)
      const seqs = (overflow ? kept.map((m) => m.seq) : msg.entries.map((e) => e.seq)).filter(
        (q): q is bigint => q !== undefined,
      )
      if (seqs.length > 0) {
        const newMin = seqs.reduce((min, q) => (q < min ? q : min))
        const prev = seqMap.get(scope)
        if (overflow || prev === undefined || newMin < prev) seqMap.set(scope, newMin)
      }

      const hasMore = msg.hasMore && !overflow
      const loadMap = new Map(s.loadOlderByScope)
      loadMap.set(scope, {
        state: hasMore ? 'idle' : 'exhausted',
        inflightGeneration: null,
        hasMore,
      })

      return { messagesByApp: byApp, minSeqByScope: seqMap, loadOlderByScope: loadMap }
    })
  },

  setTodos: (key, todos) => {
    set((state) => {
      const next = new Map(state.todosByApp)
      next.set(key, todos)
      return { todosByApp: next }
    })
  },

  clearTodos: (key) => {
    set((state) => {
      if (!state.todosByApp.has(key)) return state
      const next = new Map(state.todosByApp)
      next.delete(key)
      return { todosByApp: next }
    })
  },

  applyChatSnapshot: (scope, stamp, payload) => {
    const appId = scopeToChatKey(scope)
    set((state) => {
      const previous = state.stampByScope.get(scope)
      // A new (epoch, generation) means the scope was rebound — a reset, a
      // replaced app row, or a restarted host. That, not a conversation id, is
      // what invalidates locally-paged history.
      const rebound =
        !previous || previous.epoch !== stamp.epoch || previous.generation !== stamp.generation

      const stamps = new Map(state.stampByScope)
      stamps.set(scope, stamp)

      const window = payload.messages.slice(-CHAT_LOG_CAP)
      const byApp = new Map(state.messagesByApp)
      byApp.set(appId, mergeWindow(state.messagesByApp.get(appId), window, !rebound))

      const seqMap = new Map(state.minSeqByScope)
      const loadMap = new Map(state.loadOlderByScope)
      const oldest = window[0]?.seq
      if (rebound) {
        // Seed the cursor + the state machine from the snapshot itself. Without
        // this seed `hasMore` stayed at its optimistic default and the
        // "Beginning of conversation" marker was unreachable.
        if (oldest === undefined) seqMap.delete(scope)
        else seqMap.set(scope, oldest)
        const hasMore = payload.hasMore ?? true
        loadMap.set(scope, {
          state: hasMore ? 'idle' : 'exhausted',
          inflightGeneration: null,
          hasMore,
        })
      } else if (oldest !== undefined) {
        const prev = seqMap.get(scope)
        if (prev === undefined || oldest < prev) seqMap.set(scope, oldest)
      }

      const turnStatuses = nextTurnStatuses(state.turnStatusByScope, scope, payload.turnStatus)
      return {
        stampByScope: stamps,
        messagesByApp: byApp,
        minSeqByScope: seqMap,
        loadOlderByScope: loadMap,
        turnStatusByScope: turnStatuses,
      }
    })
  },

  applyChatDelta: (scope, stamp, payload, onGap) => {
    const local = get().stampByScope.get(scope)
    if (
      !local ||
      local.epoch !== stamp.epoch ||
      local.generation !== stamp.generation ||
      stamp.revision !== local.revision + 1
    ) {
      onGap()
      return false
    }
    const appId = scopeToChatKey(scope)
    set((state) => {
      const stamps = new Map(state.stampByScope)
      stamps.set(scope, stamp)
      const byApp = new Map(state.messagesByApp)
      byApp.set(
        appId,
        mergeWindow(state.messagesByApp.get(appId), payload.messages.slice(-CHAT_LOG_CAP), true),
      )
      const turnStatuses = nextTurnStatuses(state.turnStatusByScope, scope, payload.turnStatus)
      return { stampByScope: stamps, messagesByApp: byApp, turnStatusByScope: turnStatuses }
    })
    return true
  },
}))
