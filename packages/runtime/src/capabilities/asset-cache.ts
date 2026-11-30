/**
 * `ctx.cacheAsset` — URL-keyed per-app asset cache.
 *
 * Given an upstream URL, fetch once and store at
 * `$DSH_HOME/moumantai/apps/<appId>/assets/<sha256-prefix>.<ext>`. Subsequent
 * calls for the same URL return the local web path without refetching. The
 * admin/asset realm (Stage 5) serves `/assets/<appId>/<file>` from that dir.
 *
 * Ported from v1 `server/src/server/framework/asset-cache.ts`. URL-keyed, not
 * content-keyed: the same image at two URLs is cached twice, and a changed
 * image at the same URL serves stale until the assets dir is cleared. There is
 * no automatic eviction.
 */
import { createHash } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import type { HttpClient } from '@moumantai/app'

const HASH_LEN = 16

interface AssetLocation {
  diskPath: string
  webPath: string
  hash: string
  ext: string
}

/** Resolve the on-disk + web path for an asset URL. Does not fetch. */
export function assetLocation(assetsRoot: string, appId: string, url: string): AssetLocation {
  const hash = createHash('sha256').update(url).digest('hex').slice(0, HASH_LEN)
  const ext = extFromUrl(url)
  const filename = `${hash}${ext}`
  return {
    diskPath: path.join(assetsRoot, filename),
    webPath: `/assets/${appId}/${filename}`,
    hash,
    ext,
  }
}

interface CreateAssetCacheOptions {
  appId: string
  /** `$DSH_HOME/moumantai/apps/<appId>/assets`. */
  assetsRoot: string
  /** Fetches count against the app's HTTP budget and breaker. */
  http: HttpClient
}

/**
 * Every cached file for one URL hash, ignoring in-flight temp siblings.
 *
 * The hit probe cannot just test the URL-derived filename: when the upstream
 * `Content-Type` disagrees with the URL's extension the file was STORED under
 * the corrected name, so `<hash>.jpg?` missed a `<hash>.png` that was right
 * there and every call re-fetched and re-wrote it — a cache that never hit, for
 * exactly the assets whose URL lies about its type (a CDN path with no
 * extension, `.php`, a query-string image). The hash is URL-derived and stable,
 * so the hash IS the key and the extension is presentation.
 *
 * @param assetsRoot - the app's assets directory.
 * @param hash - the URL hash prefix.
 * @returns the cached filename, or `undefined`.
 */
async function findCached(assetsRoot: string, hash: string): Promise<string | undefined> {
  let entries: string[]
  try {
    entries = await fs.readdir(assetsRoot)
  } catch {
    return undefined
  }
  return entries.find(
    (name) => (name === hash || name.startsWith(`${hash}.`)) && !name.includes('.tmp.'),
  )
}

/** Build the `cacheAsset(url)` function bound to one app's assets dir. */
export function createAssetCache(opts: CreateAssetCacheOptions): (url: string) => Promise<string> {
  return async function cacheAsset(url: string): Promise<string> {
    const { diskPath, webPath, hash, ext } = assetLocation(opts.assetsRoot, opts.appId, url)
    if (existsSync(diskPath)) return webPath
    // Slow path: the file may be stored under a Content-Type-corrected
    // extension. One directory read, and only on a miss — which is followed by
    // a network fetch anyway.
    const stored = await findCached(opts.assetsRoot, hash)
    if (stored !== undefined) return `/assets/${opts.appId}/${stored}`

    await fs.mkdir(opts.assetsRoot, { recursive: true })
    const res = await opts.http.fetch(url)
    if (!res.ok) throw new Error(`cacheAsset: upstream returned ${res.status} for ${url}`)
    const body = Buffer.from(await res.arrayBuffer())

    // Prefer the Content-Type extension when the URL carried the wrong one.
    const ctExt = extFromContentType(res.headers.get('content-type'))
    const finalDisk =
      ctExt && ctExt !== ext
        ? path.join(opts.assetsRoot, path.basename(diskPath, ext) + ctExt)
        : diskPath
    const finalWeb =
      ctExt && ctExt !== ext ? webPath.slice(0, webPath.length - ext.length) + ctExt : webPath

    // Write .tmp then rename so a mid-write crash never leaves a torn file.
    const tmp = `${finalDisk}.tmp.${process.pid}.${Date.now()}`
    await fs.writeFile(tmp, body)
    await fs.rename(tmp, finalDisk)
    return finalWeb
  }
}

function extFromUrl(url: string): string {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase()
    return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : ''
  } catch {
    return ''
  }
}

function extFromContentType(contentType: string | null): string {
  const base = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  switch (base) {
    case 'image/png':
      return '.png'
    case 'image/jpeg':
      return '.jpg'
    case 'image/gif':
      return '.gif'
    case 'image/webp':
      return '.webp'
    case 'image/svg+xml':
      return '.svg'
    case 'application/json':
      return '.json'
    case 'audio/mpeg':
      return '.mp3'
    case 'audio/ogg':
      return '.ogg'
    case 'audio/wav':
      return '.wav'
    case 'video/mp4':
      return '.mp4'
    default:
      return ''
  }
}
