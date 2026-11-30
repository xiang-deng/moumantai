import { describe, it, expect, beforeEach, vi } from 'vitest'
import { create } from '@bufbuild/protobuf'
import {
  ChatHistoryMsgSchema,
  ChatRole,
  ChatWindowEntrySchema,
  ErrorMessageSchema,
  TurnStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import { applyHelloOk, applyServerError } from '../../src/App'
import {
  CHAT_LOG_CAP,
  chatEntryToDisplay,
  chatPending,
  preDraftKey,
  useChatStore,
} from '../../src/stores/chat-store'
import type { WebSocketTransport } from '../../src/transport/ws-transport'

/**
 * "Load older messages" and the thinking indicator, both of which were dead.
 *
 * Paging was keyed on a `conversationId` that nothing on the projection path
 * ever set, so every `ChatHistoryMsg` looked stale and was thrown away; the
 * `beforeSeq` cursor was never seeded either, and `hasMore` sat at its
 * optimistic default so "Beginning of conversation" was unreachable. The one
 * primitive both now key on is the stamp `generation`.
 *
 * `turn_status` arrived on every snapshot and delta and was read by nobody.
 */

const SCOPE = 'app:spend-tracker'
const APP = 'spend-tracker'
// Paging state is keyed by the scope itself — the key ChatScreen reads.
const KEY = SCOPE

const stamp = (epoch: number, generation: number, revision: number) => ({
  epoch,
  generation,
  revision,
})

function entry(id: string, seq: number, role: ChatRole = ChatRole.USER, text = id) {
  return create(ChatWindowEntrySchema, {
    id,
    seq: BigInt(seq),
    role,
    text,
    createdAt: '2026-04-25T12:00:00Z',
  })
}

function history(entries: ReturnType<typeof entry>[], hasMore: boolean) {
  return create(ChatHistoryMsgSchema, {
    scope: SCOPE,
    conversationId: 'ignored-since-the-fix',
    entries,
    hasMore,
  })
}

/** Records what the store asked the transport to fetch. */
function fakeTransport() {
  const calls: { scope: string; beforeSeq: bigint; limit: number }[] = []
  const transport = {
    sendFetchOlder: (scope: string, beforeSeq: bigint, limit: number) => {
      calls.push({ scope, beforeSeq, limit })
      return true
    },
  } as unknown as WebSocketTransport
  return { transport, calls }
}

function reset() {
  useChatStore.setState({
    messagesByApp: new Map(),
    stampByScope: new Map(),
    pendingByApp: new Map(),
    minSeqByScope: new Map(),
    loadOlderByScope: new Map(),
    turnStatusByScope: new Map(),
  })
}

describe('chatEntryToDisplay keeps the wire seq', () => {
  beforeEach(reset)

  it('carries seq through, so a display row can be placed in the log', () => {
    expect(chatEntryToDisplay(entry('a', 40)).seq).toBe(40n)
  })
})

describe('a snapshot seeds the load-older state machine', () => {
  beforeEach(reset)

  it('takes the cursor from entries[0].seq and the state from has_more', () => {
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m1', 40), entry('m2', 41)].map(chatEntryToDisplay),
      hasMore: true,
    })

    expect(useChatStore.getState().minSeqByScope.get(KEY)).toBe(40n)
    expect(useChatStore.getState().loadOlderByScope.get(KEY)?.state).toBe('idle')
  })

  it('has_more=false lands straight in `exhausted` — the beginning is reachable', () => {
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m1', 1)].map(chatEntryToDisplay),
      hasMore: false,
    })

    expect(useChatStore.getState().loadOlderByScope.get(KEY)?.state).toBe('exhausted')
  })

  it('an empty window clears the cursor rather than pinning it at 0', () => {
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [],
      hasMore: false,
    })
    expect(useChatStore.getState().minSeqByScope.get(KEY)).toBeUndefined()
  })
})

describe('load older round trip', () => {
  beforeEach(reset)

  it('fetches with the seeded cursor and prepends the page', () => {
    const { transport, calls } = fakeTransport()
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m3', 42), entry('m4', 43)].map(chatEntryToDisplay),
      hasMore: true,
    })

    useChatStore.getState().loadOlder(SCOPE, transport)
    expect(calls).toEqual([{ scope: SCOPE, beforeSeq: 42n, limit: 50 }])
    expect(useChatStore.getState().loadOlderByScope.get(KEY)?.state).toBe('loading')

    useChatStore.getState().handleChatHistory(history([entry('m1', 40), entry('m2', 41)], true))

    expect(
      useChatStore
        .getState()
        .getMessages(APP)
        .map((m) => m.id),
    ).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(useChatStore.getState().minSeqByScope.get(KEY)).toBe(40n)
    expect(useChatStore.getState().loadOlderByScope.get(KEY)?.state).toBe('idle')
  })

  it('the last page flips the state machine to exhausted', () => {
    const { transport } = fakeTransport()
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m3', 42)].map(chatEntryToDisplay),
      hasMore: true,
    })
    useChatStore.getState().loadOlder(SCOPE, transport)
    useChatStore.getState().handleChatHistory(history([entry('m1', 40)], false))

    expect(useChatStore.getState().loadOlderByScope.get(KEY)?.state).toBe('exhausted')
  })

  it('with no snapshot yet the cursor is 0 — "the newest page" to the host', () => {
    const { transport, calls } = fakeTransport()
    useChatStore.getState().loadOlder(SCOPE, transport)
    expect(calls[0]?.beforeSeq).toBe(0n)
  })

  it('a second scroll while loading is a no-op', () => {
    const { transport, calls } = fakeTransport()
    useChatStore.getState().loadOlder(SCOPE, transport)
    useChatStore.getState().loadOlder(SCOPE, transport)
    expect(calls).toHaveLength(1)
  })

  it('an exhausted scope stops fetching', () => {
    const { transport, calls } = fakeTransport()
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m1', 1)].map(chatEntryToDisplay),
      hasMore: false,
    })
    useChatStore.getState().loadOlder(SCOPE, transport)
    expect(calls).toHaveLength(0)
  })

  it('dedupes by id when a page overlaps the window', () => {
    const { transport } = fakeTransport()
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m2', 41)].map(chatEntryToDisplay),
      hasMore: true,
    })
    useChatStore.getState().loadOlder(SCOPE, transport)
    useChatStore.getState().handleChatHistory(history([entry('m1', 40), entry('m2', 41)], true))

    expect(
      useChatStore
        .getState()
        .getMessages(APP)
        .map((m) => m.id),
    ).toEqual(['m1', 'm2'])
  })
})

describe('a page that can no longer come does not wedge "loading"', () => {
  beforeEach(reset)

  const seeded = () =>
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m3', 42)].map(chatEntryToDisplay),
      hasMore: true,
    })
  const state = () => useChatStore.getState().loadOlderByScope.get(KEY)?.state

  it('a request dropped while offline never enters loading', () => {
    seeded()
    let online = false
    const calls: bigint[] = []
    const transport = {
      sendFetchOlder: (_scope: string, beforeSeq: bigint) => {
        calls.push(beforeSeq)
        return online
      },
    } as unknown as WebSocketTransport

    useChatStore.getState().loadOlder(SCOPE, transport)
    expect(state()).toBe('idle')

    // The next scroll, back online, asks again.
    online = true
    useChatStore.getState().loadOlder(SCOPE, transport)
    expect(calls).toEqual([42n, 42n])
    expect(state()).toBe('loading')
  })

  it('a reconnect (hello) gives up on the page asked for on the old socket', () => {
    seeded()
    const { transport, calls } = fakeTransport()
    useChatStore.getState().loadOlder(SCOPE, transport)
    expect(state()).toBe('loading')

    applyHelloOk()
    expect(state()).toBe('idle')
    useChatStore.getState().loadOlder(SCOPE, transport)
    expect(calls).toHaveLength(2)
  })

  it('an error in place of the page gives up on it', () => {
    seeded()
    const { transport } = fakeTransport()
    useChatStore.getState().loadOlder(SCOPE, transport)

    applyServerError(create(ErrorMessageSchema, { message: `not subscribed to ${SCOPE}` }))
    expect(state()).toBe('idle')
  })

  it('a page that lands after it was given up on is still discarded', () => {
    seeded()
    const { transport } = fakeTransport()
    useChatStore.getState().loadOlder(SCOPE, transport)
    applyHelloOk()

    useChatStore.getState().handleChatHistory(history([entry('m1', 40)], true))
    expect(
      useChatStore
        .getState()
        .getMessages(APP)
        .map((m) => m.id),
    ).toEqual(['m3'])
  })
})

describe('staleness is keyed on the stamp generation, not a conversation id', () => {
  beforeEach(reset)

  it('a page whose generation was superseded mid-flight is discarded', () => {
    const { transport } = fakeTransport()
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m3', 42)].map(chatEntryToDisplay),
      hasMore: true,
    })
    useChatStore.getState().loadOlder(SCOPE, transport)

    // The scope rebinds (reset / replaced app row) before the page lands.
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 3, 0), {
      messages: [entry('n1', 1)].map(chatEntryToDisplay),
      hasMore: false,
    })
    useChatStore.getState().handleChatHistory(history([entry('m1', 40)], true))

    expect(
      useChatStore
        .getState()
        .getMessages(APP)
        .map((m) => m.id),
    ).toEqual(['n1'])
    // The rebinding snapshot's own state wins; the stale page did not reopen it.
    expect(useChatStore.getState().loadOlderByScope.get(KEY)?.state).toBe('exhausted')
  })

  it('a page nobody asked for is discarded', () => {
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m3', 42)].map(chatEntryToDisplay),
      hasMore: true,
    })
    useChatStore.getState().handleChatHistory(history([entry('m1', 40)], true))

    expect(
      useChatStore
        .getState()
        .getMessages(APP)
        .map((m) => m.id),
    ).toEqual(['m3'])
  })

  it('the old behaviour still holds: a rebind resets the cursor', () => {
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m3', 42)].map(chatEntryToDisplay),
      hasMore: true,
    })
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(8, 2, 0), {
      messages: [entry('n9', 90)].map(chatEntryToDisplay),
      hasMore: true,
    })
    expect(useChatStore.getState().minSeqByScope.get(KEY)).toBe(90n)
  })
})

describe('a paged-in page survives the next window', () => {
  beforeEach(reset)

  it('a delta keeps rows older than its own first seq', () => {
    const { transport } = fakeTransport()
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m3', 42)].map(chatEntryToDisplay),
      hasMore: true,
    })
    useChatStore.getState().loadOlder(SCOPE, transport)
    useChatStore.getState().handleChatHistory(history([entry('m1', 40), entry('m2', 41)], false))

    const applied = useChatStore
      .getState()
      .applyChatDelta(
        SCOPE,
        stamp(7, 2, 12),
        { messages: [entry('m3', 42), entry('m4', 43)].map(chatEntryToDisplay) },
        () => {
          throw new Error('unexpected gap')
        },
      )

    expect(applied).toBe(true)
    expect(
      useChatStore
        .getState()
        .getMessages(APP)
        .map((m) => m.id),
    ).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('several loaded pages survive the next window — the log holds more than two windows', () => {
    const { transport } = fakeTransport()
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `m${String(from + i)}`)
    const rows = (from: number, to: number) => ids(from, to).map((id, i) => entry(id, from + i))
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: rows(150, 200).map(chatEntryToDisplay),
      hasMore: true,
    })
    for (const from of [100, 50, 0]) {
      useChatStore.getState().loadOlder(SCOPE, transport)
      useChatStore.getState().handleChatHistory(history(rows(from, from + 50), from > 0))
    }

    useChatStore
      .getState()
      .applyChatDelta(
        SCOPE,
        stamp(7, 2, 12),
        { messages: [...rows(151, 200), entry('m200', 200)].map(chatEntryToDisplay) },
        () => {
          throw new Error('unexpected gap')
        },
      )

    const held = useChatStore
      .getState()
      .getMessages(APP)
      .map((m) => m.id)
    expect(held).toHaveLength(201)
    expect(held[0]).toBe('m0')
  })

  it('a page that would overflow the log keeps its newest rows and ends paging', () => {
    const { transport } = fakeTransport()
    const rows = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => entry(`m${String(from + i)}`, from + i))
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: rows(460, 510).map(chatEntryToDisplay),
      hasMore: true,
    })
    useChatStore.getState().loadOlder(SCOPE, transport)
    useChatStore.getState().handleChatHistory(history(rows(0, 460), true))

    const held = useChatStore.getState().getMessages(APP)
    expect(held).toHaveLength(CHAT_LOG_CAP)
    expect(held[0]!.id).toBe('m10')
    expect(useChatStore.getState().loadOlderByScope.get(SCOPE)?.state).toBe('exhausted')
    expect(useChatStore.getState().minSeqByScope.get(SCOPE)).toBe(10n)
  })

  it('a rebinding snapshot drops the paged prefix — it belongs to another log', () => {
    const { transport } = fakeTransport()
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [entry('m3', 42)].map(chatEntryToDisplay),
      hasMore: true,
    })
    useChatStore.getState().loadOlder(SCOPE, transport)
    useChatStore.getState().handleChatHistory(history([entry('m1', 40)], false))

    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 3, 0), {
      messages: [entry('n1', 1)].map(chatEntryToDisplay),
      hasMore: false,
    })

    expect(
      useChatStore
        .getState()
        .getMessages(APP)
        .map((m) => m.id),
    ).toEqual(['n1'])
  })
})

describe('the thinking indicator follows the server turn status', () => {
  beforeEach(reset)

  it('local optimistic pending shows until the first server frame', () => {
    useChatStore.getState().setPending(APP, true)
    expect(chatPending(useChatStore.getState(), APP)).toBe(true)
  })

  it('a RUNNING snapshot makes a device that never sent the prompt think', () => {
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [],
      turnStatus: TurnStatus.RUNNING,
    })
    expect(chatPending(useChatStore.getState(), APP)).toBe(true)
  })

  it('a COMPLETED delta clears it even with the local flag still set', () => {
    useChatStore.getState().setPending(APP, true)
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [],
      turnStatus: TurnStatus.RUNNING,
    })
    useChatStore
      .getState()
      .applyChatDelta(
        SCOPE,
        stamp(7, 2, 12),
        { messages: [entry('m1', 1)].map(chatEntryToDisplay), turnStatus: TurnStatus.COMPLETED },
        vi.fn(),
      )

    expect(useChatStore.getState().turnStatusByScope.get(SCOPE)).toBe(TurnStatus.COMPLETED)
    expect(chatPending(useChatStore.getState(), APP)).toBe(false)
  })

  it('UNSPECIFIED is "the server said nothing" — the local flag still governs', () => {
    useChatStore.getState().setPending(APP, true)
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [],
      turnStatus: TurnStatus.UNSPECIFIED,
    })

    expect(useChatStore.getState().turnStatusByScope.has(SCOPE)).toBe(false)
    expect(chatPending(useChatStore.getState(), APP)).toBe(true)
  })

  it('the pre-draft dev thread has no projection, so it stays on the local flag', () => {
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [],
      turnStatus: TurnStatus.COMPLETED,
    })
    useChatStore.getState().setPending(preDraftKey(APP), true)

    expect(chatPending(useChatStore.getState(), preDraftKey(APP))).toBe(true)
  })

  it("a draft's dev thread follows its own edit scope's turn status", () => {
    const edit = 'edit:0b8f3c2e-1d4a-4f6b-9c7e-2a5d8e1f3b60'
    useChatStore.getState().applyChatSnapshot(edit, stamp(7, 1, 0), {
      messages: [],
      turnStatus: TurnStatus.RUNNING,
    })

    expect(chatPending(useChatStore.getState(), edit)).toBe(true)
    // The app's own chat is a different conversation.
    expect(chatPending(useChatStore.getState(), APP)).toBe(false)
  })

  it('a FAILED turn is not thinking', () => {
    useChatStore.getState().applyChatSnapshot(SCOPE, stamp(7, 2, 11), {
      messages: [],
      turnStatus: TurnStatus.FAILED,
    })
    expect(chatPending(useChatStore.getState(), APP)).toBe(false)
  })
})
