import { beforeEach, describe, expect, it } from 'vitest'
import { create } from '@bufbuild/protobuf'
import {
  ChatRole,
  ChatWindowEntrySchema,
  ErrorMessageSchema,
  ProtocolErrorCode,
} from '@moumantai/protocol/generated/moumantai/v1'
import { applyServerError } from '../../src/App'
import { chatEntryToDisplay, useChatStore } from '../../src/stores/chat-store'

/**
 * A refusal of one chat input names the input (`ErrorMessage.client_msg_id`).
 * The optimistic bubble that input created must end there — otherwise it sits
 * in `sending` forever for a message the host already turned away.
 */

/** A server row of the home conversation, optionally committed from a send. */
function serverRow(id: string, seq: number, clientMsgId?: string) {
  return chatEntryToDisplay(
    create(ChatWindowEntrySchema, {
      id,
      seq: BigInt(seq),
      role: ChatRole.USER,
      text: id,
      createdAt: '2026-09-26T00:00:00Z',
      ...(clientMsgId ? { clientMsgId } : {}),
    }),
  )
}

/** A bootstrap snapshot of `home` — a new epoch, as after a host restart. */
function bootstrap(messages: ReturnType<typeof serverRow>[], generation = 1) {
  useChatStore.getState().applyChatSnapshot(
    'home',
    { epoch: 2, generation, revision: 0 },
    {
      messages,
    },
  )
}

beforeEach(() => {
  useChatStore.setState({
    messagesByApp: new Map(),
    pendingByApp: new Map(),
    stampByScope: new Map(),
  })
  useChatStore.getState().addMessage('home', {
    id: 'local-1',
    role: 'user',
    text: 'typed while offline',
    timestamp: '2026-09-26T00:00:00Z',
    status: 'sending',
  })
  useChatStore.getState().addMessage('home', {
    id: 'local-2',
    role: 'user',
    text: 'another',
    timestamp: '2026-09-26T00:00:01Z',
    status: 'sending',
  })
})

describe('applyServerError', () => {
  it('marks the correlated bubble as failed, with the reason', () => {
    applyServerError(
      create(ErrorMessageSchema, {
        code: ProtocolErrorCode.STALE_CONVERSATION,
        message: 'the conversation moved on while this message was queued',
        clientMsgId: 'local-1',
      }),
    )

    const [refused, other] = useChatStore.getState().getMessages('home')
    expect(refused?.status).toBe('error')
    expect(refused?.failureReason).toBe('the conversation moved on while this message was queued')
    expect(other?.status).toBe('sending')
  })

  it('leaves every bubble alone when the error names no input', () => {
    applyServerError(create(ErrorMessageSchema, { message: 'something else' }))

    expect(
      useChatStore
        .getState()
        .getMessages('home')
        .map((m) => m.status),
    ).toEqual(['sending', 'sending'])
  })
})

describe('an optimistic bubble outlives frames until its send is committed', () => {
  it('a snapshot between the send and its refusal leaves the refusal a bubble to mark', () => {
    // The sends are in flight; the host restarts and the reconnect's bootstrap
    // snapshot lands first. The window knows neither send yet.
    bootstrap([serverRow('r1', 1)])
    applyServerError(
      create(ErrorMessageSchema, {
        code: ProtocolErrorCode.STALE_CONVERSATION,
        message: 'the conversation moved on while this message was queued',
        clientMsgId: 'local-1',
      }),
    )

    const msgs = useChatStore.getState().getMessages('home')
    expect(msgs.map((m) => m.id)).toEqual(['r1', 'local-1', 'local-2'])
    expect(msgs[1]?.status).toBe('error')
    expect(msgs[2]?.status).toBe('sending')
  })

  it('the window row carrying its clientMsgId replaces it', () => {
    bootstrap([serverRow('r1', 1), serverRow('row-2', 2, 'local-1')])

    expect(
      useChatStore
        .getState()
        .getMessages('home')
        .map((m) => m.id),
    ).toEqual(['r1', 'row-2', 'local-2'])
  })

  it('the old behaviour still holds: a rebinding window replaces the server rows', () => {
    useChatStore.setState({ messagesByApp: new Map() })
    bootstrap([serverRow('r1', 1), serverRow('r2', 2)])
    bootstrap([serverRow('r3', 3)], 2)

    expect(
      useChatStore
        .getState()
        .getMessages('home')
        .map((m) => m.id),
    ).toEqual(['r3'])
  })
})
