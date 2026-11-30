/**
 * T7.10 / D6 — the maintenance slice of the admin route table.
 *
 * Two layers, deliberately:
 *
 *  - **The branch matrix**, driven directly on a real root `Context`: the paths
 *    the slice claims, the paths it leaves alone, the body shape it answers, and
 *    the codes a client branches on. Cheap, so every branch gets a case.
 *  - **The wiring**, once, against the REAL admin realm through its published
 *    URL and bearer token. `POST /admin/db/prune` reads `ctx.mmtControlStore`,
 *    which a plugin fiber can only see when the row declares it: the slice
 *    answered 500 `cannot get property "mmtControlStore" without inject` until
 *    that name joined `src/admin/index.ts`'s `inject`. Nothing in the
 *    direct-drive layer can catch that — a root fiber resolves any service — so
 *    the requirement is pinned here rather than by a manual curl.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context, Service } from '@deepseek-ai/cordis'
import { AppDatabases, DAY_MS } from '@moumantai/runtime'
import type {} from '@moumantai/runtime'
import {
  bootTestHost,
  fixtureAppDir,
  tempHome,
  writeFakeDsh,
  type TestHost,
} from '@moumantai/test-support'
import { maintenanceRoutes } from '../src/admin/routes/maintenance.ts'
import { sendThrown, type AdminDeps } from '../src/admin/index.ts'
import type { AdminEndpointFile } from '../src/admin/index.ts'

const temps: string[] = []
let ctx: Context | undefined
let host: TestHost | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-ds-maint-'))
  temps.push(dir)
  return dir
}

/** The control store reduced to the one table the prune route touches. */
class StubControlStore extends Service {
  readonly rows = new Map<string, { createdAt: number }>()
  readonly domain = {
    table: () => ({
      entries: () => this.rows.entries(),
      delete: async (key: string) => this.rows.delete(key),
    }),
  } as never
  constructor(context: Context) {
    super(context, 'mmtControlStore')
  }
}

interface Harness {
  deps: AdminDeps
  store: StubControlStore
  appsRoot: string
}

function harness(installed: string[] = ['notes']): Harness {
  const appsRoot = tempDir()
  const root = new Context()
  ctx = root
  const store = new StubControlStore(root)
  new AppDatabases(root, { appsRoot })
  root.provide('mmtDirectory', {
    get: (appId: string) => (installed.includes(appId) ? { appId } : undefined),
  } as never)
  const deps: AdminDeps = {
    ctx: root,
    assetsDir: (appId) => path.join(appsRoot, appId, 'assets'),
    devicePort: () => 0,
    pairingRequired: () => true,
    dshHome: appsRoot,
    version: '0.0.0-test',
    startedAt: Date.now(),
  }
  return { deps, store, appsRoot }
}

/** One captured response. */
interface Answered {
  handled: boolean
  status: number
  json: Record<string, unknown>
}

/**
 * Offer one request to the slice and capture whatever it wrote.
 *
 * A thrown `HttpError` (or a typed runtime error) goes through the SAME
 * `sendThrown` the admin listener wraps `dispatchAdmin` in, so the status and
 * code asserted here are the ones a client would actually see.
 */
async function call(
  deps: AdminDeps,
  method: string,
  route: string,
  body?: unknown,
): Promise<Answered> {
  const url = new URL(route, 'http://127.0.0.1')
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = Readable.from(payload === '' ? [] : [Buffer.from(payload)]) as IncomingMessage
  req.method = method
  req.url = route
  req.headers = {}

  const captured = { status: 0, headersSent: false, chunks: [] as string[] }
  const res = {
    get headersSent(): boolean {
      return captured.headersSent
    },
    writeHead(code: number): unknown {
      captured.status = code
      captured.headersSent = true
      return res
    },
    end(text?: string): unknown {
      if (text !== undefined) captured.chunks.push(text)
      return res
    },
  } as unknown as ServerResponse

  let handled: boolean
  try {
    handled = await maintenanceRoutes(req, res, url, url.pathname.split('/').filter(Boolean), deps)
  } catch (error) {
    sendThrown(res, error)
    handled = true
  }
  const text = captured.chunks.join('')
  return {
    handled,
    status: captured.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  }
}

describe('POST /admin/apps/:id/cache-clear', () => {
  it('empties the app’s assets directory and reports files and bytes', async () => {
    const { deps, appsRoot } = harness()
    const assets = path.join(appsRoot, 'notes', 'assets')
    fs.mkdirSync(assets, { recursive: true })
    fs.writeFileSync(path.join(assets, 'cover.png'), Buffer.alloc(50))
    fs.writeFileSync(path.join(assets, 'icon.svg'), Buffer.alloc(14))

    const answer = await call(deps, 'POST', '/admin/apps/notes/cache-clear')
    expect(answer.handled).toBe(true)
    expect(answer.status).toBe(200)
    expect(answer.json).toEqual({ files: 2, bytes: 64 })
    expect(fs.readdirSync(assets)).toEqual([])
  })

  it('counts without deleting when the body asks for a dry run', async () => {
    const { deps, appsRoot } = harness()
    const assets = path.join(appsRoot, 'notes', 'assets')
    fs.mkdirSync(assets, { recursive: true })
    fs.writeFileSync(path.join(assets, 'cover.png'), Buffer.alloc(50))

    const answer = await call(deps, 'POST', '/admin/apps/notes/cache-clear', { dryRun: true })
    expect(answer.json).toEqual({ files: 1, bytes: 50 })
    expect(fs.readdirSync(assets)).toEqual(['cover.png'])
  })

  it('answers 404 APP_NOT_INSTALLED for an app the directory does not know', async () => {
    const { deps } = harness()
    const answer = await call(deps, 'POST', '/admin/apps/ghost/cache-clear')
    expect(answer.status).toBe(404)
    expect(answer.json).toEqual({
      error: { code: 'APP_NOT_INSTALLED', message: expect.any(String) },
    })
  })
})

describe('POST /admin/db/prune', () => {
  const NOW = Date.now()

  function seed(h: Harness): void {
    h.store.rows.set('old', { createdAt: NOW - 30 * DAY_MS })
    h.store.rows.set('new', { createdAt: NOW })
    const dir = path.join(h.appsRoot, 'notes')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `db.${String(NOW - 30 * DAY_MS)}.bak`), Buffer.alloc(300))
    fs.writeFileSync(path.join(dir, `db.${String(NOW)}.bak`), Buffer.alloc(7))
  }

  it('counts on a dry run and deletes on the real pass, reporting the same numbers', async () => {
    const h = harness()
    seed(h)

    const preview = await call(h.deps, 'POST', '/admin/db/prune', {
      olderThanDays: 7,
      dryRun: true,
    })
    expect(preview.status).toBe(200)
    expect(preview.json).toEqual({ receipts: 1, backups: 1, bytes: 300 })
    expect(h.store.rows.size).toBe(2)

    const real = await call(h.deps, 'POST', '/admin/db/prune', { olderThanDays: 7 })
    expect(real.json).toEqual(preview.json)
    expect([...h.store.rows.keys()]).toEqual(['new'])
    expect(fs.readdirSync(path.join(h.appsRoot, 'notes'))).toEqual([`db.${String(NOW)}.bak`])
  })

  it('requires olderThanDays, and refuses one that is not a positive whole number', async () => {
    const h = harness()

    const missing = await call(h.deps, 'POST', '/admin/db/prune', {})
    expect(missing.status).toBe(400)
    expect(missing.json).toEqual({
      error: { code: 'BAD_REQUEST', message: expect.stringContaining('olderThanDays') },
    })

    for (const value of [0, -1, 1.5]) {
      const bad = await call(h.deps, 'POST', '/admin/db/prune', { olderThanDays: value })
      expect(bad.status).toBe(400)
      expect((bad.json['error'] as { code: string }).code).toBe('INVALID_PRUNE_AGE')
    }
  })
})

describe('the slice’s reach', () => {
  it('leaves every other path and method to the shared table', async () => {
    const { deps } = harness()
    for (const [method, route] of [
      ['GET', '/admin/apps'],
      ['GET', '/admin/db/prune'],
      ['POST', '/admin/apps'],
      ['POST', '/admin/apps/notes/approve'],
      ['POST', '/admin/devices/prune'],
      ['DELETE', '/admin/apps/notes'],
    ] as const) {
      const answer = await call(deps, method, route)
      expect([method, route, answer.handled]).toEqual([method, route, false])
    }
  })
})

// --- the real realm ---------------------------------------------------------

/** Read the rendezvous file the running host published. */
function endpoint(current: TestHost): AdminEndpointFile {
  const file = path.join(current.home, 'moumantai', 'admin.json')
  return JSON.parse(fs.readFileSync(file, 'utf8')) as AdminEndpointFile
}

/** One authenticated admin call over the real loopback socket. */
async function realm(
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

describe('the maintenance routes on the real admin realm', () => {
  it('answers db/prune and cache-clear through the published URL and bearer token', async () => {
    const home = tempHome()
    temps.push(home)
    const dshBin = writeFakeDsh(home)
    host = await bootTestHost({
      home,
      patch: [
        {
          id: 'mmt-installer',
          config: {
            presetRoot: path.join(home, 'moumantai', 'presets'),
            includeRow: 'mmt-apps-include',
            dshBin,
          },
        },
      ],
    })
    const current = host

    // Installed through the admin API itself, so the app the maintenance routes
    // act on is a real directory record and not a fixture of this file's making.
    const installed = await realm(current, 'POST', '/admin/apps', {
      src: fixtureAppDir,
      approve: true,
    })
    expect(installed.status).toBe(200)
    expect((installed.json['app'] as { appId: string }).appId).toBe('test-app')

    // --- POST /admin/db/prune ---------------------------------------------
    // The route reads the control domain; without `mmtControlStore` in the
    // admin row's `inject` this is a 500 rather than a 200.
    const now = Date.now()
    await current.ctx.mmtControlStore.domain
      .table('command_receipts')
      .put('old-request', { createdAt: now - 90 * DAY_MS })
    const appDir = current.ctx.mmtDatabases.appDir('test-app')
    const oldBak = path.join(appDir, `db.${String(now - 90 * DAY_MS)}.bak`)
    fs.writeFileSync(oldBak, Buffer.alloc(256))

    const pruned = await realm(current, 'POST', '/admin/db/prune', {
      olderThanDays: 30,
      dryRun: true,
    })
    expect(pruned.status).toBe(200)
    expect(pruned.json).toEqual({ receipts: 1, backups: 1, bytes: 256 })
    // A dry run over HTTP is still a dry run.
    expect(
      current.ctx.mmtControlStore.domain.table('command_receipts').get('old-request'),
    ).toBeDefined()
    expect(fs.existsSync(oldBak)).toBe(true)

    // --- POST /admin/apps/:id/cache-clear ---------------------------------
    const assets = path.join(appDir, 'assets')
    fs.mkdirSync(assets, { recursive: true })
    fs.writeFileSync(path.join(assets, 'cover.png'), Buffer.alloc(32))

    const cleared = await realm(current, 'POST', '/admin/apps/test-app/cache-clear')
    expect(cleared.status).toBe(200)
    expect(cleared.json).toEqual({ files: 1, bytes: 32 })
    expect(fs.readdirSync(assets)).toEqual([])

    // The 404 path travels the same wire.
    const ghost = await realm(current, 'POST', '/admin/apps/ghost/cache-clear')
    expect(ghost.status).toBe(404)
    expect(ghost.json).toEqual({
      error: { code: 'APP_NOT_INSTALLED', message: expect.any(String) },
    })
  }, 180_000)
})
