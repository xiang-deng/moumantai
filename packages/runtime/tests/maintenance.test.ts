/**
 * T7.10 / D6 — `clearAssets` and `prune`, the two operator verbs that delete.
 *
 * The claim worth pinning here is the one `app cache-clear` rests on: the
 * `cacheAsset` facade keeps NO in-memory index of what it cached, so clearing
 * the directory under a warm app makes the next call refetch. That is asserted
 * against the REAL facade (`buildFacades` with a counting `fetch`), not against
 * a re-implementation of it — if anyone ever adds a memory index to
 * `capabilities/asset-cache.ts`, this test fails and the invalidation hook the
 * lane brief asks about becomes necessary.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  bootTestHost,
  fixtureAppDir,
  tempHome,
  writeFakeDsh,
  type TestHost,
} from '@moumantai/test-support'
import { AppDatabases } from '../src/databases/index.ts'
import { buildFacades } from '../src/capabilities/index.ts'
import {
  DAY_MS,
  InvalidPruneAgeError,
  assetsDirOf,
  clearAssets,
  clearAssetsAt,
  prune,
} from '../src/maintenance/index.ts'
import type { AppInstall } from '../src/domains/index.ts'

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

function tempDir(prefix = 'mmt-maint-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** One receipt row, as `command_receipts` stores it. */
interface ReceiptRow {
  createdAt: number
}

/**
 * The control store reduced to the one table `prune` touches, over a plain Map.
 *
 * Registered as a real `Service` on a real root `Context` (the pattern
 * `packages/drafts/tests/promote.test.ts` uses), so the code under test reaches
 * it exactly the way it reaches the live one.
 */
class StubControlStore extends Service {
  readonly rows = new Map<string, ReceiptRow>()
  readonly domain = {
    table: (name: string) => {
      if (name !== 'command_receipts') throw new Error(`unexpected table ${name}`)
      return {
        entries: () => this.rows.entries(),
        delete: async (key: string) => this.rows.delete(key),
      }
    },
  } as never
  constructor(context: Context) {
    super(context, 'mmtControlStore')
  }
}

/** A root context carrying the three services the maintenance verbs read. */
function mount(appsRoot: string, installed: string[]): { root: Context; store: StubControlStore } {
  const root = new Context()
  ctx = root
  const store = new StubControlStore(root)
  new AppDatabases(root, { appsRoot })
  root.provide('mmtDirectory', {
    get: (appId: string) =>
      installed.includes(appId) ? ({ appId } as unknown as AppInstall) : undefined,
  } as never)
  return { root, store }
}

describe('clearAssetsAt', () => {
  it('removes every cached file, keeps the directory, and reports files and bytes', async () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'a.png'), Buffer.alloc(100))
    fs.writeFileSync(path.join(dir, 'b.jpg'), Buffer.alloc(28))

    expect(await clearAssetsAt(dir)).toEqual({ files: 2, bytes: 128 })
    expect(fs.existsSync(dir)).toBe(true)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('counts without deleting on a dry run, and reports the same number the real pass does', async () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'a.png'), Buffer.alloc(100))

    const preview = await clearAssetsAt(dir, { dryRun: true })
    expect(preview).toEqual({ files: 1, bytes: 100 })
    expect(fs.readdirSync(dir)).toEqual(['a.png'])
    expect(await clearAssetsAt(dir)).toEqual(preview)
  })

  it('is a no-op for an app that never cached anything (no directory)', async () => {
    expect(await clearAssetsAt(path.join(tempDir(), 'never-written'))).toEqual({
      files: 0,
      bytes: 0,
    })
  })
})

describe('clearAssets', () => {
  it('refuses an app that is not installed, with the code the admin API answers 404 for', async () => {
    const { root } = mount(tempDir(), ['notes'])
    await expect(clearAssets(root, 'ghost')).rejects.toBeInstanceOf(Error)
    await expect(clearAssets(root, 'ghost')).rejects.toMatchObject({
      code: 'APP_NOT_INSTALLED',
    })
  })

  it('clears the assets directory `data-plane` hands the facades', async () => {
    const appsRoot = tempDir()
    const { root } = mount(appsRoot, ['notes'])
    const dir = assetsDirOf(root, 'notes')
    expect(dir).toBe(path.join(appsRoot, 'notes', 'assets'))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'cover.png'), Buffer.alloc(10))

    expect(await clearAssets(root, 'notes')).toEqual({ files: 1, bytes: 10 })
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('makes a WARM app refetch: the cacheAsset facade holds no in-memory index', async () => {
    const appsRoot = tempDir()
    const { root } = mount(appsRoot, ['notes'])
    const assetsRoot = assetsDirOf(root, 'notes')

    let fetches = 0
    const fetchImpl = (async () => {
      fetches += 1
      return new Response(Buffer.alloc(64), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    }) as unknown as typeof fetch

    // The REAL facade an activated app holds, built the way `data-plane.ts`
    // builds it — this is the object that would carry a memory index.
    const caps = buildFacades({
      appId: 'notes',
      grants: ['http', 'assets'],
      kvDomain: undefined,
      kvSchema: undefined,
      assetsRoot,
      fetchImpl,
    })
    try {
      const url = 'https://example.invalid/cover.png'
      const first = await caps.cacheAsset(url)
      expect(fetches).toBe(1)
      // Second call is a cache hit: no second fetch.
      expect(await caps.cacheAsset(url)).toBe(first)
      expect(fetches).toBe(1)

      // Clear WITHOUT disposing the facade — the app stays warm.
      expect(await clearAssets(root, 'notes')).toEqual({ files: 1, bytes: 64 })
      expect(fs.readdirSync(assetsRoot)).toEqual([])

      expect(await caps.cacheAsset(url)).toBe(first)
      expect(fetches).toBe(2)
      expect(fs.readdirSync(assetsRoot)).toHaveLength(1)
    } finally {
      caps.dispose()
    }
  })
})

describe('prune', () => {
  const NOW = 1_800_000_000_000

  /** Two receipts and two `.bak` files: one of each old, one of each fresh. */
  function seed(): { root: Context; store: StubControlStore; appsRoot: string } {
    const appsRoot = tempDir()
    const { root, store } = mount(appsRoot, ['notes'])
    store.rows.set('old-request', { createdAt: NOW - 10 * DAY_MS })
    store.rows.set('fresh-request', { createdAt: NOW - 1 * DAY_MS })
    const dir = path.join(appsRoot, 'notes')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `db.${String(NOW - 10 * DAY_MS)}.bak`), Buffer.alloc(200))
    fs.writeFileSync(path.join(dir, `db.${String(NOW - 1 * DAY_MS)}.bak`), Buffer.alloc(9))
    fs.writeFileSync(path.join(dir, 'db.sqlite'), 'live')
    return { root, store, appsRoot }
  }

  it('counts the stale receipts and backups without deleting on a dry run', async () => {
    const { root, store, appsRoot } = seed()

    expect(await prune(root, { olderThanDays: 7, dryRun: true }, NOW)).toEqual({
      receipts: 1,
      backups: 1,
      bytes: 200,
    })
    expect(store.rows.size).toBe(2)
    expect(fs.readdirSync(path.join(appsRoot, 'notes'))).toHaveLength(3)
  })

  it('removes exactly the stale rows and files, and leaves the fresh ones and the live db', async () => {
    const { root, store, appsRoot } = seed()

    expect(await prune(root, { olderThanDays: 7 }, NOW)).toEqual({
      receipts: 1,
      backups: 1,
      bytes: 200,
    })
    expect([...store.rows.keys()]).toEqual(['fresh-request'])
    expect(fs.readdirSync(path.join(appsRoot, 'notes')).sort()).toEqual([
      `db.${String(NOW - 1 * DAY_MS)}.bak`,
      'db.sqlite',
    ])
  })

  it('takes an age the operator names, not the row’s seven-day retention', async () => {
    const { root, store } = seed()

    // Both are younger than the 7-day `bakRetentionMs` default; `--older-than-days 1`
    // still has to see them, or the CLI verb could never prune anything early.
    const result = await prune(root, { olderThanDays: 1 }, NOW)
    expect(result).toEqual({ receipts: 2, backups: 2, bytes: 209 })
    expect(store.rows.size).toBe(0)
  })

  it('refuses an age that is not a positive whole number of days', async () => {
    const { root } = seed()
    for (const value of [0, -1, 1.5, Number.NaN]) {
      await expect(prune(root, { olderThanDays: value }, NOW)).rejects.toBeInstanceOf(
        InvalidPruneAgeError,
      )
    }
    await expect(prune(root, { olderThanDays: 0 }, NOW)).rejects.toMatchObject({
      code: 'INVALID_PRUNE_AGE',
    })
  })
})

/**
 * The fixture package with `http` + `assets` in its manifest.
 *
 * The shipped fixture asks for no capabilities on purpose (most framework tests
 * mount it and none of them should get a network facade for free), so the copy
 * is what an app that DOES cache assets looks like to the installer.
 */
function fixtureWithAssets(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-maint-fixture-'))
  temps.push(dir)
  fs.cpSync(fixtureAppDir, dir, { recursive: true })
  const manifestPath = path.join(dir, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    moumantai: { capabilities: string[] }
  }
  manifest.moumantai.capabilities = ['http', 'assets']
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  return dir
}

/** A loopback origin serving one PNG, counting how often it is asked for it. */
async function pngServer(): Promise<{
  url: string
  hits: () => number
  close: () => Promise<void>
}> {
  let hits = 0
  const body = Buffer.alloc(64, 7)
  const server = http.createServer((_req, res) => {
    hits += 1
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(body.length) })
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('png server did not bind')
  return {
    url: `http://127.0.0.1:${String(address.port)}/cover.png`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('maintenance on the composed profile', () => {
  it('installs the fixture, prunes the real control domain and app dirs, and clears a warm cache', async () => {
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
    const hostCtx = host.ctx

    const record = await hostCtx.mmtInstaller.install(fixtureWithAssets(), { approve: true })
    expect(record.appId).toBe('test-app')
    expect(record.grantedCapabilities.sort()).toEqual(['assets', 'http'])

    // --- plant two receipts and two backups, one old and one fresh of each ---
    const now = Date.now()
    const receipts = hostCtx.mmtControlStore.domain.table('command_receipts')
    await receipts.put('old-request', { createdAt: now - 30 * DAY_MS })
    await receipts.put('fresh-request', { createdAt: now - 1 * DAY_MS })

    const appDir = hostCtx.mmtDatabases.appDir('test-app')
    const oldBak = path.join(appDir, `db.${String(now - 30 * DAY_MS)}.bak`)
    const freshBak = path.join(appDir, `db.${String(now - 1 * DAY_MS)}.bak`)
    fs.writeFileSync(oldBak, Buffer.alloc(128))
    fs.writeFileSync(freshBak, Buffer.alloc(8))

    // --- dry run counts 1 + 1 and changes nothing --------------------------
    expect(await prune(hostCtx, { olderThanDays: 7, dryRun: true }, now)).toEqual({
      receipts: 1,
      backups: 1,
      bytes: 128,
    })
    expect(receipts.get('old-request')).toBeDefined()
    expect(fs.existsSync(oldBak)).toBe(true)

    // --- the real pass removes exactly those ------------------------------
    expect(await prune(hostCtx, { olderThanDays: 7 }, now)).toEqual({
      receipts: 1,
      backups: 1,
      bytes: 128,
    })
    expect(receipts.get('old-request')).toBeUndefined()
    expect(receipts.get('fresh-request')).toBeDefined()
    expect(fs.existsSync(oldBak)).toBe(false)
    expect(fs.existsSync(freshBak)).toBe(true)
    // The live database is untouched: a prune is not a wipe.
    expect(fs.existsSync(hostCtx.mmtDatabases.dbPath('test-app'))).toBe(true)

    // --- cache-clear on the WARM app --------------------------------------
    const upstream = await pngServer()
    const lease = await hostCtx.mmtActivator.lease('test-app', 'view')
    try {
      const web = await lease.app.capabilities.cacheAsset(upstream.url)
      expect(upstream.hits()).toBe(1)
      const assets = assetsDirOf(hostCtx, 'test-app')
      expect(fs.readdirSync(assets)).toHaveLength(1)

      expect(await clearAssets(hostCtx, 'test-app')).toEqual({ files: 1, bytes: 64 })
      expect(fs.existsSync(assets)).toBe(true)
      expect(fs.readdirSync(assets)).toEqual([])

      // Still warm, and the facade was never told: the next call refetches.
      expect(await lease.app.capabilities.cacheAsset(upstream.url)).toBe(web)
      expect(upstream.hits()).toBe(2)
    } finally {
      lease.release()
      await upstream.close()
    }
  }, 180_000)
})
