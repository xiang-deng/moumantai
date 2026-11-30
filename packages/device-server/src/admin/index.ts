/**
 * `mmt-admin-api` — the control surface, on its own loopback listener.
 *
 * This plugin is mounted inside a `cordis:group` row carrying
 * `isolate: { webServer: true }`, so `ctx.webServer` here resolves to a SECOND
 * `dsh-host-webserver` bound to `127.0.0.1` while the device socket keeps the
 * one on `0.0.0.0` (verified end to end in P13). The isolation is what makes
 * the split structural rather than careful: an admin route physically cannot be
 * registered on the LAN-facing server, because this plugin never holds a
 * reference to it.
 *
 * Everything else it needs — the installer, the directory, the activator, the
 * device store, the device server — is a normal root service, because only
 * `webServer` is isolated.
 *
 * @module @moumantai/device-server/admin
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@moumantai/runtime'
import { sendError, sendThrown } from './http.ts'
import { dispatchAdmin, type AdminDeps } from './routes.ts'
import { assertReadMethod, healthz, isAssetPath, serveAsset } from '../public-routes.ts'
import { mintToken, removeEndpoint, tokenMatches, writeEndpoint } from './endpoint.ts'

export { dispatchAdmin, healthz, serveAsset } from './routes.ts'
export type { AdminDeps, WireDeviceRecord } from './routes.ts'
export {
  endpointPath,
  mintToken,
  moumantaiHome,
  removeEndpoint,
  tokenMatches,
  writeEndpoint,
  type AdminEndpointFile,
} from './endpoint.ts'
export { HttpError, MAX_BODY_BYTES, readJsonBody, sendError, sendJson, sendThrown } from './http.ts'

/** Cordis row name. */
export const name = 'mmt-admin-api'

/**
 * Hard dependencies. Only `webServer` is realm-local; the rest are root
 * services, because `isolate` names one key and nothing else moves.
 */
export const inject = [
  'webServer',
  'settings',
  'credentials',
  'mmtInstaller',
  'mmtRegistry',
  'mmtDirectory',
  'mmtActivator',
  'mmtDatabases',
  'mmtControlStore',
  'mmtDevices',
  'mmtDeviceServer',
]

/** Row config. */
export const Config = z
  .object({
    /**
     * Publish `$DSH_HOME/moumantai/admin.json`. Off only for a test that wants
     * the routes without claiming the shared rendezvous file.
     */
    publishEndpoint: z.boolean().default(true),
  })
  .prefault({})

/** Parsed row config. */
type AdminConfig = z.infer<typeof Config>

/** This package's version, for `GET /admin/config`. */
function hostVersion(): string {
  try {
    const require = createRequire(import.meta.url)
    return (require('../../package.json') as { version?: string }).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * Mount the admin API on this realm's web server.
 *
 * @param ctx - the group child's context; its `webServer` is the loopback one.
 * @param config - row config.
 */
export async function apply(ctx: Context, config: AdminConfig = Config.parse({})): Promise<void> {
  const token = mintToken()
  const deps: AdminDeps = {
    ctx,
    assetsDir: (appId) => path.join(ctx.mmtDatabases.appDir(appId), 'assets'),
    devicePort: () => ctx.mmtDeviceServer.port,
    pairingRequired: () => ctx.mmtDeviceServer.pairingRequired,
    dshHome: resolveDshHome(undefined, process.env),
    version: hostVersion(),
    startedAt: Date.now(),
  }

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(
      req.url ?? '/',
      `http://${ctx.webServer.host}:${String(ctx.webServer.port)}`,
    )
    void (async () => {
      try {
        // Same read-only rule the device listener applies. These two sit
        // ABOVE the bearer check, so without it the admin port answered a
        // `POST /assets/...` with the bytes.
        if (url.pathname === '/healthz' || isAssetPath(url.pathname)) {
          if (!assertReadMethod(req, res)) return
          if (url.pathname === '/healthz') healthz(deps, res)
          else serveAsset(deps, url.pathname, res)
          return
        }
        // Bearer token on everything else. The token is minted per process
        // start and published in `admin.json`, so a client that can read
        // `$DSH_HOME` has it and one that cannot, does not. The comparison is
        // constant-time: `!==` on a secret leaks its prefix length through
        // timing, and this listener is reachable by any local process.
        if (!tokenMatches(req.headers.authorization, token)) {
          sendError(res, 401, 'UNAUTHORIZED', 'admin routes need Authorization: Bearer <token>')
          return
        }
        await dispatchAdmin(deps, req, res, url)
      } catch (error) {
        if (!res.headersSent) sendThrown(res, error)
        else res.destroy()
      }
    })()
  }

  // The realm's own bind, not a literal: the row's `host`/`port` are config, and
  // a hardcoded `127.0.0.1` in the rendezvous file sends the CLI to an address
  // the server may not be on.
  const url = `http://${ctx.webServer.host}:${String(ctx.webServer.port)}`

  ctx.effect(() => {
    const stops = [
      ctx.webServer.register({ kind: 'exact', path: '/healthz', handler: handle }),
      ctx.webServer.register({ kind: 'prefix', path: '/assets', handler: handle }),
      ctx.webServer.register({ kind: 'prefix', path: '/admin', handler: handle }),
    ]
    ctx.logger.info(`admin API on ${url}`)
    return () => {
      for (const stop of stops) stop()
    }
  }, 'mmtAdminApi.routes')

  if (config.publishEndpoint) {
    // Awaited before `apply` resolves, so a caller that has the settled context
    // can read the file — an unawaited write would race every CLI test.
    await writeEndpoint({ url, token, pid: process.pid, startedAt: new Date().toISOString() })
    ctx.effect(
      () => () => {
        // The file names a port that is about to stop answering; leaving it
        // would make the CLI print a confident "the host is running" and then
        // fail.
        removeEndpoint()
      },
      'mmtAdminApi.endpoint',
    )
  }
}
