/**
 * The `AppIo` bundle a refresh worker runs against.
 *
 * A refresh task is the one app-authored callback with no caller: no device
 * asked for it, no model asked for it, a clock fired. It still gets the app's
 * whole I/O surface, because that is what the work needs — v1's tasks fetched
 * upstream (`http`), cached the images they found (`cacheAsset`), wrote rows
 * (`db`) and recorded what they learned for the model to read (`setContext`).
 * The v2 port lost the last two, which is why `apps/scoreboard` carried a
 * private re-declaration of this shape to cache team logos at all.
 *
 * `setContext` delegates to `ActiveApp.setContext` — the ONE writer for the
 * context bag, so this bundle and the agent plane's `update_context` cannot
 * drift — and adds the face invalidation the refresh path owns.
 *
 * Built fresh per run (see `RefreshWorkerSpec.context`) so a worker can never
 * capture a database handle that a generation swap has since closed.
 *
 * @module @moumantai/runtime/refresh/app-io
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AppIo } from '@moumantai/app'
import type { ActiveApp } from '../types.ts'

/** Everything the scheduler does not add per run (`signal`, `params`). */
export type AppIoBase = Omit<AppIo, 'signal'>

/**
 * Assemble one app's I/O bundle.
 *
 * The two optional facades are present exactly when the grant behind them is:
 * `AppCapabilities` always exposes them and makes an ungranted one *refuse*, so
 * the presence test happens here instead, where the author contract says
 * "absent means you were not granted it" and a task guards with `if (ctx.http)`.
 * `cacheAsset` needs `assets` AND `http` — the cache fetches through the same
 * client — so it is absent unless both landed.
 *
 * @param ctx - the refresh runtime's own context (owns the context domain edge).
 * @param app - the leased, open app.
 * @returns the bundle, minus the per-run `signal`.
 */
export function appIo(ctx: Context, app: ActiveApp): AppIoBase {
  const caps = app.capabilities
  return {
    // An app that declares no Drizzle schema (Home) has no database, and none
    // of its callbacks read `db`; every installed app always has one. See the
    // module note on `@moumantai/app/app-io` for why the author contract is
    // non-optional and the narrowing lives here.
    db: app.db as AppIo['db'],
    kv: app.kv,
    settings: app.settings,
    context: app.context,
    setContext: async (field, value) => {
      await app.setContext(field, value)
      // The refresh runtime is the one caller that legitimately holds the face
      // edge, and a task that writes context then throws would otherwise leave
      // a mounted face showing the old value until the next successful run.
      ctx.mmtFaces.invalidate(app.appId)
    },
    secrets: caps.secrets,
    ...(caps.has('http') ? { http: caps.http } : {}),
    ...(caps.has('assets') && caps.has('http') ? { cacheAsset: caps.cacheAsset } : {}),
  }
}
