/**
 * T5.2 — the admin realm, against the REAL isolated web server.
 *
 * The realm is a `cordis:group` row with `isolate: { webServer: true }`, so
 * `ctx.webServer` inside it is a second `dsh-host-webserver` bound to
 * `127.0.0.1` while the device socket keeps the one on `0.0.0.0` (P13). Two
 * things follow, and both are asserted here rather than assumed: an admin route
 * is NOT reachable on the device port, and the device port's socket path is not
 * reachable on the admin port.
 *
 * Every request goes through `fetch` over a real loopback socket, with the token
 * read out of `$DSH_HOME/moumantai/admin.json` — exactly the path the CLI takes.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bootTestHost, type TestHost } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import type { AdminEndpointFile } from '../src/admin/index.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/** Read the rendezvous file the running host published. */
function endpoint(current: TestHost): AdminEndpointFile {
  const file = path.join(current.home, 'moumantai', 'admin.json')
  return JSON.parse(fs.readFileSync(file, 'utf8')) as AdminEndpointFile
}

/** One authenticated admin call. */
async function call(
  current: TestHost,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const { url, token } = endpoint(current)
  const response = await fetch(`${url}${route}`, {
    method,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return {
    status: response.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  }
}

/** A non-loopback IPv4 address of this machine, when it has one. */
function localIpv4(): string | undefined {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
  return undefined
}

describe('the admin realm', () => {
  it('publishes a rendezvous file naming a loopback port and a per-process token', async () => {
    host = await bootTestHost()
    const published = endpoint(host)

    expect(published.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    // 32 random bytes, hex. Minted per process start, so a token from a dead
    // host is useless even if the file survived a crash.
    expect(published.token).toMatch(/^[0-9a-f]{64}$/)
    expect(published.pid).toBe(process.pid)
    expect(Number.isFinite(Date.parse(published.startedAt))).toBe(true)
    // The admin port is NOT the device port.
    expect(published.url.endsWith(`:${String(host.port)}`)).toBe(false)
  }, 120_000)

  it('/healthz answers without a token and reports the device port', async () => {
    host = await bootTestHost()
    const { url } = endpoint(host)
    const response = await fetch(`${url}/healthz`)
    const body = (await response.json()) as {
      ok: boolean
      pid: number
      devicePort: number
      uptimeMs: number
    }

    expect(response.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.pid).toBe(process.pid)
    // The port a device actually reached, read off the live web server rather
    // than off config — which is what the old `|| 3000` fallback got wrong.
    expect(body.devicePort).toBe(host.port)
    expect(body.uptimeMs).toBeGreaterThanOrEqual(0)
  }, 120_000)

  it('refuses an /admin route without the bearer token', async () => {
    host = await bootTestHost()
    const { url, token } = endpoint(host)

    const anonymous = await fetch(`${url}/admin/apps`)
    expect(anonymous.status).toBe(401)
    expect(await anonymous.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: expect.stringContaining('Bearer') },
    })

    const wrong = await fetch(`${url}/admin/apps`, {
      headers: { authorization: `Bearer ${token}x` },
    })
    expect(wrong.status).toBe(401)

    const right = await fetch(`${url}/admin/apps`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(right.status).toBe(200)
  }, 120_000)

  it('is not reachable on the device port, and the device path is not on the admin port', async () => {
    host = await bootTestHost()
    const { url, token } = endpoint(host)

    // The isolation is structural: this plugin never holds a reference to the
    // LAN-facing server, so the route cannot be there by mistake.
    const onDevicePort = await fetch(`http://127.0.0.1:${String(host.port)}/admin/apps`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(onDevicePort.status).toBe(404)

    // And the admin server has no upgrade route, so a WebSocket handshake
    // against it is refused rather than admitted.
    const upgrade = await fetch(`${url}/`, {
      headers: { upgrade: 'websocket', connection: 'Upgrade' },
    }).catch(() => undefined)
    expect(upgrade === undefined || upgrade.status >= 400).toBe(true)
  }, 120_000)

  it('reports the host configuration the CLI prints', async () => {
    host = await bootTestHost()
    const { status, json } = await call(host, 'GET', '/admin/config')

    expect(status).toBe(200)
    expect(json).toEqual({
      profile: 'moumantai-test',
      // `moumantai workspace path` prints `<dshHome>/moumantai`, so this
      // field is load-bearing rather than informational.
      dshHome: host.home,
      devicePort: host.port,
      pairingRequired: false,
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    })
  }, 120_000)

  it('lists apps, and 404s an app that is not installed', async () => {
    host = await bootTestHost()

    expect(await call(host, 'GET', '/admin/apps')).toEqual({ status: 200, json: { apps: [] } })

    const missing = await call(host, 'GET', '/admin/apps/nope')
    expect(missing.status).toBe(404)
    // A typed runtime error's own code passes straight through, so the CLI
    // branches on data rather than on prose.
    expect(missing.json).toEqual({
      error: { code: 'APP_NOT_INSTALLED', message: expect.any(String) },
    })

    for (const [method, route] of [
      ['POST', '/admin/apps/nope/update'],
      ['POST', '/admin/apps/nope/approve'],
      ['DELETE', '/admin/apps/nope?purge=false'],
    ] as const) {
      const answer = await call(host, method, route, {})
      expect(answer.status, `${method} ${route}`).toBe(404)
    }
  }, 120_000)

  it('refuses an install with no src, and a link install with a relative path', async () => {
    host = await bootTestHost()

    const empty = await call(host, 'POST', '/admin/apps', {})
    expect(empty.status).toBe(400)
    expect(empty.json).toEqual({
      error: { code: 'BAD_REQUEST', message: expect.stringContaining('src') },
    })

    const relative = await call(host, 'POST', '/admin/apps', { src: './somewhere', link: true })
    expect(relative.status).toBe(400)
    expect(relative.json).toEqual({
      error: { code: 'BAD_REQUEST', message: expect.stringContaining('absolute') },
    })
  }, 120_000)

  it('drives the whole device surface: pair, list, approve, rename, revoke, forget, prune', async () => {
    host = await bootTestHost()

    // Closed by default.
    expect((await call(host, 'GET', '/admin/devices')).json).toEqual({
      devices: [],
      pairingWindow: null,
    })

    const opened = await call(host, 'POST', '/admin/devices/pair', { minutes: 5 })
    expect(opened.status).toBe(200)
    expect(typeof opened.json['until']).toBe('string')
    expect(
      ((await call(host, 'GET', '/admin/devices')).json['pairingWindow'] as { until: string })
        .until,
    ).toBe(opened.json['until'])

    // `{ minutes: 0 }` closes it, and answers `until: null` — the shape the
    // CLI branches on to print "Enrollment window closed."
    expect((await call(host, 'POST', '/admin/devices/pair', { minutes: 0 })).json).toEqual({
      until: null,
    })

    // Approving a token nothing matches is a 404, not a fabricated row (R4 M3).
    const typo = await call(host, 'POST', '/admin/devices/dev-abcd/approve', { name: 'kitchen' })
    expect(typo.status).toBe(404)
    expect(typo.json).toEqual({
      error: { code: 'DEVICE_UNKNOWN', message: expect.stringContaining('dev-abcd') },
    })
    // And the error message is not double-prefixed with its own code, which is
    // what made the CLI print `DEVICE_UNKNOWN: DEVICE_UNKNOWN: ...`.
    expect((typo.json['error'] as { message: string }).message).not.toContain('DEVICE_UNKNOWN')
    expect((await call(host, 'GET', '/admin/devices')).json['devices']).toEqual([])

    // The window is how a device the host has never heard from becomes
    // approvable: it connects, the gate records `pending`, and this flips it.
    await call(host, 'POST', '/admin/devices/pair', { minutes: 5 })
    await host.ctx.mmtDevices.gate({ deviceId: 'dev-abcd' }, true)
    const approved = await call(host, 'POST', '/admin/devices/dev-abcd/approve', {
      name: 'kitchen',
    })
    expect(approved.status).toBe(200)
    expect(approved.json['device']).toEqual(
      expect.objectContaining({
        deviceId: 'dev-abcd',
        state: 'approved',
        paired: true,
        label: 'kitchen',
        code: 'ABCD',
      }),
    )

    // The four-character code addresses the same row.
    const renamed = await call(host, 'POST', '/admin/devices/ABCD/rename', { name: 'hallway' })
    expect(renamed.json['device']).toEqual(expect.objectContaining({ label: 'hallway' }))

    const revoked = await call(host, 'POST', '/admin/devices/ABCD/revoke', {})
    expect(revoked.json['device']).toEqual(
      expect.objectContaining({ state: 'revoked', paired: false }),
    )

    // `forget` answers `{ removed }`, not `{ device }` — the row is gone.
    expect((await call(host, 'POST', '/admin/devices/ABCD/forget', {})).json).toEqual({
      removed: true,
    })
    expect((await call(host, 'POST', '/admin/devices/ABCD/forget', {})).status).toBe(404)

    expect((await call(host, 'POST', '/admin/devices/prune', { olderThanDays: 1 })).json).toEqual({
      removed: 0,
      selector: { olderThanDays: 1 },
    })
  }, 120_000)

  it('answers an ambiguous four-character code with 409 DEVICE_CODE_AMBIGUOUS', async () => {
    host = await bootTestHost()
    await host.ctx.mmtDevices.openWindow(5)
    await host.ctx.mmtDevices.gate({ deviceId: 'aaaa-0a1f' }, true)
    await host.ctx.mmtDevices.gate({ deviceId: 'bbbb-0a1f' }, true)
    await host.ctx.mmtDevices.approve('aaaa-0a1f')
    await host.ctx.mmtDevices.approve('bbbb-0a1f')

    const clash = await call(host, 'POST', '/admin/devices/0A1F/approve', {})
    expect(clash.status).toBe(409)
    expect(clash.json).toEqual({
      error: { code: 'DEVICE_CODE_AMBIGUOUS', message: expect.stringContaining('full device id') },
    })
    // Neither device was touched: guessing here would approve one nobody
    // looked at.
    expect(host.ctx.mmtDevices.list().map((d) => d.state)).toEqual(['approved', 'approved'])
  }, 120_000)

  it('serves a cached asset without a token and 404s anything that is not one', async () => {
    host = await bootTestHost()
    const { url } = endpoint(host)
    const assets = path.join(host.ctx.mmtDatabases.appDir('spend-tracker'), 'assets')
    fs.mkdirSync(assets, { recursive: true })
    fs.writeFileSync(path.join(assets, 'abc123.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const hit = await fetch(`${url}/assets/spend-tracker/abc123.png`)
    expect(hit.status).toBe(200)
    expect(hit.headers.get('content-type')).toBe('image/png')
    // Content-addressed, so the bytes behind a name never change.
    expect(hit.headers.get('cache-control')).toContain('immutable')
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    )

    // Attacker-influenced bytes: never let a browser guess a type for them.
    expect(hit.headers.get('x-content-type-options')).toBe('nosniff')

    // A well-formed name with nothing behind it is a 404; a malformed request
    // is a 400. Telling those apart is what makes the traversal cases below
    // meaningful instead of "everything is 404 anyway".
    expect((await fetch(`${url}/assets/spend-tracker/missing.png`)).status).toBe(404)
    expect((await fetch(`${url}/assets/spend-tracker/..%2F..%2Fdb.sqlite`)).status).toBe(400)
    expect((await fetch(`${url}/assets/spend-tracker`)).status).toBe(400)

    // Both read-only routes sit ABOVE the bearer check on this listener, so
    // they need the same method guard the device listener applies — otherwise
    // the admin port answers a POST with the bytes.
    const posted = await fetch(`${url}/assets/spend-tracker/abc123.png`, { method: 'POST' })
    expect(posted.status).toBe(405)
    expect(posted.headers.get('allow')).toBe('GET, HEAD')
    expect((await fetch(`${url}/healthz`, { method: 'DELETE' })).status).toBe(405)
    // HEAD still works: Node drops the body for us, so the same handler serves it.
    expect((await fetch(`${url}/healthz`, { method: 'HEAD' })).status).toBe(200)
  }, 120_000)

  it('unknown routes and bad bodies get the same error envelope', async () => {
    host = await bootTestHost()
    const { url, token } = endpoint(host)

    const unknown = await call(host, 'GET', '/admin/nope')
    expect(unknown.status).toBe(404)
    expect(unknown.json).toEqual({ error: { code: 'NOT_FOUND', message: expect.any(String) } })

    const malformed = await fetch(`${url}/admin/devices/pair`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{not json',
    })
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toEqual({
      error: { code: 'BAD_REQUEST', message: expect.any(String) },
    })
  }, 120_000)

  it('publishes the realm own bind rather than a hardcoded 127.0.0.1 (R3 P2)', async () => {
    host = await bootTestHost()
    const published = endpoint(host)

    // The `host` and `port` are row config; a literal in the rendezvous file
    // sends the CLI to an address the server may not be on.
    const realm = await fetch(`${published.url}/healthz`)
    expect(realm.status).toBe(200)
    const body = (await realm.json()) as { devicePort: number }
    expect(body.devicePort).toBe(host.port)

    // And the bind IS loopback, so the same request from a non-loopback local
    // address is refused at the socket rather than answered.
    const nonLoopback = new URL(published.url)
    expect(nonLoopback.hostname).toBe('127.0.0.1')
    const lanUrl = `http://${localIpv4() ?? '127.0.0.1'}:${nonLoopback.port}/healthz`
    if (localIpv4() !== undefined) {
      await expect(fetch(lanUrl, { signal: AbortSignal.timeout(2_000) })).rejects.toThrow()
    }
  }, 120_000)

  it('holds the endpoint file at 0600 and compares the token in constant time', async () => {
    host = await bootTestHost()
    const file = path.join(host.home, 'moumantai', 'admin.json')
    const { url, token } = endpoint(host)

    // The file IS the credential; on POSIX the mode is the protection, on
    // Windows only the read-only bit survives, so assert the bits we set.
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)
    }

    // `tokenMatches` is length-checked then `timingSafeEqual`; the observable
    // contract is that every wrong shape is a 401 and only the exact header is
    // a 200.
    for (const header of [
      '',
      'Bearer',
      `Bearer ${token.slice(0, -1)}`,
      `Bearer ${token}extra`,
      `bearer ${token}`,
      token,
    ]) {
      const answer = await fetch(`${url}/admin/apps`, { headers: { authorization: header } })
      expect(answer.status, `authorization: "${header}"`).toBe(401)
    }
    expect(
      (await fetch(`${url}/admin/apps`, { headers: { authorization: `Bearer ${token}` } })).status,
    ).toBe(200)
  }, 120_000)

  it('413s a body over the limit with BODY_TOO_LARGE (R3 deny path)', async () => {
    host = await bootTestHost()
    const { url, token } = endpoint(host)

    const answer = await fetch(`${url}/admin/devices/pair`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ minutes: 5, padding: 'x'.repeat(1024 * 1024 + 64) }),
    })
    expect(answer.status).toBe(413)
    expect(await answer.json()).toEqual({
      error: { code: 'BODY_TOO_LARGE', message: expect.any(String) },
    })
    // Nothing was applied: the body never finished being read.
    expect(host.ctx.mmtDevices.windowUntil()).toBeNull()
  }, 120_000)

  it('refuses an enrollment window longer than a day (R4 m8)', async () => {
    host = await bootTestHost()

    const long = await call(host, 'POST', '/admin/devices/pair', { minutes: 100_000 })
    expect(long.status).toBe(400)
    expect(long.json).toEqual({
      error: { code: 'BAD_REQUEST', message: expect.stringContaining('1440') },
    })
    expect(host.ctx.mmtDevices.windowUntil()).toBeNull()

    // Exactly a day is fine, and it is the ceiling the store clamps to.
    const day = await call(host, 'POST', '/admin/devices/pair', { minutes: 1_440 })
    expect(day.status).toBe(200)
  }, 120_000)

  it('deletes the rendezvous file on dispose, so the CLI reports the host as down', async () => {
    host = await bootTestHost({ keepHome: true })
    const home = host.home
    const file = path.join(home, 'moumantai', 'admin.json')
    const { url } = endpoint(host)
    expect(fs.existsSync(file)).toBe(true)

    await host.dispose()
    host = undefined

    // A file naming a dead port would make the CLI print a confident "the
    // host is running" and then fail on the first call.
    expect(fs.existsSync(file)).toBe(false)
    await expect(fetch(`${url}/healthz`)).rejects.toThrow()
    fs.rmSync(home, { recursive: true, force: true })
  }, 120_000)
})
