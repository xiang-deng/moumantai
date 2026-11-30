import { describe, it, expect, beforeEach, vi } from 'vitest'
import { create } from '@bufbuild/protobuf'
import {
  ChatRole,
  ChatWindowEntrySchema,
  TurnStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import { chatEntryToDisplay, useChatStore } from '../../src/stores/chat-store'

/**
 * The chat projection is the one resource that publishes deltas, so the
 * stamp arithmetic lives here: a delta applies only at `revision + 1` of the
 * same `(epoch, generation)`; anything else is a gap and the client must ask
 * for a snapshot instead of rendering a hole.
 */

function entry(id: string, seq: number, role: ChatRole, text: string, createdAt?: string) {
  return create(ChatWindowEntrySchema, {
    id,
    seq: BigInt(seq),
    role,
    text,
    ...(createdAt ? { createdAt } : {}),
  })
}

const stamp = (epoch: number, generation: number, revision: number) => ({
  epoch,
  generation,
  revision,
})

describe('chatEntryToDisplay', () => {
  it('maps every wire role onto a display role and keeps the server timestamp', () => {
    expect(chatEntryToDisplay(entry('a', 1, ChatRole.USER, 'hi', '2026-04-25T12:00:00Z'))).toEqual({
      id: 'a',
      // `seq` rides along: it is the cursor "load older" pages against, and how
      // a locally-paged row is told from the server's current window.
      seq: 1n,
      role: 'user',
      text: 'hi',
      timestamp: '2026-04-25T12:00:00Z',
      status: 'sent',
    })
    expect(chatEntryToDisplay(entry('b', 2, ChatRole.SYSTEM, 'ran')).role).toBe('system')
    expect(chatEntryToDisplay(entry('c', 3, ChatRole.ASSISTANT, 'ok')).role).toBe('assistant')
    // UNSPECIFIED is not a role a renderer can show; assistant is the safe read.
    expect(chatEntryToDisplay(entry('d', 4, ChatRole.UNSPECIFIED, '?')).role).toBe('assistant')
  })

  it('falls back to a synthetic timestamp when the server omitted one', () => {
    const display = chatEntryToDisplay(entry('e', 5, ChatRole.USER, 'x'))
    expect(Number.isNaN(Date.parse(display.timestamp))).toBe(false)
  })
})

describe('chat store snapshot / delta / gap', () => {
  beforeEach(() => {
    useChatStore.setState({
      messagesByApp: new Map(),
      stampByScope: new Map(),
      pendingByApp: new Map(),
    })
  })

  it('a snapshot replaces the window wholesale and records the stamp', () => {
    const store = useChatStore.getState()
    store.applyChatSnapshot('app:spend-tracker', stamp(7, 2, 11), {
      messages: [entry('m1', 40, ChatRole.USER, 'a'), entry('m2', 41, ChatRole.ASSISTANT, 'b')].map(
        chatEntryToDisplay,
      ),
      throughSessionSeq: 41,
    })
    expect(
      useChatStore
        .getState()
        .getMessages('spend-tracker')
        .map((m) => m.id),
    ).toEqual(['m1', 'm2'])
    expect(useChatStore.getState().stampByScope.get('app:spend-tracker')).toEqual(stamp(7, 2, 11))
  })

  it('a delta at revision + 1 applies without asking for a snapshot', () => {
    const onGap = vi.fn()
    const store = useChatStore.getState()
    store.applyChatSnapshot('home', stamp(7, 2, 11), { messages: [] })
    const applied = store.applyChatDelta(
      'home',
      stamp(7, 2, 12),
      { messages: [entry('m3', 42, ChatRole.ASSISTANT, 'c')].map(chatEntryToDisplay) },
      onGap,
    )
    // The caller settles the turn only when the window was actually applied.
    expect(applied).toBe(true)
    expect(onGap).not.toHaveBeenCalled()
    expect(
      useChatStore
        .getState()
        .getMessages('home')
        .map((m) => m.id),
    ).toEqual(['m3'])
    expect(useChatStore.getState().stampByScope.get('home')).toEqual(stamp(7, 2, 12))
  })

  it('a skipped revision is a gap: nothing is applied and a snapshot is requested', () => {
    const onGap = vi.fn()
    const store = useChatStore.getState()
    store.applyChatSnapshot('home', stamp(7, 2, 11), {
      messages: [entry('m1', 40, ChatRole.USER, 'a')].map(chatEntryToDisplay),
    })
    const applied = store.applyChatDelta(
      'home',
      stamp(7, 2, 14),
      { messages: [entry('m9', 99, ChatRole.ASSISTANT, 'z')].map(chatEntryToDisplay) },
      onGap,
    )
    expect(applied).toBe(false)
    expect(onGap).toHaveBeenCalledTimes(1)
    expect(
      useChatStore
        .getState()
        .getMessages('home')
        .map((m) => m.id),
    ).toEqual(['m1'])
    expect(useChatStore.getState().stampByScope.get('home')).toEqual(stamp(7, 2, 11))
  })

  it('a new epoch or generation is a gap too — the server rebound the scope', () => {
    const onGap = vi.fn()
    const store = useChatStore.getState()
    store.applyChatSnapshot('home', stamp(7, 2, 11), { messages: [] })
    store.applyChatDelta('home', stamp(8, 2, 12), { messages: [] }, onGap)
    store.applyChatDelta('home', stamp(7, 3, 12), { messages: [] }, onGap)
    expect(onGap).toHaveBeenCalledTimes(2)
  })

  it('a delta before any snapshot is a gap', () => {
    const onGap = vi.fn()
    useChatStore.getState().applyChatDelta('home', stamp(7, 2, 1), { messages: [] }, onGap)
    expect(onGap).toHaveBeenCalledTimes(1)
  })
})

describe('chatEntryToDisplay — terminal turn status', () => {
  /**
   * The host projects `TurnStatus.FAILED` and a `failure_reason` onto the wire
   * (`wire.ts` maps `command/done` outcome -> status). The client hardcoded
   * `status: 'sent'` and read neither, so a UI-action command that failed
   * server-side rendered as an ordinary successful message once the session
   * reloaded — the tap-time toast was the only evidence it had gone wrong, and
   * it died with the session.
   */
  function withStatus(status?: TurnStatus, failureReason?: string) {
    return chatEntryToDisplay(
      create(ChatWindowEntrySchema, {
        id: 'r',
        seq: 1n,
        role: ChatRole.ASSISTANT,
        text: 'ran the tool',
        createdAt: '2026-04-25T12:00:00Z',
        ...(status !== undefined ? { status } : {}),
        ...(failureReason ? { failureReason } : {}),
      }),
    )
  }

  it.each([
    ['FAILED', TurnStatus.FAILED],
    ['TIMED_OUT', TurnStatus.TIMED_OUT],
    ['ABORTED', TurnStatus.ABORTED],
  ])('renders %s as an error row', (_label, status) => {
    expect(withStatus(status).status).toBe('error')
  })

  it('surfaces the failure reason so the bubble can say what went wrong', () => {
    expect(withStatus(TurnStatus.FAILED, 'tool_timeout').failureReason).toBe('tool_timeout')
  })

  it.each([
    ['COMPLETED', TurnStatus.COMPLETED],
    // In-flight, not failed — treating "not COMPLETED" as failure would paint
    // a running turn red.
    ['RUNNING', TurnStatus.RUNNING],
    ['PENDING', TurnStatus.PENDING],
  ])('leaves %s as a normal row', (_label, status) => {
    expect(withStatus(status).status).toBe('sent')
  })

  it('leaves a row with no status claim alone', () => {
    const row = withStatus(undefined)
    expect(row.status).toBe('sent')
    expect(row.failureReason).toBeUndefined()
  })
})
