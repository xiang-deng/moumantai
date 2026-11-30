import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import {
  ChatRole,
  ClientMessageSchema,
  CloseCode,
  ProjectionResourceKind,
  ServerMessageSchema,
  UiActionStatus,
  VoiceStateValue,
} from '@moumantai/protocol/generated/moumantai/v1'
import { WebSocketTransport, type SendDroppedKind } from '../../src/transport/ws-transport'

/**
 * The transport, driven against a fake `WebSocket`.
 *
 * Everything the client does with the host goes through this class and none of
 * it had a test: the reconnect schedule, the pairing poll burst, the
 * frame-to-callback fan-out, and what happens to a send issued while the socket
 * is down. Those are exactly the paths a user hits on a flaky network and the
 * ones nobody exercises by hand.
 */

const URL = 'ws://transport.test'

interface Sent {
  bytes: Uint8Array
}

/** Minimal `WebSocket` stand-in; every instance is recorded for assertions. */
class FakeWebSocket {
  static OPEN = 1
  static instances: FakeWebSocket[] = []

  readyState = 0
  binaryType = 'blob'
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  readonly sent: Sent[] = []
  closed = false

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    FakeWebSocket.instances.push(this)
  }

  send(bytes: Uint8Array): void {
    this.sent.push({ bytes })
  }

  close(): void {
    this.closed = true
  }

  /** Drive the handshake the way a real socket would. */
  open(): void {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  /** Deliver a server frame. */
  deliver(bytes: Uint8Array): void {
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    this.onmessage?.({ data: buf })
  }

  /** Drop the connection with a close code. */
  drop(code = 1006): void {
    this.readyState = 3
    this.onclose?.({ code })
  }
}

function serverFrame(init: Parameters<typeof create<typeof ServerMessageSchema>>[1]): Uint8Array {
  return toBinary(ServerMessageSchema, create(ServerMessageSchema, init))
}

/** The socket the transport most recently created. */
function latest(): FakeWebSocket {
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  if (!ws) throw new Error('no socket was created')
  return ws
}

function connected(): { transport: WebSocketTransport; socket: FakeWebSocket } {
  const transport = new WebSocketTransport(URL)
  transport.connect({ width: 414, height: 896 })
  const socket = latest()
  socket.open()
  return { transport, socket }
}

beforeEach(() => {
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('handshake', () => {
  it('asks for the moumantai subprotocol and sends ClientHello on open', () => {
    const { socket } = connected()

    expect(socket.url).toBe(URL)
    expect(socket.protocols).toEqual(['moumantai.v1.proto'])
    expect(socket.binaryType).toBe('arraybuffer')
    expect(socket.sent).toHaveLength(1)
  })

  it('refuses a URL that is not ws:// or wss:// instead of throwing', () => {
    const transport = new WebSocketTransport('http://nope.test')
    const closed = vi.fn()
    transport.onClose(closed)
    transport.connect({ width: 1, height: 1 })

    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(closed).toHaveBeenCalledTimes(1)
    // Suppressed reconnect: a bad URL will not fix itself on a timer.
    vi.advanceTimersByTime(120_000)
    expect(FakeWebSocket.instances).toHaveLength(0)
  })
})

describe('reconnect backoff', () => {
  it('doubles from 1s and caps at 30s', () => {
    const { socket } = connected()
    // 1s, 2s, 4s, 8s, 16s, then the 30s cap twice.
    const schedule = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]
    let live = socket

    for (const [i, delay] of schedule.entries()) {
      const before = FakeWebSocket.instances.length
      live.drop()
      vi.advanceTimersByTime(delay - 1)
      expect(FakeWebSocket.instances.length, `attempt ${i} fired early`).toBe(before)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances.length, `attempt ${i} never fired`).toBe(before + 1)
      live = latest()
    }
  })

  it('a successful open resets the schedule to 1s', () => {
    const { socket } = connected()
    socket.drop()
    vi.advanceTimersByTime(1_000)
    latest().drop()
    vi.advanceTimersByTime(2_000)

    // Third socket opens successfully → the next drop waits 1s again.
    latest().open()
    const before = FakeWebSocket.instances.length
    latest().drop()
    vi.advanceTimersByTime(1_000)
    expect(FakeWebSocket.instances.length).toBe(before + 1)
  })

  it('disconnect() stops reconnecting', () => {
    const { transport, socket } = connected()
    transport.disconnect()
    socket.drop()
    vi.advanceTimersByTime(120_000)

    expect(FakeWebSocket.instances).toHaveLength(1)
  })
})

describe('pairing burst', () => {
  it('a PAIRING_REQUIRED close polls at a fixed 4s and reports the code', () => {
    const { transport, socket } = connected()
    const pairing = vi.fn()
    const closed = vi.fn()
    transport.onPairingRequired(pairing)
    transport.onClose(closed)

    socket.drop(CloseCode.PAIRING_REQUIRED)

    expect(pairing).toHaveBeenCalledWith(transport.pairingCode)
    // 4008 is not a fault: the ordinary "disconnected" path must not fire.
    expect(closed).not.toHaveBeenCalled()

    for (let i = 0; i < 3; i++) {
      const before = FakeWebSocket.instances.length
      vi.advanceTimersByTime(3_999)
      expect(FakeWebSocket.instances.length).toBe(before)
      vi.advanceTimersByTime(1)
      expect(FakeWebSocket.instances.length).toBe(before + 1)
      latest().drop(CloseCode.PAIRING_REQUIRED)
    }
  })

  it('the burst is bounded — after ~2 min it reports exhausted and stops', () => {
    const { transport, socket } = connected()
    const exhausted = vi.fn()
    transport.onPairingExhausted(exhausted)

    socket.drop(CloseCode.PAIRING_REQUIRED)
    // Poll until the 120s burst deadline elapses.
    for (let elapsed = 0; elapsed < 140_000 && !exhausted.mock.calls.length; elapsed += 4_000) {
      vi.advanceTimersByTime(4_000)
      const live = latest()
      if (!live.closed && live.readyState !== 3) live.drop(CloseCode.PAIRING_REQUIRED)
    }

    expect(exhausted).toHaveBeenCalled()
    const settled = FakeWebSocket.instances.length
    vi.advanceTimersByTime(60_000)
    expect(FakeWebSocket.instances.length).toBe(settled)
  })

  it('retryPairing() re-arms the burst immediately', () => {
    const { transport, socket } = connected()
    transport.onPairingExhausted(() => {})
    socket.drop(CloseCode.PAIRING_REQUIRED)
    vi.advanceTimersByTime(4_000)
    const reconnected = latest()
    reconnected.drop(CloseCode.PAIRING_REQUIRED)

    const before = FakeWebSocket.instances.length
    transport.retryPairing()
    expect(FakeWebSocket.instances.length).toBe(before + 1)
  })

  it('the pairing code is the last 4 hex of the device id, uppercased', () => {
    const { transport } = connected()
    expect(transport.pairingCode).toMatch(/^[0-9A-F]{4}$/)
  })
})

describe('dispatch fan-out', () => {
  it('routes each ServerMessage case to its own listener', () => {
    const { transport, socket } = connected()

    const helloOk = vi.fn()
    const appList = vi.fn()
    const faceList = vi.fn()
    const faceUpdate = vi.fn()
    const navigate = vi.fn()
    const error = vi.fn()
    const chatHistory = vi.fn()
    const voiceState = vi.fn()
    const snapshot = vi.fn()
    const delta = vi.fn()
    const uiActionResult = vi.fn()
    const uiActionEscalated = vi.fn()
    const draftStateChanged = vi.fn()
    const chatTodosUpdate = vi.fn()

    transport.onHelloOk(helloOk)
    transport.onAppList(appList)
    transport.onFaceList(faceList)
    transport.onFaceUpdate(faceUpdate)
    transport.onNavigate(navigate)
    transport.onError(error)
    transport.onChatHistory(chatHistory)
    transport.onVoiceState(voiceState)
    transport.onProjectionSnapshot(snapshot)
    transport.onProjectionDelta(delta)
    transport.onUiActionResult(uiActionResult)
    transport.onUiActionEscalated(uiActionEscalated)
    transport.onDraftStateChanged(draftStateChanged)
    transport.onChatTodosUpdate(chatTodosUpdate)

    socket.deliver(serverFrame({ payload: { case: 'helloOk', value: { sessionId: 's-1' } } }))
    socket.deliver(serverFrame({ payload: { case: 'appList', value: { apps: [] } } }))
    socket.deliver(
      serverFrame({ payload: { case: 'faceList', value: { appId: 'spend-tracker' } } }),
    )
    socket.deliver(
      serverFrame({
        payload: { case: 'faceUpdate', value: { appId: 'spend-tracker', faceId: 'today' } },
      }),
    )
    socket.deliver(
      serverFrame({ payload: { case: 'navigate', value: { appId: 'a', faceId: 'f' } } }),
    )
    socket.deliver(serverFrame({ payload: { case: 'error', value: { message: 'boom' } } }))
    socket.deliver(serverFrame({ payload: { case: 'chatHistory', value: { scope: 'home' } } }))
    socket.deliver(
      serverFrame({ payload: { case: 'voiceState', value: { state: VoiceStateValue.LISTENING } } }),
    )
    socket.deliver(
      serverFrame({
        payload: {
          case: 'projectionSnapshot',
          value: {
            resource: { kind: ProjectionResourceKind.CHAT, scope: 'home' },
            payload: { case: 'chat', value: { entries: [] } },
          },
        },
      }),
    )
    socket.deliver(
      serverFrame({
        payload: {
          case: 'projectionDelta',
          value: {
            resource: { kind: ProjectionResourceKind.CHAT, scope: 'home' },
            payload: { case: 'chat', value: { entries: [] } },
          },
        },
      }),
    )
    socket.deliver(
      serverFrame({
        payload: {
          case: 'uiActionResult',
          value: { clientCommandId: 'c-1', status: UiActionStatus.OK },
        },
      }),
    )
    socket.deliver(
      serverFrame({ payload: { case: 'uiActionEscalated', value: { scope: 'home' } } }),
    )
    socket.deliver(
      serverFrame({
        payload: { case: 'draftStateChanged', value: { draft: { draftId: 'd-1' } } },
      }),
    )
    socket.deliver(serverFrame({ payload: { case: 'chatTodosUpdate', value: { scope: 'home' } } }))

    expect(helloOk).toHaveBeenCalledTimes(1)
    expect(transport.getSessionId()).toBe('s-1')
    expect(appList).toHaveBeenCalledTimes(1)
    expect(faceList).toHaveBeenCalledTimes(1)
    expect(faceUpdate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledTimes(1)
    expect(chatHistory).toHaveBeenCalledTimes(1)
    expect(voiceState).toHaveBeenCalledTimes(1)
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(delta).toHaveBeenCalledTimes(1)
    expect(uiActionResult).toHaveBeenCalledTimes(1)
    expect(uiActionEscalated).toHaveBeenCalledTimes(1)
    expect(draftStateChanged).toHaveBeenCalledTimes(1)
    expect(chatTodosUpdate).toHaveBeenCalledTimes(1)
  })

  it('the legacy chat frames are dropped, not fanned out', () => {
    const { transport, socket } = connected()
    const snapshot = vi.fn()
    const delta = vi.fn()
    transport.onProjectionSnapshot(snapshot)
    transport.onProjectionDelta(delta)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    socket.deliver(
      serverFrame({
        payload: { case: 'chat', value: { id: 'm1', scope: 'home', role: ChatRole.USER } },
      }),
    )
    socket.deliver(serverFrame({ payload: { case: 'chatWindow', value: { scope: 'home' } } }))

    // v2 renders from the projection; a leftover chat frame is tolerated by
    // being ignored (spec.md "Constraints"), never by double-rendering — and
    // not reported as an unknown variant either.
    expect(snapshot).not.toHaveBeenCalled()
    expect(delta).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('an undecodable frame is logged, not swallowed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { socket } = connected()

    // Field 1 as a varint where ServerMessage.payload expects a submessage.
    socket.deliver(new Uint8Array([0x0a, 0x7f, 0x7f, 0x7f]))

    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0]?.[0])).toContain('undecodable')
    warn.mockRestore()
  })

  it('an unsubscribed listener stops receiving', () => {
    const { transport, socket } = connected()
    const appList = vi.fn()
    const off = transport.onAppList(appList)

    socket.deliver(serverFrame({ payload: { case: 'appList', value: { apps: [] } } }))
    off()
    socket.deliver(serverFrame({ payload: { case: 'appList', value: { apps: [] } } }))

    expect(appList).toHaveBeenCalledTimes(1)
  })
})

describe('sends while the socket is down', () => {
  function droppedKinds(): { transport: WebSocketTransport; kinds: SendDroppedKind[] } {
    const transport = new WebSocketTransport(URL)
    const kinds: SendDroppedKind[] = []
    transport.onSendDropped((kind) => kinds.push(kind))
    transport.connect({ width: 1, height: 1 })
    latest().drop()
    return { transport, kinds }
  }

  it('classifies the drop so the toast can say what was lost', () => {
    const { transport, kinds } = droppedKinds()

    transport.sendInvokeAction('add-entry-btn', undefined, 'today', 'c-1')
    transport.sendChatInput('home', 'hello')
    transport.sendViewing('home')
    transport.sendFetchOlder('home', 0n)
    transport.sendResetConversation('home')

    expect(kinds).toEqual(['invokeAction', 'chatInput', 'other', 'other', 'other'])
  })

  it('nothing reaches the wire from a closed socket', () => {
    const { transport } = droppedKinds()
    const socket = FakeWebSocket.instances[0]!
    const before = socket.sent.length

    transport.sendChatInput('home', 'hello')

    expect(socket.sent).toHaveLength(before)
  })

  it('a connected socket sends instead of dropping', () => {
    const { transport, socket } = connected()
    const dropped = vi.fn()
    transport.onSendDropped(dropped)
    const before = socket.sent.length

    transport.sendChatInput('home', 'hello')

    expect(dropped).not.toHaveBeenCalled()
    expect(socket.sent).toHaveLength(before + 1)
  })
})

describe('offline chat queue', () => {
  /**
   * The PWA told the user "message will retry on reconnect" and then threw the
   * message away — there was no buffer anywhere in the client. Android and Wear
   * persist chat sends; even the ESP32 panel keeps a RAM ring for chat text.
   *
   * Only chat is replayed. A tap carries an `appBuild` claim that is stale by
   * the time the socket returns, and a `viewing` announcement would assert a
   * past screen as the current one.
   */
  function chatInputsOn(socket: FakeWebSocket) {
    return socket.sent
      .map((s) => fromBinary(ClientMessageSchema, s.bytes))
      .filter((m) => m.payload.case === 'chatInput')
      .map((m) => m.payload.value as { text: string; clientMsgId: string })
  }

  /** Drop the live socket, then bring a fresh one up through `helloOk`. */
  function reconnect(): FakeWebSocket {
    vi.advanceTimersByTime(60_000)
    const next = latest()
    next.open()
    next.deliver(serverFrame({ payload: { case: 'helloOk', value: { sessionId: 's-2' } } }))
    return next
  }

  it('replays a chat message typed while the socket was down', () => {
    const { transport, socket } = connected()
    socket.drop()

    transport.sendChatInput('home', 'typed while offline', 'local-1')
    expect(chatInputsOn(socket)).toHaveLength(0)

    const next = reconnect()

    expect(chatInputsOn(next).map((c) => c.text)).toEqual(['typed while offline'])
  })

  it('replays with the ORIGINAL clientMsgId so the host dedups it', () => {
    // The host answers a repeat of a known clientMsgId with the current chat
    // window instead of opening a second turn. A fresh id would defeat that.
    const { transport, socket } = connected()
    socket.drop()
    transport.sendChatInput('home', 'hello', 'local-keep-me')

    expect(chatInputsOn(reconnect())[0]?.clientMsgId).toBe('local-keep-me')
  })

  it('does not replay taps or viewing announcements', () => {
    const { transport, socket } = connected()
    socket.drop()

    transport.sendInvokeAction('add-entry-btn', undefined, 'today', 'c-1')
    transport.sendViewing('home')

    const next = reconnect()
    const replayed = next.sent
      .map((s) => fromBinary(ClientMessageSchema, s.bytes))
      .map((m) => m.payload.case)
    expect(replayed).not.toContain('invokeAction')
    // The only `viewing` on the new socket would be a fresh one from the app,
    // which this transport-level test never sends.
    expect(replayed.filter((c) => c === 'viewing')).toHaveLength(0)
  })

  it('keeps the newest 20 and drops the oldest', () => {
    const { transport, socket } = connected()
    socket.drop()

    for (let i = 0; i < 25; i++) transport.sendChatInput('home', `m${i}`, `local-${i}`)

    const texts = chatInputsOn(reconnect()).map((c) => c.text)
    expect(texts).toHaveLength(20)
    expect(texts[0]).toBe('m5')
    expect(texts[19]).toBe('m24')
  })

  it('stamps an offline send with the conversation its scope was last snapshotted on', () => {
    // The host refuses a replay whose conversation moved on (STALE_CONVERSATION)
    // only if the replay says which conversation it was typed in. The id comes
    // from the chat snapshot; nothing else on the wire carries it.
    const { transport, socket } = connected()
    socket.deliver(
      serverFrame({
        payload: {
          case: 'projectionSnapshot',
          value: {
            resource: { kind: ProjectionResourceKind.CHAT, scope: 'home' },
            payload: { case: 'chat', value: { conversationId: 'conv-A' } },
          },
        },
      }),
    )
    socket.drop()

    transport.sendChatInput('home', 'typed while offline', 'local-1')
    transport.sendChatInput('app:other', 'no snapshot for this scope', 'local-2')

    const replayed = reconnect()
      .sent.map((s) => fromBinary(ClientMessageSchema, s.bytes))
      .filter((m) => m.payload.case === 'chatInput')
      .map((m) => m.payload.value as { originConversationId?: string })
    expect(replayed.map((c) => c.originConversationId)).toEqual(['conv-A', undefined])
  })

  it('a live send makes no conversation claim', () => {
    // The claim exists to catch a message that waited out a conversation
    // change; one sent straight away cannot have.
    const { transport, socket } = connected()
    socket.deliver(
      serverFrame({
        payload: {
          case: 'projectionSnapshot',
          value: {
            resource: { kind: ProjectionResourceKind.CHAT, scope: 'home' },
            payload: { case: 'chat', value: { conversationId: 'conv-A' } },
          },
        },
      }),
    )

    transport.sendChatInput('home', 'hello', 'local-1')

    const sent = socket.sent
      .map((s) => fromBinary(ClientMessageSchema, s.bytes))
      .filter((m) => m.payload.case === 'chatInput')
      .map((m) => m.payload.value as { originConversationId?: string })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.originConversationId).toBeUndefined()
  })

  it('still reports the send as dropped so the user sees the toast', () => {
    const transport = new WebSocketTransport(URL)
    const kinds: SendDroppedKind[] = []
    transport.onSendDropped((kind) => kinds.push(kind))
    transport.connect({ width: 1, height: 1 })
    latest().drop()

    transport.sendChatInput('home', 'hello', 'local-1')

    expect(kinds).toEqual(['chatInput'])
  })
})

describe('draft actions', () => {
  const DRAFT = '0b8f3c2e-1d4a-4f6b-9c7e-2a5d8e1f3b60'

  function ackFrame(draftId: string, ok: boolean, error?: string): Uint8Array {
    return serverFrame({
      payload: { case: 'draftActionResult', value: { draftId, ok, ...(error ? { error } : {}) } },
    })
  }

  it('resolves on the DraftActionResult for its own draft, and on no other', async () => {
    const { transport, socket } = connected()
    const settled = vi.fn()
    const pending = transport.sendDraftPromote(DRAFT).then((r) => {
      settled(r)
      return r
    })

    const sent = fromBinary(ClientMessageSchema, socket.sent[socket.sent.length - 1]!.bytes)
    expect(sent.payload.case).toBe('draftPromote')

    socket.deliver(ackFrame('another-draft', false, 'not yours'))
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()

    socket.deliver(ackFrame(DRAFT, true))
    const result = await pending
    expect(result.ok).toBe(true)
    expect(result.draftId).toBe(DRAFT)
  })

  /** The draft requests the socket carried, in order. */
  function draftRequests(socket: FakeWebSocket): string[] {
    return socket.sent
      .map((s) => fromBinary(ClientMessageSchema, s.bytes).payload.case ?? '')
      .filter((c) => c.startsWith('draft') || c === 'previewOptIn')
  }

  it('a second request on the same draft waits for the answer to the first', async () => {
    const { transport, socket } = connected()
    const promote = transport.sendDraftPromote(DRAFT)
    const stop = transport.sendDraftTurnCancel(DRAFT)
    await vi.advanceTimersByTimeAsync(0)

    // The answer names only the draft; with both out, it could not say which.
    expect(draftRequests(socket)).toEqual(['draftPromote'])

    socket.deliver(ackFrame(DRAFT, false, 'a turn is running'))
    expect(await promote).toMatchObject({ ok: false, error: 'a turn is running' })
    await vi.advanceTimersByTimeAsync(0)
    expect(draftRequests(socket)).toEqual(['draftPromote', 'draftTurnCancel'])

    socket.deliver(ackFrame(DRAFT, true))
    expect(await stop).toMatchObject({ ok: true })
  })

  it('a request queued behind one that timed out is sent, and answered, after it', async () => {
    const { transport, socket } = connected()
    const renew = transport.sendPreviewOptIn(DRAFT, true)
    const stop = transport.sendDraftTurnCancel(DRAFT)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(await renew).toMatchObject({ ok: false, error: 'timeout' })
    expect(draftRequests(socket)).toEqual(['previewOptIn', 'draftTurnCancel'])

    socket.deliver(ackFrame(DRAFT, true))
    expect(await stop).toMatchObject({ ok: true })
  })

  it('the old behaviour still holds: requests on different drafts go out at once', () => {
    const { transport, socket } = connected()
    void transport.sendDraftPromote(DRAFT)
    void transport.sendDraftReload('another-draft')

    expect(draftRequests(socket)).toEqual(['draftPromote', 'draftReload'])
  })

  it('resolves { ok: false, error: "timeout" } when no ack comes within 15 s', async () => {
    const { transport } = connected()
    const settled = vi.fn()
    void transport.sendDraftReload(DRAFT).then(settled)

    await vi.advanceTimersByTimeAsync(14_999)
    expect(settled).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({ draftId: DRAFT, ok: false, error: 'timeout' }),
    )
  })
})
