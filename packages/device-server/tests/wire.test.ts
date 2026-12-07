/**
 * The wire boundary, asserted through real binary frames.
 *
 * Object-literal assertions would pass on a field the encoder silently drops,
 * which is the exact failure this file exists to catch: every case here
 * round-trips `toBinary` → `fromBinary` before it looks at anything.
 *
 * The `turn_status` cases are the 5b protocol increment. Turn status is SERVER
 * state: a second device that never sent the prompt has to render "thinking"
 * from the frame alone (a v1 feature the JSON payload used to carry and the
 * first typed cut dropped).
 */
import { describe, expect, it } from 'vitest'
import { fromBinary, toBinary } from '@bufbuild/protobuf'
import {
  ChatRole,
  DeviceClass,
  DeviceClassSchema,
  ProjectionResourceKind,
  ServerMessageSchema,
  SizeClass,
  TurnStatus,
  UiActionStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import type { ChatEntry, ChatSnapshotFrame, ChatTurnStatus } from '@moumantai/dsh'
import { toWireUiActionResult } from '@moumantai/dsh'
import type { ServerMessage } from '@moumantai/protocol/generated/moumantai/v1'
import {
  chatFrame,
  classifyWidth,
  errorFrame,
  isValidHello,
  uiActionResultFrame,
} from '../src/index.ts'

function roundTrip(msg: ServerMessage) {
  return fromBinary(ServerMessageSchema, toBinary(ServerMessageSchema, msg))
}

function entry(overrides: Partial<ChatEntry> = {}): ChatEntry {
  return {
    id: 'm1',
    role: 'user',
    text: 'hi',
    seq: 4,
    time: Date.UTC(2026, 3, 25, 12, 0, 0),
    ...overrides,
  }
}

function frame(turnStatus: ChatTurnStatus, messages: ChatEntry[] = [entry()]): ChatSnapshotFrame {
  return {
    stamp: { epoch: 1_743_120_000_000, generation: 3, revision: 12 },
    payload: {
      messages,
      throughSessionSeq: messages.at(-1)?.seq ?? -1,
      turnStatus,
    },
  }
}

describe('chat frames', () => {
  it('a snapshot carries the window, the cursor and the turn status', () => {
    const wire = roundTrip(chatFrame('snapshot', 'app:spend-tracker', frame('running')))

    expect(wire.payload.case).toBe('projectionSnapshot')
    if (wire.payload.case !== 'projectionSnapshot') throw new Error('wrong case')
    const value = wire.payload.value
    expect(value.resource?.kind).toBe(ProjectionResourceKind.CHAT)
    expect(value.resource?.scope).toBe('app:spend-tracker')
    expect(value.stamp).toEqual(
      expect.objectContaining({ epoch: 1_743_120_000_000n, generation: 3n, revision: 12n }),
    )
    if (value.payload.case !== 'chat') throw new Error('untyped payload')
    expect(value.payload.value.entries.map((e) => e.text)).toEqual(['hi'])
    expect(value.payload.value.throughSeq).toBe(4n)
    expect(value.payload.value.turnStatus).toBe(TurnStatus.RUNNING)
  })

  it('a delta carries the whole window and the turn status, at the same field number', () => {
    const wire = roundTrip(chatFrame('delta', 'home', frame('running')))

    if (wire.payload.case !== 'projectionDelta') throw new Error('wrong case')
    if (wire.payload.value.payload.case !== 'chat') throw new Error('untyped payload')
    expect(wire.payload.value.payload.value.entries).toHaveLength(1)
    expect(wire.payload.value.payload.value.turnStatus).toBe(TurnStatus.RUNNING)
  })

  it('maps every fold turn status onto the closed wire enum', () => {
    const statusOf = (status: ChatTurnStatus): TurnStatus => {
      const wire = roundTrip(chatFrame('delta', 'home', frame(status)))
      if (wire.payload.case !== 'projectionDelta' || wire.payload.value.payload.case !== 'chat') {
        throw new Error('wrong shape')
      }
      return wire.payload.value.payload.value.turnStatus
    }
    // A log no turn has run in is UNSPECIFIED, never PENDING: every client
    // renders PENDING as "thinking", and a fresh or reset conversation is idle.
    expect(statusOf('none')).toBe(TurnStatus.UNSPECIFIED)
    expect(statusOf('running')).toBe(TurnStatus.RUNNING)
    expect(statusOf('completed')).toBe(TurnStatus.COMPLETED)
    expect(statusOf('failed')).toBe(TurnStatus.FAILED)
    expect(statusOf('aborted')).toBe(TurnStatus.ABORTED)
  })

  it('relays has_more verbatim rather than inferring it from the window', () => {
    const readHasMore = (msg: ServerMessage): boolean => {
      if (msg.payload.case !== 'projectionSnapshot' || msg.payload.value.payload.case !== 'chat') {
        throw new Error('wrong shape')
      }
      return msg.payload.value.payload.value.hasMore
    }
    const window = frame('completed', [entry({ seq: 12 })])

    // It used to be derived here as `oldest.seq > 0`, which is a guess: a scope
    // whose oldest VISIBLE row is seq 1 has nothing older, and a fold that
    // dropped rows below `CHAT_RETAIN` has plenty. `ChatProjection` measures
    // it; this function only carries it, so the same window answers both ways.
    expect(readHasMore(roundTrip(chatFrame('snapshot', 'home', window, { hasMore: true })))).toBe(
      true,
    )
    expect(readHasMore(roundTrip(chatFrame('snapshot', 'home', window, { hasMore: false })))).toBe(
      false,
    )
    // A window at the log head is still whatever the caller measured.
    const head = frame('completed', [entry({ seq: 0 })])
    expect(readHasMore(roundTrip(chatFrame('snapshot', 'home', head, { hasMore: true })))).toBe(
      true,
    )
    // Absent = false, so a caller that has not measured cannot advertise a page.
    expect(readHasMore(roundTrip(chatFrame('snapshot', 'home', window)))).toBe(false)
  })

  it("a snapshot names the scope's conversation; a delta has no such field", () => {
    const snapshot = roundTrip(
      chatFrame('snapshot', 'home', frame('completed'), { conversationId: 'session-42' }),
    )
    if (snapshot.payload.case !== 'projectionSnapshot') throw new Error('wrong case')
    if (snapshot.payload.value.payload.case !== 'chat') throw new Error('untyped payload')
    expect(snapshot.payload.value.payload.value.conversationId).toBe('session-42')

    // A scope with no conversation yet: empty, which every client reads as "no claim".
    const unbound = roundTrip(chatFrame('snapshot', 'home', frame('none')))
    if (unbound.payload.case !== 'projectionSnapshot') throw new Error('wrong case')
    if (unbound.payload.value.payload.case !== 'chat') throw new Error('untyped payload')
    expect(unbound.payload.value.payload.value.conversationId).toBe('')
  })

  it('carries per-row attribution and the settled command outcome', () => {
    const wire = roundTrip(
      chatFrame(
        'snapshot',
        'home',
        frame('completed', [
          entry({ role: 'user', originDeviceId: 'phone-1', clientCommandId: 'req-1' }),
          entry({ id: 'c1', role: 'system', text: '/addEntry', seq: 5, outcome: 'error' }),
        ]),
      ),
    )
    if (wire.payload.case !== 'projectionSnapshot' || wire.payload.value.payload.case !== 'chat') {
      throw new Error('wrong shape')
    }
    const [user, command] = wire.payload.value.payload.value.entries
    expect(user?.role).toBe(ChatRole.USER)
    expect(user?.originDeviceId).toBe('phone-1')
    expect(user?.clientMsgId).toBe('req-1')
    expect(user?.createdAt).toBe('2026-04-25T12:00:00.000Z')
    expect(command?.role).toBe(ChatRole.SYSTEM)
    expect(command?.status).toBe(TurnStatus.FAILED)
  })
})

describe('tap results', () => {
  it('projects each union variant onto the enum and carries only its own fields', () => {
    const ok = roundTrip(
      uiActionResultFrame(toWireUiActionResult({ status: 'ok', clientCommandId: 'c1' })),
    )
    if (ok.payload.case !== 'uiActionResult') throw new Error('wrong case')
    expect(ok.payload.value.status).toBe(UiActionStatus.OK)
    expect(ok.payload.value.fields).toEqual([])
    expect(ok.payload.value.jsonSchema).toBeUndefined()

    const missing = roundTrip(
      uiActionResultFrame(
        toWireUiActionResult({
          status: 'missing_inputs',
          clientCommandId: 'c2',
          fields: ['amount'],
          jsonSchema: '{"type":"object"}',
        }),
      ),
    )
    if (missing.payload.case !== 'uiActionResult') throw new Error('wrong case')
    expect(missing.payload.value.status).toBe(UiActionStatus.MISSING_INPUTS)
    expect(missing.payload.value.fields).toEqual(['amount'])
    expect(missing.payload.value.jsonSchema).toBe('{"type":"object"}')
    expect(missing.payload.value.error).toBeUndefined()

    const failed = roundTrip(
      uiActionResultFrame(
        toWireUiActionResult({ status: 'error', clientCommandId: 'c3', message: 'boom' }),
      ),
    )
    if (failed.payload.case !== 'uiActionResult') throw new Error('wrong case')
    expect(failed.payload.value.status).toBe(UiActionStatus.ERROR)
    expect(failed.payload.value.error).toBe('boom')
  })
})

describe('errors', () => {
  it('carries a retry hint only when there is one', () => {
    const limited = roundTrip(errorFrame(4, 'too many turns', { retryAfterMs: 12_000 }))
    if (limited.payload.case !== 'error') throw new Error('wrong case')
    expect(limited.payload.value.retryAfterMs).toBe(12_000)

    const plain = roundTrip(errorFrame(0, 'nope'))
    if (plain.payload.case !== 'error') throw new Error('wrong case')
    expect(plain.payload.value.retryAfterMs).toBeUndefined()
  })

  it('names the refused input only when there is one', () => {
    const refused = roundTrip(errorFrame(0, 'empty', { clientMsgId: 'msg-7' }))
    if (refused.payload.case !== 'error') throw new Error('wrong case')
    expect(refused.payload.value.clientMsgId).toBe('msg-7')

    // An empty id is "the client sent none", not an id to correlate against.
    const anonymous = roundTrip(errorFrame(0, 'empty', { clientMsgId: '' }))
    if (anonymous.payload.case !== 'error') throw new Error('wrong case')
    expect(anonymous.payload.value.clientMsgId).toBeUndefined()
  })
})

describe('hello validation', () => {
  const hello = (over: Record<string, unknown> = {}) =>
    ({
      $typeName: 'moumantai.v1.ClientHello',
      deviceClass: DeviceClass.PHONE,
      deviceId: 'dev-1',
      ...over,
    }) as Parameters<typeof isValidHello>[0]

  it('refuses a hello with no device id — there is nothing to allowlist', () => {
    expect(isValidHello(hello())).toBe(true)
    expect(isValidHello(hello({ deviceId: '' }))).toBe(false)
    expect(isValidHello(hello({ deviceId: undefined }))).toBe(false)
  })

  it('refuses a device class outside the enum', () => {
    // A client and a server that disagree about `DeviceClass` would silently
    // mis-filter every component, which is worse than refusing the socket.
    expect(isValidHello(hello({ deviceClass: 0 }))).toBe(false)
    expect(isValidHello(hello({ deviceClass: 99 }))).toBe(false)
    // Every value the enum declares is accepted — the bound is the enum, not a
    // pair of literals that miss the next value added to it.
    for (const { number } of DeviceClassSchema.values) {
      expect(isValidHello(hello({ deviceClass: number }))).toBe(number !== DeviceClass.UNSPECIFIED)
    }
  })

  it('classifies size by width, on v1s boundary', () => {
    // The real widths on both sides of 240: watch 192, iot-small 240,
    // hmi-panel 320, phone 390. Shape plays no part -- a round 192 watch and a
    // rectangular 192 screen get the same variant, which is why there is no
    // `DeviceShape` in this function at all.
    expect(classifyWidth(192)).toBe(SizeClass.COMPACT)
    expect(classifyWidth(240)).toBe(SizeClass.COMPACT)
    expect(classifyWidth(241)).toBe(SizeClass.EXPANDED)
    expect(classifyWidth(320)).toBe(SizeClass.EXPANDED)
    expect(classifyWidth(390)).toBe(SizeClass.EXPANDED)
  })

  it('reads a hello that declared no width as a phone, as v1 did — not as the narrowest screen', () => {
    expect(classifyWidth(0)).toBe(SizeClass.EXPANDED)
  })

  it('always routes GLASS wearables to COMPACT even on 320dp waveguide displays', () => {
    expect(classifyWidth(320, DeviceClass.GLASS)).toBe(SizeClass.COMPACT)
    expect(classifyWidth(0, DeviceClass.GLASS)).toBe(SizeClass.COMPACT)
    expect(classifyWidth(320, DeviceClass.HMI_PANEL)).toBe(SizeClass.EXPANDED)
  })
})
