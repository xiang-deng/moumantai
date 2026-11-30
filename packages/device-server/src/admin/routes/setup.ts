/**
 * App readiness and secret setup: report the credential references an app still needs and commit one (T7.10 / D2).
 *
 * Three of these four routes are reads the shared table also answers; this
 * slice takes them over so that **every** way a client learns about an app
 * carries the same computed `readiness`. Splitting it — readiness on
 * `/setup` only — would have left `app list` printing a confident `active` for
 * an app that cannot start, which is the exact confusion D2 exists to remove.
 *
 * The write route is the only place in the product where a secret VALUE
 * crosses a wire, and it does so in a POST body: never in a path, never in a
 * query string, never in a log line. The value is handed straight to
 * `mmtDirectory.setSecret`, which passes it to `ctx.credentials.set` and keeps
 * nothing — the install record holds the NAMES an app declares and no more.
 *
 * @module @moumantai/device-server/admin/routes/setup
 */
import type { AppInstall } from '@moumantai/runtime'
import type { Context } from '@deepseek-ai/cordis'
import { HttpError, readJsonBody, requireString, sendJson } from '../http.ts'
import type { FeatureRoutes } from './index.ts'

/** The record, or the 404 every apps route answers with. */
function requireApp(ctx: Context, appId: string): AppInstall {
  const app = ctx.mmtDirectory.get(appId)
  if (app === undefined) throw new HttpError(404, 'APP_NOT_INSTALLED', `no app "${appId}"`)
  return app
}

/** One install record with its computed readiness attached. */
async function withReadiness(ctx: Context, app: AppInstall): Promise<Record<string, unknown>> {
  return { ...app, readiness: await ctx.mmtDirectory.readiness(app.appId) }
}

export const setupRoutes: FeatureRoutes = async (req, res, _url, segments, deps) => {
  const [, area, id, action] = segments
  if (area !== 'apps') return false
  const method = req.method ?? 'GET'
  const { ctx } = deps

  // GET /admin/apps — the catalog, every row carrying its readiness.
  if (method === 'GET' && id === undefined) {
    const apps = await Promise.all(ctx.mmtDirectory.list().map((app) => withReadiness(ctx, app)))
    sendJson(res, 200, { apps })
    return true
  }

  if (id === undefined) return false

  // GET /admin/apps/:id — the same body the shared table returns, plus readiness.
  if (method === 'GET' && action === undefined) {
    sendJson(res, 200, {
      app: await withReadiness(ctx, requireApp(ctx, id)),
      warm: ctx.mmtActivator.peek(id) !== undefined,
      generation: ctx.mmtActivator.generationOf(id),
    })
    return true
  }

  if (action !== 'setup') return false

  // GET /admin/apps/:id/setup — just the readiness, for a client that has the
  // record already (the CLI's `app setup` loop re-reads it between prompts).
  if (method === 'GET') {
    requireApp(ctx, id)
    sendJson(res, 200, { readiness: await ctx.mmtDirectory.readiness(id) })
    return true
  }

  // POST /admin/apps/:id/setup — store one declared secret.
  if (method === 'POST') {
    requireApp(ctx, id)
    const body = await readJsonBody(req)
    const secret = requireString(body, 'secret')
    // `requireString` refuses an empty string, which is the right answer here:
    // an empty value is not "clear this secret" (that is `unset`, and the
    // provider rejects a blank write), it is a user who pressed enter.
    const value = requireString(body, 'value')
    // Throws `SECRET_NOT_DECLARED` for a secret this app never asked for and
    // `SECRET_REF_INVALID` for a name that cannot be a reference — both
    // UPPER_SNAKE, so `sendThrown` answers 400 with the code intact.
    const readiness = await ctx.mmtDirectory.setSecret(id, secret, value)
    sendJson(res, 200, { readiness })
    return true
  }

  return false
}
