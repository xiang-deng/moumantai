/**
 * A `node:http` server that speaks the stage-5 admin API (contract §3).
 *
 * Lane L builds the real `mmt-admin` realm in phase 5b; until then this is what
 * the CLI's admin commands are tested against. It is deliberately a REAL socket
 * rather than a stubbed `fetch`: the things most likely to be wrong in a client
 * are the ones a stub hides — the bearer header, the JSON error envelope, the
 * status codes, the query string on `DELETE`, and what happens when the port
 * stops answering.
 *
 * The state is a plain object the test seeds and then asserts on, so a command's
 * effect is observed on the server side, not only in what it printed.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { DeviceRecord, InstallRecord } from '../../src/index.ts'

/** Everything the fake host holds. */
export interface FakeAdminState {
  apps: InstallRecord[]
  /**
   * What the next install or update answers in `warnings` — the build-scoped
   * authoring findings the real host returns beside the record. Seeded per test
   * because they belong to a build, not to an app: nothing here stores them on
   * the record, which is exactly the contract being asserted.
   */
  installWarnings: string[]
  devices: DeviceRecord[]
  pairingWindow: { until: string } | null
  config: {
    profile: string
    dshHome: string
    devicePort: number
    pairingRequired: boolean
    version: string
  }
}

/** One request the server saw. */
/** What a per-test route hook sees. */
export interface FakeRouteRequest {
  method: string
  url: URL
  authorized: boolean
  body?: unknown
}

/**
 * A per-test slice of the fake admin API, tried before the built-in table.
 * Answer with `send`/`fail` and return `true`, or return `false` to fall
 * through. Lanes adding admin routes register their fakes here instead of
 * editing the shared table.
 */
export type FakeRoutes = (
  req: FakeRouteRequest,
  send: (status: number, payload: unknown) => void,
  fail: (status: number, code: string, message: string) => void,
) => boolean | Promise<boolean>

export interface SeenRequest {
  method: string
  url: string
  authorized: boolean
  body?: unknown
}

/** A running fake host. */
export interface FakeAdmin {
  url: string
  token: string
  state: FakeAdminState
  /** Every request, in order. */
  seen: SeenRequest[]
  /** Write `$DSH_HOME/moumantai/admin.json` so the CLI can find this server. */
  publish(home: string): void
  close(): Promise<void>
}

/** An install record with the fields the CLI prints. */
export function appRecord(appId: string, overrides: Partial<InstallRecord> = {}): InstallRecord {
  return {
    appId,
    displayName: appId,
    description: '',
    icon: 'science',
    color: '#607D8B',
    version: '0.1.0',
    state: 'active',
    source: `/src/${appId}`,
    sourceKind: 'local',
    artifactHash: 'a'.repeat(64),
    requestedCapabilities: [],
    grantedCapabilities: [],
    ...overrides,
  }
}

/** A device record with the fields the CLI prints. */
export function deviceRecord(
  deviceId: string,
  overrides: Partial<DeviceRecord> = {},
): DeviceRecord {
  const base: DeviceRecord = {
    deviceId,
    paired: false,
    state: 'pending',
    label: '',
    lastSeenAt: 1_777_000_000_000,
  }
  const merged = { ...base, ...overrides }
  // `paired` and `state` are two spellings of one truth; keep them consistent
  // whichever one the test set.
  if (overrides.state === undefined && overrides.paired !== undefined) {
    merged.state = overrides.paired ? 'approved' : 'pending'
  }
  if (overrides.paired === undefined && overrides.state !== undefined) {
    merged.paired = overrides.state === 'approved'
  }
  return merged
}

/**
 * Start the fake admin host.
 *
 * @param seed - initial state; anything omitted gets an empty default.
 * @returns the running server.
 */
export async function startFakeAdmin(
  seed: Partial<FakeAdminState> = {},
  options: { routes?: FakeRoutes } = {},
): Promise<FakeAdmin> {
  const state: FakeAdminState = {
    apps: seed.apps ?? [],
    installWarnings: seed.installWarnings ?? [],
    devices: seed.devices ?? [],
    pairingWindow: seed.pairingWindow ?? null,
    config: seed.config ?? {
      profile: 'moumantai',
      dshHome: '/tmp/dsh-home',
      devicePort: 3000,
      pairingRequired: true,
      version: '0.1.0',
    },
  }
  const token = 'f'.repeat(64)
  const seen: SeenRequest[] = []

  const server: Server = createServer((req, res) => {
    void handle(req, res, state, token, seen, options.routes)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fake admin did not bind')
  const url = `http://127.0.0.1:${String(address.port)}`

  return {
    url,
    token,
    state,
    seen,
    publish(home) {
      const dir = path.join(home, 'moumantai')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        path.join(dir, 'admin.json'),
        JSON.stringify(
          { url, token, pid: process.pid, startedAt: new Date().toISOString() },
          undefined,
          2,
        ),
        'utf8',
      )
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  state: FakeAdminState,
  token: string,
  seen: SeenRequest[],
  routes?: FakeRoutes,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const route = url.pathname
  const authorized = req.headers.authorization === `Bearer ${token}`
  const body = await readBody(req)
  seen.push({
    method: req.method ?? 'GET',
    url: req.url ?? '/',
    authorized,
    ...(body === undefined ? {} : { body }),
  })

  const send = (status: number, payload: unknown): void => {
    const text = JSON.stringify(payload)
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(text)
  }
  const fail = (status: number, code: string, message: string): void =>
    send(status, { error: { code, message } })
  if (routes !== undefined) {
    const handled = await routes(
      { method: req.method ?? 'GET', url, authorized, ...(body === undefined ? {} : { body }) },
      send,
      fail,
    )
    if (handled) return
  }

  // `/healthz` and `/assets/*` are the only unauthenticated routes.
  if (route === '/healthz') {
    send(200, { ok: true, pid: process.pid, uptimeMs: 1234, devicePort: state.config.devicePort })
    return
  }
  if (!route.startsWith('/admin/')) {
    fail(404, 'NOT_FOUND', `no route ${route}`)
    return
  }
  if (!authorized) {
    fail(401, 'UNAUTHORIZED', 'admin routes need Authorization: Bearer <token>')
    return
  }

  const segments = route.split('/').filter(Boolean) // ['admin', …]
  const [, area, id, action] = segments

  if (area === 'config') {
    send(200, state.config)
    return
  }

  if (area === 'apps') {
    if (req.method === 'GET' && id === undefined) {
      send(200, { apps: state.apps })
      return
    }
    if (req.method === 'GET' && id !== undefined) {
      const app = state.apps.find((a) => a.appId === id)
      if (!app) return fail(404, 'APP_NOT_INSTALLED', `no app "${id}"`)
      send(200, { app, warm: false, generation: 1 })
      return
    }
    if (req.method === 'POST' && id === undefined) {
      const payload = body as { src: string; approve?: boolean; link?: boolean }
      const appId = path.basename(payload.src)
      const app = appRecord(appId, {
        source: payload.src,
        sourceKind: payload.link === true ? 'local' : 'registry',
        requestedCapabilities: ['http'],
        grantedCapabilities: payload.approve === true ? ['http'] : [],
        state: payload.approve === true ? 'active' : 'staged',
      })
      state.apps.push(app)
      send(200, { app, warnings: state.installWarnings })
      return
    }
    if (req.method === 'POST' && action === 'update') {
      const app = state.apps.find((a) => a.appId === id)
      if (!app) return fail(404, 'APP_NOT_INSTALLED', `no app "${String(id)}"`)
      app.version = '0.2.0'
      app.artifactHash = 'b'.repeat(64)
      send(200, { app, warnings: state.installWarnings })
      return
    }
    if (req.method === 'POST' && action === 'approve') {
      const app = state.apps.find((a) => a.appId === id)
      if (!app) return fail(404, 'APP_NOT_INSTALLED', `no app "${String(id)}"`)
      app.grantedCapabilities = [...app.requestedCapabilities]
      app.state = 'active'
      send(200, { app })
      return
    }
    if (req.method === 'DELETE' && id !== undefined) {
      const index = state.apps.findIndex((a) => a.appId === id)
      if (index < 0) return fail(404, 'APP_NOT_INSTALLED', `no app "${id}"`)
      state.apps.splice(index, 1)
      send(200, { removed: true, purge: url.searchParams.get('purge') === 'true' })
      return
    }
  }

  if (area === 'devices') {
    if (req.method === 'GET' && id === undefined) {
      send(200, { devices: state.devices, pairingWindow: state.pairingWindow })
      return
    }
    if (req.method === 'POST' && id === 'pair') {
      // An omitted length means "the host's default": the fake applies v1's 5.
      const minutes = Number((body as { minutes?: number }).minutes ?? 5)
      state.pairingWindow =
        minutes > 0 ? { until: new Date(1_777_000_000_000 + minutes * 60_000).toISOString() } : null
      send(200, { until: state.pairingWindow?.until ?? null })
      return
    }
    if (req.method === 'POST' && id === 'prune') {
      // Mirrors the runtime's `pruneVictims`: `all` takes everything, otherwise
      // only non-approved rows, by `unpaired` or by age.
      const selector = (body ?? {}) as {
        all?: boolean
        unpaired?: boolean
        olderThanDays?: number
      }
      const cutoff =
        selector.olderThanDays === undefined
          ? undefined
          : Date.now() - selector.olderThanDays * 86_400_000
      const doomed = (device: DeviceRecord): boolean => {
        if (selector.all === true) return true
        if (device.state === 'approved') return false
        if (selector.unpaired === true) return true
        return cutoff !== undefined && device.lastSeenAt < cutoff
      }
      const removed = state.devices.filter(doomed).length
      state.devices = state.devices.filter((d) => !doomed(d))
      send(200, { removed, selector })
      return
    }
    if (req.method === 'POST' && id !== undefined) {
      const matches = resolveDevice(state.devices, id)
      if (matches.length === 0) return fail(404, 'DEVICE_UNKNOWN', `no device matching "${id}"`)
      if (matches.length > 1) {
        return fail(
          409,
          'DEVICE_CODE_AMBIGUOUS',
          `${String(matches.length)} devices share that code`,
        )
      }
      const device = matches[0]!
      if (action === 'approve') {
        device.paired = true
        device.state = 'approved'
        const name = (body as { name?: string }).name
        if (name !== undefined) device.label = name
        send(200, { device })
        return
      }
      if (action === 'revoke') {
        device.paired = false
        device.state = 'revoked'
        send(200, { device })
        return
      }
      if (action === 'forget') {
        state.devices = state.devices.filter((d) => d.deviceId !== device.deviceId)
        send(200, { removed: true })
        return
      }
      if (action === 'rename') {
        device.label = String((body as { name?: string }).name ?? '')
        send(200, { device })
        return
      }
    }
  }

  fail(404, 'NOT_FOUND', `no route ${req.method ?? ''} ${route}`)
}

/** The host's own `:id` resolution: full device id, else the 4-char code. */
function resolveDevice(devices: DeviceRecord[], token: string): DeviceRecord[] {
  const exact = devices.find((d) => d.deviceId === token)
  if (exact) return [exact]
  const code = token.toUpperCase()
  return devices.filter((d) => d.deviceId.slice(-4).toUpperCase() === code)
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  if (chunks.length === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}
