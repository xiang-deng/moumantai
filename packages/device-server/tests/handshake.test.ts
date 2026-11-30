/**
 * The handshake gate, as pure decisions.
 *
 * The ordering case is the one v1 wrote a test for and that keeps being worth
 * having: a MALFORMED hello must get `INVALID_HELLO`, never `PAIRING_REQUIRED`.
 * A client that hears "not paired" enters the pairing-retry loop and shows a
 * code; telling it that when the real problem is its framing means it retries
 * forever while the user reads a code nobody asked for.
 */
import { describe, expect, it } from 'vitest'
import { create, toBinary, type MessageInitShape } from '@bufbuild/protobuf'
import {
  ClientHelloSchema,
  ClientMessageSchema,
  CloseCode,
  DeviceClass,
  DeviceProfileSchema,
  DeviceShape,
} from '@moumantai/protocol/generated/moumantai/v1'
import { initialFocus, profileOf, readHello } from '../src/index.ts'

function helloBytes(over: MessageInitShape<typeof ClientHelloSchema> = {}): Buffer {
  const init: MessageInitShape<typeof ClientHelloSchema> = {
    deviceClass: DeviceClass.PHONE,
    deviceId: 'dev-1',
    deviceProfile: create(DeviceProfileSchema, {
      width: 390,
      height: 844,
      shape: DeviceShape.RECT,
    }),
    ...over,
  }
  const message = create(ClientMessageSchema, {
    payload: { case: 'hello', value: create(ClientHelloSchema, init) },
  })
  return Buffer.from(toBinary(ClientMessageSchema, message))
}

describe('readHello', () => {
  it('accepts a well-formed hello and caches what it declared', () => {
    const outcome = readHello(helloBytes(), true, 4096)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.hello.deviceId).toBe('dev-1')
    expect(outcome.profile).toEqual({
      deviceClass: DeviceClass.PHONE,
      width: 390,
      height: 844,
      shape: DeviceShape.RECT,
    })
  })

  it('rejects a malformed hello with INVALID_HELLO, not PAIRING_REQUIRED', () => {
    const garbage = readHello(Buffer.from([0xff, 0xff, 0xff]), true, 4096)
    expect(garbage.ok).toBe(false)
    if (garbage.ok) return
    expect(garbage.close).toBe(CloseCode.INVALID_HELLO)

    // An empty device id is unpairable, so it is a hello problem too — the
    // allowlist never gets a say, because there is nothing to look up.
    const anonymous = readHello(helloBytes({ deviceId: '' }), true, 4096)
    expect(anonymous.ok).toBe(false)
    if (anonymous.ok) return
    expect(anonymous.close).toBe(CloseCode.INVALID_HELLO)
  })

  it('rejects a non-hello first frame', () => {
    const viewing = Buffer.from(
      toBinary(
        ClientMessageSchema,
        create(ClientMessageSchema, { payload: { case: 'viewing', value: { scope: 'home' } } }),
      ),
    )
    const outcome = readHello(viewing, true, 4096)
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.close).toBe(CloseCode.INVALID_HELLO)
  })

  it('rejects a text frame and an oversized one, each with its own code', () => {
    const text = readHello(helloBytes(), false, 4096)
    expect(text.ok).toBe(false)
    if (!text.ok) expect(text.close).toBe(CloseCode.INVALID_HELLO)

    const big = readHello(helloBytes(), true, 4)
    expect(big.ok).toBe(false)
    if (!big.ok) expect(big.close).toBe(CloseCode.FRAME_TOO_LARGE)
  })

  it('defaults a profile a terse client omitted', () => {
    const hello = create(ClientHelloSchema, {
      deviceClass: DeviceClass.IOT_SMALL,
      deviceId: 'esp-1',
    })
    expect(profileOf(hello)).toEqual({
      deviceClass: DeviceClass.IOT_SMALL,
      width: 0,
      height: 0,
      shape: DeviceShape.UNSPECIFIED,
    })
  })
})

describe('initialFocus', () => {
  const installed = (appId: string): boolean => appId === 'spend-tracker'
  const scopeOf = (persisted?: string, nav?: string): string =>
    initialFocus({ scope: persisted }, { appId: nav }, installed).scope

  it('prefers the persisted focus over the hello nav intent (server-SSOT)', () => {
    expect(scopeOf('app:spend-tracker', 'diet-log')).toBe('app:spend-tracker')
  })

  it('falls back to the nav intent on a first connect', () => {
    expect(scopeOf(undefined, 'spend-tracker')).toBe('app:spend-tracker')
  })

  it('lands on home with neither, and treats `home` the two ways it is spelled', () => {
    expect(scopeOf(undefined, undefined)).toBe('home')
    expect(scopeOf(undefined, '')).toBe('home')
    expect(scopeOf('home', 'spend-tracker')).toBe('home')
  })

  it('does not strand a device on an app that was uninstalled while it was away', () => {
    expect(scopeOf('app:gone', undefined)).toBe('home')
    expect(scopeOf(undefined, 'gone')).toBe('home')
  })

  it('takes the face from the claim that chose the scope, never from the other one', () => {
    const persisted = { scope: 'app:spend-tracker', faceId: 'summary' }
    const nav = { appId: 'diet-log', faceId: 'meals' }
    expect(initialFocus(persisted, nav, installed)).toEqual({
      scope: 'app:spend-tracker',
      faceId: 'summary',
    })
    expect(initialFocus({}, { appId: 'spend-tracker', faceId: 'list' }, installed)).toEqual({
      scope: 'app:spend-tracker',
      faceId: 'list',
    })
    // A face reported inside an app that is gone is not Home's face.
    expect(initialFocus({ scope: 'app:gone', faceId: 'x' }, nav, installed)).toEqual({
      scope: 'home',
    })
  })
})
