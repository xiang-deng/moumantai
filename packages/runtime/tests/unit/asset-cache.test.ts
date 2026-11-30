/**
 * `ctx.cacheAsset` — fetch once, serve locally forever.
 *
 * The whole point is the second call: an app that resolves a face 60 times a
 * minute must not re-fetch the same logo 60 times. The cache is URL-keyed and
 * has no eviction, so "does a hit avoid the fetch" is the contract, and the
 * existsSync short-circuit is the only thing enforcing it.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { HttpClient } from '@moumantai/app'
import { assetLocation, createAssetCache } from '../../src/capabilities/asset-cache.ts'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A temp dir; `nest` appends an uncreated subdir so mkdir recursion is exercised. */
function tempRoot(nest = false): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-assets-'))
  temps.push(dir)
  return nest ? path.join(dir, 'apps', 'notes', 'assets') : dir
}

interface FakeHttp {
  client: HttpClient
  urls: string[]
}

/**
 * An `HttpClient` stub. `respond` maps a URL to the response for it; anything
 * unmapped answers 200 with the URL as its body.
 */
function fakeHttp(respond: (url: string) => Response = (url) => new Response(url)): FakeHttp {
  const urls: string[] = []
  return {
    urls,
    client: {
      fetch: async (url: string) => {
        urls.push(url)
        return respond(url)
      },
    },
  }
}

const LOGO = 'https://cdn.example.test/img/logo.png'

// ---------------------------------------------------------------------------
// assetLocation (pure)
// ---------------------------------------------------------------------------

describe('assetLocation', () => {
  it('names the file after a 16-hex prefix of the URL sha256, keeping the extension', () => {
    const loc = assetLocation('/srv/assets', 'notes', LOGO)
    const expected = createHash('sha256').update(LOGO).digest('hex').slice(0, 16)
    expect(loc.hash).toBe(expected)
    expect(loc.hash).toMatch(/^[0-9a-f]{16}$/)
    expect(loc.ext).toBe('.png')
    expect(path.basename(loc.diskPath)).toBe(`${expected}.png`)
    expect(loc.webPath).toBe(`/assets/notes/${expected}.png`)
  })

  it('keys on the URL, not the content — two URLs never collide', () => {
    const a = assetLocation('/srv', 'notes', 'https://x.test/a.png')
    const b = assetLocation('/srv', 'notes', 'https://x.test/b.png')
    expect(a.hash).not.toBe(b.hash)
  })

  it('is stable for the same URL', () => {
    expect(assetLocation('/srv', 'notes', LOGO)).toEqual(assetLocation('/srv', 'notes', LOGO))
  })

  it('scopes the web path under the app id', () => {
    expect(assetLocation('/srv', 'spend-tracker', LOGO).webPath).toMatch(
      /^\/assets\/spend-tracker\//,
    )
  })

  it.each([
    ['lowercases the extension', 'https://x.test/a.PNG', '.png'],
    ['ignores a query string', 'https://x.test/a.jpg?v=2', '.jpg'],
    ['drops an implausibly long extension', 'https://x.test/a.verylongext', ''],
    ['has no extension to take', 'https://x.test/a', ''],
    ['has a trailing slash', 'https://x.test/dir/', ''],
    ['is not a URL at all', 'not-a-url', ''],
  ])('%s', (_label, url, ext) => {
    expect(assetLocation('/srv', 'notes', url).ext).toBe(ext)
  })
})

// ---------------------------------------------------------------------------
// createAssetCache
// ---------------------------------------------------------------------------

describe('cacheAsset — miss', () => {
  it('fetches, writes the bytes, and returns the local web path', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp(
      () => new Response('PNGBYTES', { headers: { 'content-type': 'image/png' } }),
    )
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    const webPath = await cacheAsset(LOGO)

    const loc = assetLocation(assetsRoot, 'notes', LOGO)
    expect(http.urls).toEqual([LOGO])
    expect(webPath).toBe(loc.webPath)
    expect(existsSync(loc.diskPath)).toBe(true)
    expect(readFileSync(loc.diskPath, 'utf8')).toBe('PNGBYTES')
  })

  it('creates the assets dir when it does not exist yet', async () => {
    const assetsRoot = tempRoot(true)
    expect(existsSync(assetsRoot)).toBe(false)
    const http = fakeHttp()
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    await cacheAsset(LOGO)
    expect(existsSync(assetsRoot)).toBe(true)
  })

  it('leaves no .tmp file behind — the write is rename-committed', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp()
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    await cacheAsset(LOGO)
    const files = readdirSync(assetsRoot)
    expect(files).toHaveLength(1)
    expect(files[0]).not.toContain('.tmp')
  })
})

describe('cacheAsset — hit', () => {
  it('does not fetch again for the same URL', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp(
      () => new Response('PNGBYTES', { headers: { 'content-type': 'image/png' } }),
    )
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    const first = await cacheAsset(LOGO)
    const second = await cacheAsset(LOGO)

    expect(second).toBe(first)
    expect(http.urls).toEqual([LOGO])
  })

  it('stays at one fetch across many calls', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp()
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    const results = new Set<string>()
    for (let i = 0; i < 10; i++) results.add(await cacheAsset(LOGO))

    expect(http.urls).toHaveLength(1)
    expect(results.size).toBe(1)
    expect(readdirSync(assetsRoot)).toHaveLength(1)
  })

  it('still fetches a different URL — the cache is URL-keyed', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp()
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    const a = await cacheAsset('https://x.test/a.png')
    const b = await cacheAsset('https://x.test/b.png')

    expect(http.urls).toEqual(['https://x.test/a.png', 'https://x.test/b.png'])
    expect(a).not.toBe(b)
    expect(readdirSync(assetsRoot)).toHaveLength(2)
  })

  it('serves a hit even when the http client would now fail', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp()
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })
    const webPath = await cacheAsset(LOGO)

    const dead = createAssetCache({
      appId: 'notes',
      assetsRoot,
      http: {
        fetch: async () => {
          throw new Error('upstream is down')
        },
      },
    })
    await expect(dead(LOGO)).resolves.toBe(webPath)
  })
})

describe('cacheAsset — content type', () => {
  it('corrects an extension the URL got wrong', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp(
      () => new Response('PNGBYTES', { headers: { 'content-type': 'image/png' } }),
    )
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    const webPath = await cacheAsset('https://x.test/logo.txt')

    expect(webPath.endsWith('.png')).toBe(true)
    expect(readdirSync(assetsRoot)[0]!.endsWith('.png')).toBe(true)
  })

  it('supplies an extension when the URL had none', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp(
      () => new Response('{}', { headers: { 'content-type': 'application/json; charset=utf-8' } }),
    )
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    const webPath = await cacheAsset('https://x.test/feed')
    expect(webPath.endsWith('.json')).toBe(true)
  })

  it('keeps the URL extension when the header agrees', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp(
      () => new Response('PNGBYTES', { headers: { 'content-type': 'image/png' } }),
    )
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    expect(await cacheAsset(LOGO)).toBe(assetLocation(assetsRoot, 'notes', LOGO).webPath)
  })

  it('keeps the URL extension when the header is an unmapped type', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp(
      () => new Response('x', { headers: { 'content-type': 'application/octet-stream' } }),
    )
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    expect(await cacheAsset(LOGO)).toBe(assetLocation(assetsRoot, 'notes', LOGO).webPath)
  })

  it('caches the corrected name, so the second call is still a hit', async () => {
    const assetsRoot = tempRoot()
    const http = fakeHttp(
      () => new Response('PNGBYTES', { headers: { 'content-type': 'image/png' } }),
    )
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    const first = await cacheAsset('https://x.test/logo.txt')
    const second = await cacheAsset('https://x.test/logo.txt')

    // The hit probe keys on the URL HASH, not on the URL's extension, so the
    // Content-Type correction does not defeat it. Before that, an asset whose
    // URL lies about its type (`.txt` serving a PNG, a CDN path with no
    // extension) re-fetched and re-wrote on every single call — a cache that
    // never hit, for exactly the URLs that most need one.
    expect(second).toBe(first)
    expect(second.endsWith('.png')).toBe(true)
    expect(http.urls).toHaveLength(1)
    expect(readdirSync(assetsRoot)).toHaveLength(1)
  })
})

describe('cacheAsset — upstream failure', () => {
  it.each([404, 403, 500])('rejects on a %d, naming the status and the URL', async (status) => {
    const assetsRoot = tempRoot()
    const http = fakeHttp(() => new Response('nope', { status }))
    const cacheAsset = createAssetCache({ appId: 'notes', assetsRoot, http: http.client })

    await expect(cacheAsset(LOGO)).rejects.toThrowError(
      `cacheAsset: upstream returned ${status} for ${LOGO}`,
    )
    // Nothing half-written.
    expect(readdirSync(assetsRoot)).toEqual([])
  })

  it('propagates a transport error from the http client', async () => {
    const assetsRoot = tempRoot()
    const cacheAsset = createAssetCache({
      appId: 'notes',
      assetsRoot,
      http: {
        fetch: async () => {
          throw new Error('HTTP_BREAKER_OPEN')
        },
      },
    })
    await expect(cacheAsset(LOGO)).rejects.toThrowError('HTTP_BREAKER_OPEN')
  })

  it('retries the fetch on the next call after a failure', async () => {
    const assetsRoot = tempRoot()
    let attempt = 0
    const cacheAsset = createAssetCache({
      appId: 'notes',
      assetsRoot,
      http: {
        fetch: async () => {
          attempt += 1
          return attempt === 1 ? new Response('nope', { status: 502 }) : new Response('bytes')
        },
      },
    })

    await expect(cacheAsset(LOGO)).rejects.toThrowError('502')
    await expect(cacheAsset(LOGO)).resolves.toBe(assetLocation(assetsRoot, 'notes', LOGO).webPath)
    expect(attempt).toBe(2)
  })
})
