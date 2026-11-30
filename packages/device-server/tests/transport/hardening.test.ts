/**
 * What the socket refuses, over a real socket.
 *
 * Everything here is a deny path, and each one is a thing an unauthenticated
 * peer on the LAN could do before:
 *
 *  - **Origin** (R4 M5) — a browser attaches `Origin` to a WebSocket handshake
 *    and there is no preflight stopping it, so any page the user has open could
 *    open a socket to `ws://<their-lan-ip>:3000` and drive the whole device
 *    protocol. A native client sends no `Origin` at all, and that case must keep
 *    working.
 *  - **The pre-handshake queue** (R4 M4) — frames pipelined behind the async
 *    pairing gate used to accumulate without bound, which is a heap the peer
 *    controls before it has proved anything.
 *  - **Foreign binary frames** (R4 C1) — a watch streaming audio got one error
 *    frame back per chunk, which is a flood in both directions. Audio is served
 *    since T7.1, so what is asserted now is that the burst still costs no error
 *    storm; an image frame, and an audio header the host does not accept, are
 *    still dropped in silence.
 *  - **Per-device rate limits** (R4 m10) — only `chatInput` was budgeted, and
 *    the budget lived on the socket, so reconnecting reset it.
 *  - **`maxPayload` after the handshake**, and an enrollment window that has
 *    expired by elapsed time rather than by a flag.
 *
 * And one thing it must NOT refuse: an admitted device replaying its offline
 * queue the moment it sees `helloOk` (5B). The pre-auth caps are for peers
 * that have proved nothing; they used to outlive the hello by the length of
 * the bootstrap, and closed every such replay with FRAME_TOO_LARGE.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { WebSocket } from 'ws'
import { create, toBinary } from '@bufbuild/protobuf'
import {
  BinaryFrameType,
  ClientMessageSchema,
  CloseCode,
  ProtocolErrorCode,
} from '@moumantai/protocol/generated/moumantai/v1'
import { audioChunkHeader, encodeAudioFrame } from '@moumantai/protocol'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { bootTestHost, waitFor, type TestHost } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import {
  clientBytes,
  completed,
  connect,
  errorsOf,
  hello,
  ofCase,
  rgbPng,
  slowDown,
} from './support.ts'

let host: TestHost | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await host?.dispose()
  host = undefined
})

/** Boot the composed profile with one device-server config. */
async function boot(config: Record<string, unknown> = {}): Promise<TestHost> {
  return await bootTestHost({
    patch: [{ id: 'mmt-device-server', config: { pairingRequired: false, ...config } }],
  })
}

/**
 * Complete a WebSocket upgrade by hand on a raw TCP socket, then write a frame
 * `ws` is required to reject: RSV1 set with no extension negotiated. A library
 * client cannot produce this, which is the point — it is what a buggy firmware
 * or a hostile peer actually puts on the wire.
 */
async function malformedFrameOnRefusedSocket(port: number): Promise<void> {
  const socket = net.connect(port, '127.0.0.1')
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const key = randomBytes(16).toString('base64')
  socket.write(
    `GET / HTTP/1.1\r\nHost: 127.0.0.1:${String(port)}\r\n` +
      `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  )
  // Wait for the 101 and the server's close frame before writing, so the frame
  // lands while the receiver is still draining the closing handshake.
  await new Promise<void>((resolve) => {
    socket.once('data', () => resolve())
    socket.once('close', () => resolve())
    socket.once('error', () => resolve())
  })
  // FIN | RSV1 | text, masked, one byte of payload.
  socket.write(Buffer.from([0xc1, 0x81, 0x00, 0x00, 0x00, 0x00, 0x41]))
  await new Promise((resolve) => setTimeout(resolve, 50))
  socket.destroy()
}

/** Open a socket with explicit headers, and report how the upgrade ended. */
async function upgrade(
  port: number,
  headers: Record<string, string>,
): Promise<{ ok: boolean; status?: number }> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/`, { headers })
  return await new Promise((resolve) => {
    ws.once('open', () => {
      ws.close()
      resolve({ ok: true })
    })
    ws.once('unexpected-response', (_req, res) => {
      resolve({ ok: false, status: res.statusCode })
      res.destroy()
    })
    ws.once('error', () => resolve({ ok: false }))
  })
}

describe('the Origin check on the upgrade (R4 M5)', () => {
  it('admits a native client, which sends no Origin at all', async () => {
    host = await boot()
    // Every shipped native client (Android, Wear, ESP32) is in this case, so
    // this is the one that must never regress.
    expect(await upgrade(host.port, {})).toEqual({ ok: true })
  }, 120_000)

  it('admits loopback and the host the client already reached us on', async () => {
    host = await boot()
    const port = String(host.port)

    expect(await upgrade(host.port, { origin: `http://127.0.0.1:${port}` })).toEqual({ ok: true })
    // A developer's Vite server is a different PORT on the same host.
    expect(await upgrade(host.port, { origin: 'http://localhost:5173' })).toEqual({ ok: true })
    expect(await upgrade(host.port, { origin: 'http://127.0.0.1:5173' })).toEqual({ ok: true })
  }, 120_000)

  it('refuses another site with 403, before the socket exists', async () => {
    host = await boot()

    const forged = await upgrade(host.port, { origin: 'https://evil.example' })
    expect(forged.ok).toBe(false)
    expect(forged.status).toBe(403)

    // Nothing was bound, so nothing was recorded either.
    expect(host.ctx.mmtDeviceServer.connectedDevices).toEqual([])
    expect(host.ctx.mmtDevices.list()).toEqual([])
  }, 120_000)

  it('honours a configured allowlist, and `*` turns the check off', async () => {
    host = await boot({ allowedOrigins: ['https://kiosk.example'] })
    expect(await upgrade(host.port, { origin: 'https://kiosk.example' })).toEqual({ ok: true })
    // A configured list REPLACES the same-host rule.
    expect((await upgrade(host.port, { origin: 'http://localhost:5173' })).status).toBe(403)
    // Absent Origin is still a native client.
    expect(await upgrade(host.port, {})).toEqual({ ok: true })
    await host.dispose()

    host = await boot({ allowedOrigins: ['*'] })
    expect(await upgrade(host.port, { origin: 'https://evil.example' })).toEqual({ ok: true })
  }, 120_000)
})

describe('pre-handshake limits (R4 M4)', () => {
  it('closes a socket that pipelines more frames than the queue allows', async () => {
    host = await boot({ maxPreAuthFrames: 2 })
    const client = await connect(host.port)

    // `hello` first, so the async pairing gate is genuinely in flight, then a
    // burst behind it. The queue exists because a client that pipelines
    // `hello` + `viewing` is not doing anything wrong; it is BOUNDED because a
    // client that pipelines thousands is filling our heap for free.
    client.ws.send(clientBytes(hello('flooder')))
    for (let i = 0; i < 40; i += 1) {
      client.ws.send(clientBytes({ payload: { case: 'viewing', value: { scope: 'home' } } }))
    }

    expect(await client.closed).toBe(CloseCode.FRAME_TOO_LARGE)
  }, 120_000)

  it('closes a socket whose pipelined frames exceed the byte cap', async () => {
    host = await boot({ maxPreAuthFrames: 1_000, maxPreAuthBytes: 512 })
    const client = await connect(host.port)

    client.ws.send(clientBytes(hello('fat-flooder')))
    const padding = 'x'.repeat(400)
    for (let i = 0; i < 10; i += 1) {
      client.ws.send(clientBytes({ payload: { case: 'viewing', value: { scope: padding } } }))
    }

    expect(await client.closed).toBe(CloseCode.FRAME_TOO_LARGE)
  }, 120_000)

  it('refuses a new socket past the unauthenticated-socket ceiling', async () => {
    // No hello from any of them, so they all sit unauthenticated. The ceiling
    // exists because a socket with no device id cannot be limited per device.
    host = await boot({ maxUnauthenticatedSockets: 2, handshakeTimeoutMs: 30_000 })
    const first = await connect(host.port)
    const second = await connect(host.port)
    const third = await connect(host.port)

    expect(await third.closed).toBe(CloseCode.RATE_LIMITED)
    // The two already mid-handshake are untouched.
    expect(first.closeCode()).toBeUndefined()
    expect(second.closeCode()).toBeUndefined()

    // A completed handshake gives the seat back.
    first.close()
    await first.closed
    const fourth = await connect(host.port, hello('later'))
    await fourth.wait(ofCase('helloOk'), 'helloOk')
    fourth.close()
    second.close()
  }, 120_000)

  it('survives a malformed frame on a socket it just refused', async () => {
    // The refuse branch used to `return` before the `error` listener was
    // installed, and `ws.close()` does not destroy the socket — the closing
    // handshake is a round trip the peer can write inside. So a peer could
    // fill the ceiling, then send one bad frame on the next connection and
    // take the whole host down with an unhandled `error` event.
    host = await boot({ maxUnauthenticatedSockets: 1, handshakeTimeoutMs: 30_000 })
    const occupant = await connect(host.port)

    await malformedFrameOnRefusedSocket(host.port)

    // Give the seat back before the liveness check, or it is the ceiling
    // answering rather than the host being alive.
    occupant.close()
    await occupant.closed

    // The assertion is liveness: an unhandled 'error' would have thrown out of
    // the EventEmitter and killed the process running this test.
    const after = await connect(host.port, hello('after-the-bad-frame'))
    await after.wait(ofCase('helloOk'), 'helloOk')
    expect(after.closeCode()).toBeUndefined()
    after.close()
  }, 120_000)

  it('still allows the legitimate pipeline of hello + viewing', async () => {
    host = await boot()
    const client = await connect(host.port)

    // Both in one tick: the queue is what keeps the second frame from being
    // dropped and leaving the server showing the wrong scope.
    client.ws.send(clientBytes(hello('pipeliner')))
    client.ws.send(clientBytes({ payload: { case: 'viewing', value: { scope: 'home' } } }))

    await client.wait(ofCase('helloOk'), 'helloOk')
    expect(client.closeCode()).toBeUndefined()
    client.close()
  }, 120_000)
})

describe('the handshake window (5B)', () => {
  it('takes an offline-queue replay sent the moment helloOk lands', async () => {
    host = await boot()
    // A scope with a persisted conversation and no live agent — a host that
    // restarted, or an agent evicted while the device was away — so the
    // bootstrap resumes the session from disk and genuinely takes a while.
    const agent = await host.ctx.mmtAppAgents.getOrResume('home')
    agent.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'before the outage' }],
        source: { kind: 'moumantai', channel: 'chat', requestId: 'req-before' },
      }),
    )
    await agent.agent.whenIdle()
    await host.ctx.mmtAppAgents.disposeAll()

    const client = await connect(host.port, hello('replayer'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    // What a reconnecting client does: flush its queue on `helloOk`, which is
    // BEFORE the host has finished bootstrapping. One ~300 KB photo plus
    // twelve texts is past both pre-auth caps (8 frames, 256 KiB).
    const photo = rgbPng(320, 320)
    expect(photo.byteLength).toBeGreaterThan(300_000)
    const ids = ['replay-photo', ...Array.from({ length: 12 }, (_, i) => `replay-${String(i)}`)]
    client.send({
      payload: {
        case: 'chatInput',
        value: {
          scope: 'home',
          text: 'queued photo',
          clientMsgId: ids[0],
          imageData: photo,
          imageMimeType: 'image/png',
        },
      },
    })
    for (const clientMsgId of ids.slice(1)) {
      client.send({
        payload: {
          case: 'chatInput',
          value: { scope: 'home', text: `queued ${clientMsgId}`, clientMsgId },
        },
      })
    }

    // Every input is accounted for: its turn completed, or it was
    // refused with an error that names it. Nothing is silently lost, and the
    // socket is still open.
    const refused = (id: string) => errorsOf(client).some((e) => e.clientMsgId === id)
    const ran = (id: string) => completed(host!, id)
    await waitFor(
      () => client.closeCode() !== undefined || ids.every((id) => refused(id) || ran(id)),
      60_000,
    )
    expect(client.closeCode()).toBeUndefined()
    // Five turns per 30 s: the rest are refused as rate-limited, each by name.
    // The frames are handled in the order they were sent, so the five are the
    // first five — the photo's decode does not let the texts behind it pass.
    expect(ids.filter(ran)).toEqual(ids.slice(0, 5))
    const limited = errorsOf(client).filter((e) => e.code === ProtocolErrorCode.RATE_LIMITED)
    expect(limited.map((e) => e.clientMsgId).sort()).toEqual(ids.filter((id) => !ran(id)).sort())
    client.close()
  }, 120_000)
})

describe('the end of a handshake', () => {
  it('is helloOk: a bootstrap slower than the handshake budget is not closed after it', async () => {
    host = await boot({ handshakeTimeoutMs: 300 })
    slowDown(host.ctx.mmtActivator, 'lease', 900, (_appId: string, kind: string) => kind === 'view')
    const client = await connect(host.port, hello('slow-boot'))
    await client.wait(ofCase('helloOk'), 'helloOk')
    await client.wait(ofCase('projectionSnapshot'), 'the bootstrap, past the budget', 10_000)
    expect(client.closeCode()).toBeUndefined()
    client.close()
  }, 120_000)

  it('leaves no connection behind for a socket that closed inside the pairing gate', async () => {
    host = await boot()
    slowDown(host.ctx.mmtDevices, 'gate', 500)
    const client = await connect(host.port, hello('gone-early'))
    client.close()
    await client.closed
    await new Promise<void>((resolve) => setTimeout(resolve, 900))
    expect(host.ctx.mmtDeviceServer.connectedDevices).not.toContain('gone-early')
  }, 120_000)

  it('does not outlive dispose: a socket still mid-handshake is closed with the rest', async () => {
    host = await boot()
    const client = await connect(host.port)
    await host.dispose()
    host = undefined
    const code = await Promise.race([
      client.closed,
      new Promise<string>((resolve) => setTimeout(() => resolve('still open'), 3_000)),
    ])
    expect(code).toBe(1001)
  }, 120_000)
})

describe('binary frames the host does not serve (R4 C1)', () => {
  it('takes a burst of audio chunks without an error storm (T7.1)', async () => {
    host = await boot()
    const client = await connect(host.port, hello('watch-1'))
    await client.wait(ofCase('helloOk'), 'helloOk')
    const before = client.received.length

    // Non-final chunks on a scope the shell can parse: the relay buffers them
    // and says `listening` once, and nothing transcribes until `final`.
    const chunk = encodeAudioFrame(
      audioChunkHeader({ scope: 'home', format: 1, sampleRate: 16_000, final: false }),
      new Uint8Array(320),
    )
    expect(chunk[0]).toBe(BinaryFrameType.AUDIO)
    for (let i = 0; i < 25; i += 1) client.ws.send(Buffer.from(chunk))

    // A round trip proves the frames were processed and not merely in flight.
    client.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    await client.wait(ofCase('appList'), 'appList after the audio burst')

    // 25 audio chunks used to be 25 error frames, then 25 silent drops. Now
    // they are served — and the answer is still not one frame per chunk: the
    // burst costs no error frames at all and leaves the socket open.
    const after = client.received.slice(before)
    expect(after.filter((r) => r.case === 'error')).toEqual([])
    expect(after.filter((r) => r.case === 'voiceState').length).toBeLessThanOrEqual(1)
    expect(client.closeCode()).toBeUndefined()
    client.close()
  }, 120_000)

  it('drops an audio frame whose header names an encoding it does not serve', async () => {
    host = await boot()
    const client = await connect(host.port, hello('watch-2'))
    await client.wait(ofCase('helloOk'), 'helloOk')
    const before = client.received.length

    // 8 kHz, and a scope that is not `home` or `app:<id>`: both are refused at
    // the wire boundary, before the relay ever sees a byte.
    for (const header of [
      audioChunkHeader({ scope: 'home', format: 1, sampleRate: 8_000, final: true }),
      audioChunkHeader({ scope: 'spend-tracker', format: 1, sampleRate: 16_000, final: true }),
    ]) {
      client.ws.send(Buffer.from(encodeAudioFrame(header, new Uint8Array(320))))
    }

    client.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    await client.wait(ofCase('appList'), 'appList after the bad headers')

    const after = client.received.slice(before)
    expect(after.filter((r) => r.case === 'error')).toEqual([])
    expect(after.filter((r) => r.case === 'voiceState')).toEqual([])
    expect(client.closeCode()).toBeUndefined()
    client.close()
  }, 120_000)

  it('still drops an image-prefixed frame in silence (T7.8 owns it)', async () => {
    host = await boot()
    const client = await connect(host.port, hello('camera-1'))
    await client.wait(ofCase('helloOk'), 'helloOk')
    const before = client.received.length

    // `[type][len=0][no header][payload]` — enough to be an IMAGE envelope.
    const frame = Buffer.from([BinaryFrameType.IMAGE, 0, 0, 0xff, 0xd8, 0xff])
    for (let i = 0; i < 10; i += 1) client.ws.send(frame)

    client.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    await client.wait(ofCase('appList'), 'appList after the image burst')

    expect(client.received.slice(before).filter((r) => r.case === 'error')).toEqual([])
    expect(client.closeCode()).toBeUndefined()
    client.close()
  }, 120_000)

  it('answers an undecodable envelope once per second, not once per frame', async () => {
    host = await boot()
    const client = await connect(host.port, hello('confused-1'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    // 0x0A is a real protobuf tag, so this is not mistaken for a binary
    // envelope; the payload behind it is nonsense.
    const garbage = Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff])
    for (let i = 0; i < 20; i += 1) client.ws.send(garbage)

    const error = await client.wait(ofCase('error'), 'the one error frame')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toContain('undecodable')

    client.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    await client.wait(ofCase('appList'), 'appList after the garbage burst')
    expect(client.received.filter((r) => r.case === 'error')).toHaveLength(1)
    client.close()
  }, 120_000)
})

describe('per-device rate limits (R4 m10)', () => {
  it('budgets viewing, and survives a reconnect', async () => {
    host = await boot({ rateLimit: { viewsPer30s: 3 } })
    const first = await connect(host.port, hello('swiper'))
    await first.wait(ofCase('helloOk'), 'helloOk')

    for (let i = 0; i < 6; i += 1) {
      first.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    }
    const limited = await first.wait(ofCase('error'), 'RATE_LIMITED on viewing')
    if (limited.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(limited.msg.payload.value.code).toBe(ProtocolErrorCode.RATE_LIMITED)
    expect(limited.msg.payload.value.retryAfterMs).toBeGreaterThan(0)
    first.close()
    await first.closed

    // The whole point of keying by device: a reconnect is cheaper than the work
    // the limit protects, so it must not hand out a fresh budget.
    const second = await connect(host.port, hello('swiper'))
    await second.wait(ofCase('helloOk'), 'helloOk')
    const before = second.received.length
    second.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    const again = await second.wait((r) => r.case === 'error', 'still limited after the reconnect')
    expect(second.received.indexOf(again)).toBeGreaterThanOrEqual(before)
    second.close()
  }, 120_000)

  it('budgets resetConversation separately from turns', async () => {
    host = await boot({ rateLimit: { resetsPer30s: 1, turnsPer30s: 5 } })
    const client = await connect(host.port, hello('resetter'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    client.send({ payload: { case: 'resetConversation', value: { scope: 'home' } } })
    client.send({ payload: { case: 'resetConversation', value: { scope: 'home' } } })

    const limited = await client.wait(ofCase('error'), 'RATE_LIMITED on reset')
    if (limited.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(limited.msg.payload.value.code).toBe(ProtocolErrorCode.RATE_LIMITED)
    expect(limited.msg.payload.value.message).toContain('reset')
    client.close()
  }, 120_000)
})

describe('other deny paths (R3)', () => {
  it('enforces maxPayload after the handshake, not just before it', async () => {
    host = await boot({ maxPayload: 4_096 })
    const client = await connect(host.port, hello('chatty'))
    await client.wait(ofCase('helloOk'), 'helloOk')
    // `ws` raises on the CLIENT too when it sees the oversized frame come back
    // as a close; without a handler that is an unhandled process error.
    client.ws.on('error', () => {
      /* the close code is the assertion */
    })

    // `ws` enforces this itself and closes with 1009; the point of the case is
    // that the cap is in force on a BOUND socket, which is where the frames
    // that carry app data arrive.
    const huge = toBinary(
      ClientMessageSchema,
      create(ClientMessageSchema, {
        payload: { case: 'viewing', value: { scope: 'x'.repeat(64 * 1024) } },
      }),
    )
    client.ws.send(Buffer.from(huge))

    const code = await client.closed
    expect(code === 1009 || code === CloseCode.FRAME_TOO_LARGE).toBe(true)

    // And the HOST survived it. `ws` emits `error` on the server socket for a
    // fault it detected itself, and an `error` with no listener is a throw out
    // of an EventEmitter -- one malformed frame from the LAN used to take the
    // process down.
    expect((await fetch(`http://127.0.0.1:${String(host.port)}/healthz`)).status).toBe(200)
  }, 120_000)

  it('refuses a device whose enrollment window expired by elapsed time', async () => {
    host = await bootTestHost({
      patch: [{ id: 'mmt-device-server', config: { pairingRequired: true } }],
    })

    // Opened two hours ago for one minute: expiry is READ, never swept, so a
    // window nothing closed is still closed once the instant has passed.
    await host.ctx.mmtDevices.openWindow(1, Date.now() - 2 * 60 * 60 * 1000)
    expect(host.ctx.mmtDevices.windowUntil()).toBeNull()

    const client = await connect(host.port, hello('too-late'))
    expect(await client.closed).toBe(CloseCode.PAIRING_REQUIRED)
    // Reject-AND-forget: an expired window leaves no more trace than a closed
    // one.
    expect(host.ctx.mmtDevices.list()).toEqual([])
  }, 120_000)

  it('sends dev_mode_enabled in the handshake reply only when devMode is on (R1 M8)', async () => {
    host = await boot({ devMode: true })
    const dev = await connect(host.port, hello('dev-phone'))
    const withDev = await dev.wait(ofCase('helloOk'), 'helloOk')
    if (withDev.msg.payload.case !== 'helloOk') throw new Error('wrong case')
    expect(withDev.msg.payload.value.devModeEnabled).toBe(true)
    dev.close()
    await host.dispose()

    host = await boot()
    const plain = await connect(host.port, hello('plain-phone'))
    const withoutDev = await plain.wait(ofCase('helloOk'), 'helloOk')
    if (withoutDev.msg.payload.case !== 'helloOk') throw new Error('wrong case')
    // `optional bool` on the wire: off means the field is absent, which is what
    // every client reads as "no developer affordances".
    expect(withoutDev.msg.payload.value.devModeEnabled).toBeUndefined()
    plain.close()
  }, 120_000)
})
