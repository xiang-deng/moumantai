/**
 * The two routes that must answer on **every** listener: `/healthz` and
 * `/assets/:appId/:file`.
 *
 * They live here, once, because both listeners need them for different reasons
 * and a second implementation would drift. `/assets` is the load-bearing one:
 * the asset cache hands a face a server-relative `/assets/<appId>/<file>`
 * (`runtime/src/capabilities/asset-cache.ts`), and every client resolves that
 * against the origin its WebSocket is pointed at — the DEVICE port. Registering
 * it only on the isolated loopback admin realm would make every cached image a
 * broken one on every device.
 *
 * Serving bytes off disk from a path a remote client names is the one place in
 * the shell where a traversal bug is fatal, so the checks are belt and braces
 * and in this order:
 *
 *  1. **Shape** — exactly three segments, `appId` matching `[a-z0-9._-]+` and
 *     not `.`/`..`, `file` matching `[A-Za-z0-9._-]+`. A segment is decoded
 *     first, so `..%2F` and `..%5C` are rejected by the same rule that rejects
 *     a literal `..` rather than by a second spelling-specific one.
 *  2. **Confinement** — `realpath` of the resolved file must live under
 *     `realpath` of that app's assets directory. This is what a shape check
 *     alone cannot give: a name that passes (1) can still be a SYMLINK planted
 *     inside the assets directory pointing at `~/.ssh/id_rsa`.
 *  3. **Kind** — `lstat` (not `stat`) must report a regular file, so the
 *     symlink is refused rather than followed.
 *
 * A shape failure is a 400 (the client asked something malformed); a miss is a
 * 404 (the name is well-formed and there is nothing behind it). Telling those
 * apart is what makes the traversal tests meaningful instead of "everything is
 * 404 anyway".
 *
 * @module @moumantai/device-server/public-routes
 */
import { createReadStream, lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, sendJson, sendThrown } from './admin/http.ts'

/** MIME types the asset cache can hand back, by extension. */
const ASSET_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bin': 'application/octet-stream',
}

/** Wire app ids are `kebab-case`; the directory allows `.` and `_` too. */
const APP_ID = /^[a-z0-9._-]+$/

/** Content-addressed asset names: `<sha256-prefix>.<ext>`. */
const ASSET_NAME = /^[A-Za-z0-9._-]+$/

/** What the two public routes need from the host. */
export interface PublicDeps {
  /** `<$DSH_HOME>/moumantai/apps/<appId>/assets` for one app. */
  assetsDir(appId: string): string
  /** The device socket's listening port, for `/healthz`. */
  devicePort(): number
  /** Process start, for `uptimeMs`. */
  startedAt: number
}

/**
 * `GET /healthz` — open, and the one route a supervisor may poll.
 *
 * Unauthenticated on purpose: it says only that a Moumantai host is alive on
 * this port, which is already implied by the port answering at all.
 *
 * @param deps - the host handles.
 * @param res - the response.
 */
export function healthz(deps: PublicDeps, res: ServerResponse): void {
  sendJson(res, 200, {
    ok: true,
    pid: process.pid,
    uptimeMs: Date.now() - deps.startedAt,
    devicePort: deps.devicePort(),
  })
}

/**
 * Split `/assets/<appId>/<file>` into its two names, rejecting anything that is
 * not exactly that.
 *
 * @param pathname - the request pathname, still percent-encoded.
 * @returns the app id and the file name.
 * @throws {HttpError} 400 when the shape is wrong or a segment decodes to a
 *   path separator, `.` or `..`.
 */
export function parseAssetPath(pathname: string): { appId: string; file: string } {
  const raw = pathname.split('/')
  // ['', 'assets', appId, file] — a trailing slash or an extra segment is not
  // this route.
  if (raw.length !== 4 || raw[0] !== '' || raw[1] !== 'assets') {
    throw new HttpError(400, 'BAD_REQUEST', 'expected /assets/<appId>/<file>')
  }
  const [appId, file] = [decodeSegment(raw[2]!), decodeSegment(raw[3]!)]
  if (!APP_ID.test(appId) || appId === '.' || appId === '..') {
    throw new HttpError(400, 'BAD_REQUEST', 'not an app id')
  }
  if (!ASSET_NAME.test(file) || file === '.' || file === '..') {
    throw new HttpError(400, 'BAD_REQUEST', 'not an asset name')
  }
  return { appId, file }
}

/**
 * Decode one path segment and refuse anything that could re-introduce a
 * separator or a parent reference.
 *
 * `new URL()` does not decode `%2F`, so `..%2Fetc` arrives here as a single
 * segment; decoding it before the pattern check is what makes ONE rule cover
 * `..`, `..%2F` and `..%5C`.
 */
function decodeSegment(segment: string): string {
  let decoded: string
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'malformed percent-encoding')
  }
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
    throw new HttpError(400, 'BAD_REQUEST', 'path separator in a path segment')
  }
  return decoded
}

/**
 * `GET /assets/:appId/:file` — open, and served straight off the per-app asset
 * cache.
 *
 * Unauthenticated because these bytes are already on every device's screen: a
 * face's image URL has to be fetchable by a renderer that holds no admin token.
 * The path is content-addressed (`<sha256-prefix>.<ext>`), so a name has to be
 * known to be requested.
 *
 * @param deps - the host handles.
 * @param pathname - the request pathname.
 * @param res - the response.
 * @throws {HttpError} 400 on a malformed path, 404 when there is no such asset.
 */
export function serveAsset(deps: PublicDeps, pathname: string, res: ServerResponse): void {
  const { appId, file } = parseAssetPath(pathname)
  const root = deps.assetsDir(appId)
  const disk = path.join(root, file)

  let real: string
  let rootReal: string
  try {
    rootReal = realpathSync(root)
    real = realpathSync(disk)
  } catch {
    throw new HttpError(404, 'NOT_FOUND', `no asset ${appId}/${file}`)
  }
  // Confinement, after every symlink on either path has been resolved.
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    throw new HttpError(404, 'NOT_FOUND', `no asset ${appId}/${file}`)
  }
  // `lstat`, not `stat`: a symlink planted inside the assets directory is
  // refused rather than followed, even when its target is confined.
  let size: number
  try {
    const stats = lstatSync(disk)
    if (!stats.isFile()) throw new HttpError(404, 'NOT_FOUND', `no asset ${appId}/${file}`)
    size = stats.size
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw new HttpError(404, 'NOT_FOUND', `no asset ${appId}/${file}`)
  }

  res.writeHead(200, {
    'content-type': ASSET_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': String(size),
    // Content-addressed: the bytes behind a name never change.
    'cache-control': 'public, max-age=31536000, immutable',
    // These bytes are attacker-influenced (an app cached them from upstream);
    // never let a browser guess a type for them.
    'x-content-type-options': 'nosniff',
  })
  createReadStream(disk).pipe(res)
}

/** Whether a pathname belongs to the asset route. */
export function isAssetPath(pathname: string): boolean {
  return pathname === '/assets' || pathname.startsWith('/assets/')
}

/**
 * The only methods either public route answers.
 *
 * `HEAD` is in because Node suppresses the body for a HEAD request on its own,
 * so the same handler serves it correctly; everything else is a 405. Nothing
 * behind these paths mutates, so this is not a vulnerability fix — it is the
 * route saying what it is. A `POST /assets/<app>/<file>` that returns the
 * bytes teaches a client the wrong shape, and a route that answers a method it
 * has no semantics for is the thing that later grows one by accident.
 */
const PUBLIC_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD'])

/**
 * Refuse a non-read method on a read-only route, and say so.
 *
 * Exported because BOTH listeners serve these paths: the device server through
 * {@link publicHandler}, and the admin realm by calling {@link healthz} and
 * {@link serveAsset} directly, above its bearer check. A guard that lived in
 * only one of them would be a rule the other quietly did not follow.
 *
 * @returns `true` when the request may proceed; `false` once a 405 has been sent.
 */
export function assertReadMethod(req: IncomingMessage, res: ServerResponse): boolean {
  if (PUBLIC_METHODS.has(req.method ?? '')) return true
  res.setHeader('allow', 'GET, HEAD')
  sendThrown(
    res,
    new HttpError(405, 'METHOD_NOT_ALLOWED', `${req.method ?? '?'} is not allowed here`),
  )
  return false
}

/**
 * The `/healthz` + `/assets` handler, shared by both listeners.
 *
 * Method first, path second: both routes are reads, so anything outside
 * {@link PUBLIC_METHODS} is a 405 with `Allow` before the pathname is even
 * looked at.
 *
 * @param deps - the host handles.
 * @returns a node `http` handler; it answers only those two paths, and only
 *   `GET`/`HEAD`.
 */
export function publicHandler(
  deps: PublicDeps,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    // `req.url` is a request target, not a URL; parsing it against a fixed base
    // is what strips the query string without decoding the path.
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://device.invalid').pathname
    } catch {
      sendThrown(res, new HttpError(400, 'BAD_REQUEST', 'malformed request target'))
      return
    }
    if (!assertReadMethod(req, res)) return
    try {
      if (pathname === '/healthz') healthz(deps, res)
      else serveAsset(deps, pathname, res)
    } catch (error) {
      if (!res.headersSent) sendThrown(res, error)
      else res.destroy()
    }
  }
}
