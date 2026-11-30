/**
 * Per-app settings over the app-settings domain: read the schema and current
 * values, write a validated section (T7.10 / D3).
 *
 * `GET  /admin/apps/:id/settings` → `{ schema, value, version }`
 * `PUT  /admin/apps/:id/settings` `{ value }` → `{ value, version }`
 *
 * The schema travels with the value on the GET because the client that renders
 * the editor has no other way to know what the fields are: it lives in the
 * app's artifact, and only the host can import that. The write revalidates
 * against the author's own Zod rather than trusting the client to have obeyed
 * the JSON Schema it was handed — the projection drops value refinements
 * (`zodToJsonSchema` rule 1), so the JSON Schema is a hint and the Zod is the
 * contract.
 *
 * @module @moumantai/device-server/admin/routes/appSettings
 */
import { AppSettingsInvalidError, AppSettingsStore } from '@moumantai/runtime'
import { HttpError, readJsonBody, sendJson } from '../http.ts'
import type { FeatureRoutes } from './index.ts'

export const appSettingsRoutes: FeatureRoutes = async (req, res, _url, segments, deps) => {
  const [, area, id, action] = segments
  if (area !== 'apps' || action !== 'settings' || id === undefined) return false
  const method = req.method ?? 'GET'
  if (method !== 'GET' && method !== 'PUT') return false

  // 404 before anything else, and on the ROW rather than on the install record:
  // a row is what the activator can lease, and it is what a dev-linked app has
  // before the directory has a record for it.
  if (!deps.ctx.mmtDirectory.isInstalled(id)) {
    throw new HttpError(404, 'APP_NOT_INSTALLED', `no app "${id}"`)
  }

  const store = new AppSettingsStore(deps.ctx)

  if (method === 'GET') {
    sendJson(res, 200, await store.describe(id))
    return true
  }

  const body = await readJsonBody(req)
  if (!('value' in body)) throw new HttpError(400, 'BAD_REQUEST', '"value" is required')
  try {
    sendJson(res, 200, await store.write(id, body['value']))
  } catch (error) {
    // The issue list is the whole point of the 400: without it a user editing a
    // section by hand only learns THAT it was rejected.
    if (error instanceof AppSettingsInvalidError) {
      // Same envelope `sendThrown` builds, plus `issues`: the code is already
      // its own field, so the message does not repeat it.
      const prefix = `${error.code}: `
      const message = error.message.startsWith(prefix)
        ? error.message.slice(prefix.length)
        : error.message
      sendJson(res, 400, { error: { code: error.code, message, issues: error.issues } })
      return true
    }
    throw error
  }
  return true
}
