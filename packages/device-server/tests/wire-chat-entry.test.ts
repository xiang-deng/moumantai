/**
 * T5.5 — the shell's chat projection is typed now.
 *
 * `pushChat` used to `JSON.stringify` the fold state into `bytes payload`;
 * it now maps each folded row onto a `ChatWindowEntry` inside a typed
 * `ChatSnapshot` / `ChatDelta`. The mapping is the whole encode path, so it is
 * asserted through real binary frames rather than object literals — a field
 * the map forgets is exactly the silent drop this replaces.
 */
import { describe, expect, it } from 'vitest'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import {
  ChatRole,
  ChatWindowEntrySchema,
  TurnStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import type { ChatEntry } from '@moumantai/dsh'
import { toWireChatEntry } from '../src/index.ts'

function roundTrip(entry: ChatEntry) {
  const msg = create(ChatWindowEntrySchema, toWireChatEntry(entry))
  return fromBinary(ChatWindowEntrySchema, toBinary(ChatWindowEntrySchema, msg))
}

describe('toWireChatEntry', () => {
  it('carries id, seq, role, text and the ISO timestamp', () => {
    const wire = roundTrip({
      id: 'm1',
      role: 'user',
      text: 'how much on groceries?',
      seq: 41,
      time: Date.UTC(2026, 3, 25, 12, 34, 56),
    })
    expect(wire.id).toBe('m1')
    expect(wire.seq).toBe(41n)
    expect(wire.role).toBe(ChatRole.USER)
    expect(wire.text).toBe('how much on groceries?')
    expect(wire.createdAt).toBe('2026-04-25T12:34:56.000Z')
  })

  it('maps every fold role onto the wire enum', () => {
    const base = { id: 'x', text: 't', seq: 1, time: 0 }
    expect(roundTrip({ ...base, role: 'user' }).role).toBe(ChatRole.USER)
    expect(roundTrip({ ...base, role: 'assistant' }).role).toBe(ChatRole.ASSISTANT)
    expect(roundTrip({ ...base, role: 'system' }).role).toBe(ChatRole.SYSTEM)
  })

  it('carries the attribution a client needs to reconcile its optimistic bubble', () => {
    const wire = roundTrip({
      id: 'm2',
      role: 'user',
      text: 'add one',
      seq: 7,
      time: 0,
      originDeviceId: 'pwa-1',
      clientCommandId: 'cmd-9',
      source: 'home',
    })
    expect(wire.originDeviceId).toBe('pwa-1')
    expect(wire.clientMsgId).toBe('cmd-9')
    expect(wire.source).toBe('home')
  })

  it('projects a settled command outcome onto TurnStatus, and leaves it unset otherwise', () => {
    expect(
      roundTrip({ id: 'a', role: 'system', text: 'ran', seq: 1, time: 0, outcome: 'success' })
        .status,
    ).toBe(TurnStatus.COMPLETED)
    expect(
      roundTrip({ id: 'b', role: 'system', text: 'failed', seq: 1, time: 0, outcome: 'error' })
        .status,
    ).toBe(TurnStatus.FAILED)
    expect(
      roundTrip({ id: 'c', role: 'assistant', text: 'hi', seq: 1, time: 0 }).status,
    ).toBeUndefined()
  })

  it("projects a user row's failed turn as its status plus the short failure tag (5D)", () => {
    const failed = roundTrip({
      id: 'u1',
      role: 'user',
      text: 'what did I spend?',
      seq: 3,
      time: 0,
      failure: { status: 'failed', reason: 'INSUFFICIENT_QUOTA' },
    })
    expect(failed.status).toBe(TurnStatus.FAILED)
    expect(failed.failureReason).toBe('INSUFFICIENT_QUOTA')

    const aborted = roundTrip({
      id: 'u2',
      role: 'user',
      text: 'never mind',
      seq: 4,
      time: 0,
      failure: { status: 'aborted', reason: 'aborted' },
    })
    expect(aborted.status).toBe(TurnStatus.ABORTED)
    expect(aborted.failureReason).toBe('aborted')

    // A user row whose turn succeeded carries neither, exactly as before.
    const fine = roundTrip({ id: 'u3', role: 'user', text: 'hi', seq: 5, time: 0 })
    expect(fine.status).toBeUndefined()
    expect(fine.failureReason).toBeUndefined()
  })

  it('omits every absent attribution field rather than sending an empty string', () => {
    const wire = roundTrip({ id: 'd', role: 'assistant', text: 'hi', seq: 1, time: 0 })
    expect(wire.originDeviceId).toBeUndefined()
    expect(wire.clientMsgId).toBeUndefined()
    expect(wire.source).toBeUndefined()
  })
})
