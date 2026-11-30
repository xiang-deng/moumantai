/**
 * T5.3/T5.8 — pairing, over a real socket (rewritten v1 `device-pairing`).
 *
 * `packages/runtime/tests/devices.test.ts` pins the store's decisions; this
 * file pins that the SOCKET honours them: which close code the client sees,
 * whether a row was written, and whether an approval takes effect on the next
 * connect without restarting anything.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { CloseCode } from '@moumantai/protocol/generated/moumantai/v1'
import type { TestHost } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import { bootBare, connect, hello, ofCase } from './support.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

describe('pairing over the socket', () => {
  it('window CLOSED: the socket is refused with PAIRING_REQUIRED and no row is written', async () => {
    host = await bootBare({ pairingRequired: true })
    const client = await connect(host.port, hello('unknown-1'))

    expect(await client.closed).toBe(CloseCode.PAIRING_REQUIRED)
    // Reject-and-forget: nothing on the LAN can make the table grow.
    expect(host.ctx.mmtDevices.list()).toEqual([])
    // And nothing was bootstrapped: no helloOk, no catalog.
    expect(client.order()).toEqual([])
  }, 120_000)

  it('window OPEN: the device is recorded as pending, refused, then admitted after approval', async () => {
    host = await bootBare({ pairingRequired: true })
    await host.ctx.mmtDevices.openWindow(5)

    const first = await connect(host.port, hello('pending-1'))
    expect(await first.closed).toBe(CloseCode.PAIRING_REQUIRED)
    expect(host.ctx.mmtDevices.get('pending-1')?.state).toBe('pending')

    // The operator reads the code off the screen and approves it. No restart.
    await host.ctx.mmtDevices.approve(host.ctx.mmtDevices.code('pending-1'), 'kitchen')

    const second = await connect(host.port, hello('pending-1'))
    const ok = await second.wait(ofCase('helloOk'), 'helloOk')
    expect(ok.msg.payload.case).toBe('helloOk')
    expect(host.ctx.mmtDevices.get('pending-1')?.label).toBe('kitchen')
    second.close()
  }, 120_000)

  it('a malformed hello gets INVALID_HELLO, not PAIRING_REQUIRED (ordering)', async () => {
    host = await bootBare({ pairingRequired: true })
    const client = await connect(host.port)
    client.ws.send(Buffer.from([0xff, 0xff, 0xff, 0xff]))

    // A client told "not paired" starts showing a pairing code and retrying
    // forever; a client told "invalid hello" reports a protocol fault.
    expect(await client.closed).toBe(CloseCode.INVALID_HELLO)
    expect(host.ctx.mmtDevices.list()).toEqual([])
  }, 120_000)

  it('a hello with no device id is refused without leaving an orphan row', async () => {
    host = await bootBare({ pairingRequired: true })
    await host.ctx.mmtDevices.openWindow(5)
    const client = await connect(host.port, hello(''))

    expect(await client.closed).toBe(CloseCode.INVALID_HELLO)
    expect(host.ctx.mmtDevices.list()).toEqual([])
  }, 120_000)

  it('a revoked device is refused again on its next connect', async () => {
    host = await bootBare({ pairingRequired: true })
    // Enrol it the only way there is: the window records `pending`, and
    // `approve` flips that row. `approve` no longer invents one (R4 M3).
    await host.ctx.mmtDevices.openWindow(5)
    await host.ctx.mmtDevices.gate({ deviceId: 'dev-1' }, true)
    await host.ctx.mmtDevices.approve('dev-1')
    await host.ctx.mmtDevices.closeWindow()

    const ok = await connect(host.port, hello('dev-1'))
    await ok.wait(ofCase('helloOk'), 'helloOk')
    ok.close()

    await host.ctx.mmtDevices.revoke('dev-1')
    const refused = await connect(host.port, hello('dev-1'))
    expect(await refused.closed).toBe(CloseCode.PAIRING_REQUIRED)
    // The row survives revocation, so re-approving is one command.
    expect(host.ctx.mmtDevices.get('dev-1')?.state).toBe('revoked')
  }, 120_000)

  it('pairing off: an unknown device connects and is recorded as approved', async () => {
    host = await bootBare()
    const client = await connect(host.port, hello('walk-up'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    expect(host.ctx.mmtDevices.get('walk-up')?.state).toBe('approved')
    client.close()
  }, 120_000)

  it('a text frame is rejected on a bound socket', async () => {
    host = await bootBare()
    const client = await connect(host.port, hello('dev-1'))
    await client.wait(ofCase('helloOk'), 'helloOk')

    // The subprotocol is binary-only; the server says so on the control
    // channel first, so a client with broken framing can see why.
    client.ws.send('{"hello":"json"}')
    const error = await client.wait(ofCase('error'), 'error frame')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toMatch(/text frames/i)
    expect(await client.closed).toBe(CloseCode.FRAME_TOO_LARGE)
  }, 120_000)

  it('a second socket with the same device id supersedes the first', async () => {
    host = await bootBare()
    const first = await connect(host.port, hello('phone-1'))
    await first.wait(ofCase('helloOk'), 'helloOk')

    const second = await connect(host.port, hello('phone-1'))
    await second.wait(ofCase('helloOk'), 'helloOk')

    // One socket per device: two connections answering for one screen would
    // fan every face out twice and race the focus writes.
    expect(await first.closed).toBe(CloseCode.SESSION_IN_USE)
    expect(host.ctx.mmtDeviceServer.connectedDevices).toEqual(['phone-1'])
    second.close()
  }, 120_000)

  it('tears the superseded session out of bySession synchronously, not on the old socket close event', async () => {
    host = await bootBare()
    const first = await connect(host.port, hello('phone-2'))
    const firstHello = await first.wait(ofCase('helloOk'), 'helloOk')
    if (firstHello.msg.payload.case !== 'helloOk') throw new Error('wrong case')
    const firstSessionId = firstHello.msg.payload.value.sessionId

    const second = await connect(host.port, hello('phone-2'))
    // By the time the SECOND socket's helloOk has arrived, `bind()` already
    // ran the supersede block synchronously (there is no `await` between it
    // and `conn.send(helloOkFrame(...))`), so the assertion below does not
    // race the old socket's own close handshake — it would pass even if that
    // handshake never completed.
    await second.wait(ofCase('helloOk'), 'helloOk')

    // `getVoiceState` reads `bySession` directly: `undefined` means the
    // entry is gone. If teardown were still deferred to the old socket's
    // `'close'` event, this session would still be present here.
    expect(host.ctx.mmtDeviceServer.getVoiceState(firstSessionId)).toBeUndefined()

    expect(await first.closed).toBe(CloseCode.SESSION_IN_USE)
    second.close()
  }, 120_000)

  it('a socket that never says hello is closed on the handshake timeout', async () => {
    host = await bootTestHostWithShortHandshake()
    const client = await connect(host.port)

    expect(await client.closed).toBe(CloseCode.HANDSHAKE_TIMEOUT)
  }, 120_000)
})

/** The same composition with a 200 ms handshake budget, so the case is quick. */
async function bootTestHostWithShortHandshake(): Promise<TestHost> {
  const { bootTestHost } = await import('@moumantai/test-support')
  return await bootTestHost({
    patch: [
      { id: 'mmt-device-server', config: { pairingRequired: false, handshakeTimeoutMs: 200 } },
    ],
  })
}
