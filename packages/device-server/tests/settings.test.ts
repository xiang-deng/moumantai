/**
 * T7.10 / D1 — the operator knobs, as settings namespaces.
 *
 * The claim under test is not "a value can be read from a file". It is the
 * three things the `!!js process.env.MOUMANTAI_PAIRING_REQUIRED` row expression
 * could not do:
 *
 *   1. **Layers.** The row's `config:` block resolves as the composition `base`
 *      and `$DSH_HOME/settings.yaml` as the user layer above it, and
 *      `describe()` reports which one a value came from — which is the whole
 *      reason `moumantai config show` can attribute anything.
 *   2. **Live.** Editing the document while the host runs changes the next
 *      handshake's verdict, with no restart. That is asserted over a REAL
 *      socket, because "the getter returns true" and "the gate refuses the
 *      device" are different claims and only the second one matters.
 *   3. **One table of defaults.** The zod row schema and the schemastery
 *      namespace schema read the same constants, so a `settings.yaml` that
 *      resets a key lands where the row that never set it would have.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { bootTestHost, type TestHost } from '@moumantai/test-support'
import { CloseCode, ProtocolErrorCode } from '@moumantai/protocol/generated/moumantai/v1'
import type {} from '@moumantai/runtime'
// Through the row's own export, not the package barrel: `runtime/src/index.ts`
// is shared with four other lanes and these two constants do not need to be in
// it for anything but this assertion.
import { DEVICES_NAMESPACE, DEFAULT_WINDOW_MINUTES } from '@moumantai/runtime/devices'
import {
  Config,
  DEVICE_SERVER_DEFAULTS,
  DEVICE_SERVER_NAMESPACE,
  DeviceServerSettingsSchema,
  knobsOf,
  limitsOf,
  liveKnobsOf,
} from '../src/index.ts'
import type { AdminEndpointFile } from '../src/admin/index.ts'
import { connect, hello, ofCase } from './transport/support.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/** One authenticated admin call against the running host. */
async function admin(
  current: TestHost,
  route: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const file = path.join(current.home, 'moumantai', 'admin.json')
  const { url, token } = JSON.parse(fs.readFileSync(file, 'utf8')) as AdminEndpointFile
  const response = await fetch(`${url}${route}`, {
    method: 'GET',
    headers: { accept: 'application/json', authorization: `Bearer ${token}` },
  })
  const text = await response.text()
  return { status: response.status, json: text ? (JSON.parse(text) as never) : {} }
}

/** The descriptor for one namespace out of a `GET /admin/settings` payload. */
function namespaceOf(json: Record<string, unknown>, ns: string): Record<string, unknown> {
  const list = json['namespaces'] as Array<Record<string, unknown>>
  const found = list.find((entry) => entry['ns'] === ns)
  if (found === undefined)
    throw new Error(`no namespace ${ns} in ${list.map((e) => e['ns']).join(', ')}`)
  return found
}

/** Update the operator settings through the host's settings document and wait for it to apply. */
async function publishDocument(
  current: TestHost,
  document: Record<string, Record<string, unknown>>,
  settled: () => boolean,
): Promise<void> {
  for (const [ns, patch] of Object.entries(document)) {
    await current.ctx.settings.update(ns, patch)
  }
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (settled()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('the settings document was never republished')
}

describe('the defaults table', () => {
  it('feeds the row schema and the plain settings schema alike', () => {
    // Two hand-written copies of the same numbers is how a document that RESETS
    // a key ends up somewhere the row that never set it would not have been.
    const row = liveKnobsOf(Config({}))
    const namespace = DeviceServerSettingsSchema(null)

    expect(row).toEqual(DEVICE_SERVER_DEFAULTS)
    expect(namespace).toEqual(DEVICE_SERVER_DEFAULTS)
    expect(
      knobsOf({
        devMode: false,
        path: '/',
        idleWaitMs: 2_000,
        maxPayload: 2 * 1024 * 1024,
        backpressureThresholdBytes: 1024 * 1024,
        neighbourDebounceMs: 150,
        ...namespace,
      }),
    ).toEqual(DEVICE_SERVER_DEFAULTS)
    expect(limitsOf(namespace)).toEqual({
      turn: DEVICE_SERVER_DEFAULTS.rateLimit.turnsPer30s,
      action: DEVICE_SERVER_DEFAULTS.rateLimit.actionsPer30s,
      view: DEVICE_SERVER_DEFAULTS.rateLimit.viewsPer30s,
      fetch: DEVICE_SERVER_DEFAULTS.rateLimit.fetchesPer30s,
      reset: DEVICE_SERVER_DEFAULTS.rateLimit.resetsPer30s,
    })
    // v1 parity, stated once so a change to the table has to change this line.
    expect(DEVICE_SERVER_DEFAULTS.pairingRequired).toBe(true)
  })

  it('refuses the same values in both: every numeric knob is at least 1', () => {
    const numeric = [
      'handshakeTimeoutMs',
      'maxUnauthenticatedSockets',
      'maxHelloBytes',
      'maxPreAuthFrames',
      'maxPreAuthBytes',
    ] as const
    // The document is untyped YAML; so is what this hands the schema.
    const resolve = (value: unknown) => DeviceServerSettingsSchema(value as never)
    for (const key of numeric) {
      expect(() => Config({ [key]: 0 } as never), key).toThrow()
      expect(() => resolve({ [key]: 0 }), key).toThrow()
      expect(resolve({ [key]: 1 })[key]).toBe(1)
    }
    for (const key of Object.keys(DEVICE_SERVER_DEFAULTS.rateLimit)) {
      expect(() => Config({ rateLimit: { [key]: 0 } } as never), key).toThrow()
      expect(() => resolve({ rateLimit: { [key]: 0 } }), key).toThrow()
    }
  })
})

describe('the moumantai-device-server namespace', () => {
  it('takes the user layer at boot and then follows the document live', async () => {
    host = await bootTestHost({
      settings: { [DEVICE_SERVER_NAMESPACE]: { pairingRequired: false } },
    })
    expect(host.ctx.mmtDeviceServer.pairingRequired).toBe(false)

    // Pairing off: an unknown device is admitted and recorded as approved. The
    // socket stays OPEN across the edit below, because a knob that only takes
    // effect on the next connection is not the same claim as a live one.
    const open = await connect(host.port, hello('walk-up'))
    await open.wait(ofCase('helloOk'), 'helloOk')
    expect(host.ctx.mmtDevices.get('walk-up')?.state).toBe('approved')

    // The operator edits `settings.yaml` while the host is running.
    const current = host
    await publishDocument(
      current,
      { [DEVICE_SERVER_NAMESPACE]: { pairingRequired: true, rateLimit: { viewsPer30s: 1 } } },
      () => current.ctx.mmtDeviceServer.pairingRequired,
    )

    // The limiter is the one knob the shell cannot re-read at the point of use
    // — it holds the ceiling so it can compare it against timestamps it already
    // has — so it is the one that needs `scope.watch`, and this is the assertion
    // that the watch is wired. The shipped budget is 60 views per 30 s: two
    // `viewing` frames in a row are refused only because the document says 1.
    open.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    open.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    const limited = await open.wait(ofCase('error'), 'rate-limited error frame')
    if (limited.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(limited.msg.payload.value.code).toBe(ProtocolErrorCode.RATE_LIMITED)
    open.close()

    // No restart: the very next handshake is gated too. `stranger` has no row,
    // and no enrollment window is open, so it is reject-and-forget.
    const refused = await connect(host.port, hello('stranger'))
    expect(await refused.closed).toBe(CloseCode.PAIRING_REQUIRED)
    expect(host.ctx.mmtDevices.get('stranger')).toBeUndefined()
  }, 180_000)

  it('reports every layer through GET /admin/settings', async () => {
    host = await bootTestHost({
      settings: { [DEVICE_SERVER_NAMESPACE]: { pairingRequired: false } },
    })

    const listed = await admin(host, '/admin/settings')
    expect(listed.status).toBe(200)

    const shell = namespaceOf(listed.json, DEVICE_SERVER_NAMESPACE)
    expect(shell['applies']).toBe('live')
    // The key the operator set is in the USER section...
    expect((shell['user'] as Record<string, unknown>)['pairingRequired']).toBe(false)
    // ...and one nobody touched resolves to the shipped default.
    expect(shell['user']).not.toHaveProperty('handshakeTimeoutMs')
    expect((shell['value'] as Record<string, unknown>)['handshakeTimeoutMs']).toBe(
      DEVICE_SERVER_DEFAULTS.handshakeTimeoutMs,
    )

    // The devices namespace resolves its default window from its row schema.
    const devices = namespaceOf(listed.json, DEVICES_NAMESPACE)
    expect((devices['value'] as Record<string, unknown>)['defaultWindowMinutes']).toBe(
      DEFAULT_WINDOW_MINUTES,
    )

    // An operator sees the WHOLE host, DSH's own namespaces included.
    const every = (listed.json['namespaces'] as Array<Record<string, unknown>>).map((e) => e['ns'])
    expect(every).toContain('agent-default-model')
  }, 180_000)

  it('names the settings document and materializes it', async () => {
    host = await bootTestHost()
    const document = path.join(host.profileDir, 'cordis.patch.yml')

    const answer = await admin(host, '/admin/settings/document')
    expect(answer.status).toBe(200)
    expect(answer.json['path']).toBe(document)
    expect(answer.json['writable']).toBe(true)
    // `config edit` spawns an editor on this path, so the file has to be there
    // when the editor opens it.
    expect(fs.existsSync(document)).toBe(true)
  }, 180_000)
})

describe('the moumantai-devices namespace', () => {
  it('supplies the enrollment window `device pair` opens when given no minutes', async () => {
    host = await bootTestHost({ settings: { [DEVICES_NAMESPACE]: { defaultWindowMinutes: 12 } } })
    expect(host.ctx.mmtDevices.defaultWindowMinutes).toBe(12)

    const file = path.join(host.home, 'moumantai', 'admin.json')
    const { url, token } = JSON.parse(fs.readFileSync(file, 'utf8')) as AdminEndpointFile
    const response = await fetch(`${url}/admin/devices/pair`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    })
    const body = (await response.json()) as { until: string | null }
    expect(response.status).toBe(200)
    expect(body.until).not.toBeNull()

    // 12 minutes, not the CLI's hardcoded 5 and not "closed".
    const until = host.ctx.mmtDevices.windowUntil()
    expect(until).not.toBeNull()
    const minutes = Math.round((until!.getTime() - Date.now()) / 60_000)
    expect(minutes).toBe(12)
  }, 180_000)
})
