/**
 * The admin API's route table (stage-5 contract §3).
 *
 * Every one of these does something only the RUNNING host can do: installing an
 * app writes a loader row and an agent preset into the live process, approving a
 * device changes an allowlist the connection gate reads on the next handshake.
 * A second process cannot do either behind the host's back, which is why the CLI
 * is a client of this table and not a second writer of the same files.
 *
 * The dispatcher is a hand-rolled segment match rather than a router
 * dependency: there are fifteen routes with one path shape, and the whole table
 * fits on a screen.
 *
 * @module @moumantai/device-server/admin/routes
 */
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { AppInstall, DeviceRow, PruneSelector } from '@moumantai/runtime'
import { deviceCode, profileName, MAX_WINDOW_MINUTES } from '@moumantai/runtime'
import {
  HttpError,
  optionalBoolean,
  optionalNumber,
  optionalString,
  readJsonBody,
  requireString,
  sendJson,
} from './http.ts'
import type { PublicDeps } from '../public-routes.ts'
import { FEATURE_ROUTES } from './routes/index.ts'

export { healthz, serveAsset, parseAssetPath, isAssetPath } from '../public-routes.ts'
export type { PublicDeps } from '../public-routes.ts'

/** One device as the admin API spells it. */
export interface WireDeviceRecord extends DeviceRow {
  /**
   * `state === 'approved'`, projected for the CLI, which prints PAIRED /
   * PENDING. Derived on the way out — the store has one truth (`state`).
   */
  paired: boolean
  /** The four-character code the device shows on its own screen. */
  code: string
}

/**
 * What the admin routes need from the host. It extends {@link PublicDeps}
 * because the admin realm serves `/healthz` and `/assets` too — the same
 * implementation, on its own listener.
 */
export interface AdminDeps extends PublicDeps {
  ctx: Context
  /** Whether the device socket gates on the allowlist. */
  pairingRequired(): boolean
  /** `$DSH_HOME`. */
  dshHome: string
  /** The Moumantai host version. */
  version: string
}

function toWireDevice(row: DeviceRow): WireDeviceRecord {
  return { ...row, paired: row.state === 'approved', code: deviceCode(row.deviceId) }
}

function requireApp(ctx: Context, appId: string): AppInstall {
  const app = ctx.mmtDirectory.get(appId)
  if (app === undefined) throw new HttpError(404, 'APP_NOT_INSTALLED', `no app "${appId}"`)
  return app
}

/**
 * The body of an install or update: the record, and what the build wanted to
 * tell the author.
 *
 * `warnings` is split back OUT of the record on the way to the wire. It is not
 * a property of the installed app — the directory never stored one — it is
 * something this build had to say, and the only person who can act on it is
 * whoever typed the command that started it. Putting it beside `app` rather
 * than inside keeps `{ app }` byte-identical to what every existing client
 * already parses, so this is additive for anything that does not look.
 */
function appResponse(installed: AppInstall & { warnings?: readonly string[] }): {
  app: AppInstall
  warnings: string[]
} {
  const { warnings, ...app } = installed
  return { app, warnings: [...(warnings ?? [])] }
}

/**
 * Dispatch one `/admin/*` request.
 *
 * @param deps - the host handles.
 * @param req - the request (already authenticated).
 * @param res - the response.
 * @param url - the parsed request URL.
 * @throws {HttpError} for anything the table does not answer.
 */
export async function dispatchAdmin(
  deps: AdminDeps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const { ctx } = deps
  const method = req.method ?? 'GET'
  const segments = url.pathname.split('/').filter(Boolean) // ['admin', area, id?, action?]
  const [, area, id, action] = segments

  // Feature slices first (`./routes/*.ts`): each owns its own file, and a slice
  // may take over a path this table also knows.
  for (const feature of FEATURE_ROUTES) {
    if (await feature(req, res, url, segments, deps)) return
  }

  if (area === 'config' && method === 'GET') {
    sendJson(res, 200, {
      profile: profileName(ctx) ?? '',
      dshHome: deps.dshHome,
      devicePort: deps.devicePort(),
      pairingRequired: deps.pairingRequired(),
      version: deps.version,
    })
    return
  }

  if (area === 'apps') {
    if (method === 'GET' && id === undefined) {
      sendJson(res, 200, { apps: ctx.mmtDirectory.list() })
      return
    }
    if (method === 'GET' && id !== undefined && action === undefined) {
      sendJson(res, 200, {
        app: requireApp(ctx, id),
        warm: ctx.mmtActivator.peek(id) !== undefined,
        generation: ctx.mmtActivator.generationOf(id),
      })
      return
    }
    if (method === 'POST' && id === undefined) {
      const body = await readJsonBody(req)
      const src = requireString(body, 'src')
      // `link: true` is the CLI's `app link <path>`: the source is a checkout,
      // which pnpm links rather than copies. The installer derives `sourceKind`
      // from the path shape, so all this flag has to do is insist on one.
      if (optionalBoolean(body, 'link') === true && !path.isAbsolute(src)) {
        throw new HttpError(400, 'BAD_REQUEST', 'link install needs an absolute path')
      }
      const approve = optionalBoolean(body, 'approve')
      const installed = await ctx.mmtInstaller.install(
        src,
        approve === undefined ? {} : { approve },
      )
      sendJson(res, 200, appResponse(installed))
      return
    }
    if (method === 'POST' && id !== undefined && action === 'update') {
      requireApp(ctx, id)
      sendJson(res, 200, appResponse(await ctx.mmtInstaller.update(id)))
      return
    }
    if (method === 'POST' && id !== undefined && action === 'approve') {
      requireApp(ctx, id)
      await ctx.mmtInstaller.approve(id)
      sendJson(res, 200, { app: requireApp(ctx, id) })
      return
    }
    if (method === 'DELETE' && id !== undefined) {
      requireApp(ctx, id)
      // `purge`, not `keepData`: the destructive choice is the one that has to
      // be asked for. An absent parameter keeps the app's database and assets,
      // so a client that forgets the query string cannot delete a year of the
      // user's data.
      const purge = url.searchParams.get('purge') === 'true'
      const removed = await ctx.mmtInstaller.uninstall(id, { keepData: !purge })
      sendJson(res, 200, { removed, purge })
      return
    }
  }

  if (area === 'devices') {
    if (method === 'GET' && id === undefined) {
      const until = ctx.mmtDevices.windowUntil()
      sendJson(res, 200, {
        devices: ctx.mmtDevices.list().map(toWireDevice),
        pairingWindow: until === null ? null : { until: until.toISOString() },
      })
      return
    }
    if (method === 'POST' && id === 'pair') {
      const body = await readJsonBody(req)
      // No `minutes` means "however long the host is configured to open it
      // for" — the `moumantai-devices` settings namespace (D1). A caller that
      // means "close it" says so with `0`, which is what `device pair
      // --minutes 0` sends.
      const minutes = optionalNumber(body, 'minutes') ?? ctx.mmtDevices.defaultWindowMinutes
      // The store clamps, but a request for 10 000 minutes is a mistake worth
      // reporting rather than silently reinterpreting as one day.
      if (minutes > MAX_WINDOW_MINUTES) {
        throw new HttpError(
          400,
          'BAD_REQUEST',
          `"minutes" must be at most ${String(MAX_WINDOW_MINUTES)} (one day); 0 closes the window`,
        )
      }
      const until = await ctx.mmtDevices.openWindow(minutes)
      sendJson(res, 200, { until: until === null ? null : until.toISOString() })
      return
    }
    if (method === 'POST' && id === 'prune') {
      const body = await readJsonBody(req)
      const olderThanDays = optionalNumber(body, 'olderThanDays')
      const selector: PruneSelector = {
        ...(optionalBoolean(body, 'all') === true ? { all: true } : {}),
        ...(optionalBoolean(body, 'unpaired') === true ? { unpaired: true } : {}),
        ...(olderThanDays === undefined ? {} : { olderThanDays }),
      }
      const removed = await ctx.mmtDevices.prune(selector)
      sendJson(res, 200, { removed, selector })
      return
    }
    if (method === 'POST' && id !== undefined) {
      const body = await readJsonBody(req)
      switch (action) {
        case 'approve': {
          const name = optionalString(body, 'name')
          sendJson(res, 200, { device: toWireDevice(await ctx.mmtDevices.approve(id, name)) })
          return
        }
        case 'revoke':
          sendJson(res, 200, { device: toWireDevice(await ctx.mmtDevices.revoke(id)) })
          return
        case 'rename':
          sendJson(res, 200, {
            device: toWireDevice(await ctx.mmtDevices.rename(id, requireString(body, 'name'))),
          })
          return
        case 'forget': {
          const removed = await ctx.mmtDevices.forget(id)
          if (!removed) throw new HttpError(404, 'DEVICE_UNKNOWN', `no device matching "${id}"`)
          sendJson(res, 200, { removed })
          return
        }
        default:
          break
      }
    }
  }

  throw new HttpError(404, 'NOT_FOUND', `no route ${method} ${url.pathname}`)
}
