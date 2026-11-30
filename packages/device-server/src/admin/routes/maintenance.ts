/**
 * Maintenance: clear an app's asset cache and prune old receipts and database backups (T7.10 / D6).
 *
 * Two destructive routes, both of which a client is expected to call twice —
 * once with `dryRun: true` to show the operator what would go, then for real.
 * The dry run is the same code path with the delete skipped, so the number in
 * the question is the number that goes.
 *
 * @module @moumantai/device-server/admin/routes/maintenance
 */
import { clearAssets, prune } from '@moumantai/runtime'
import { HttpError, optionalBoolean, optionalNumber, readJsonBody, sendJson } from '../http.ts'
import type { FeatureRoutes } from './index.ts'

/**
 * `POST /admin/apps/:id/cache-clear` and `POST /admin/db/prune`.
 *
 * @param req - the request.
 * @param res - the response.
 * @param url - the parsed request URL.
 * @param segments - `['admin', area, id?, action?]`.
 * @param deps - what the admin plugin injects.
 * @returns `true` when this slice answered.
 */
export const maintenanceRoutes: FeatureRoutes = async (req, res, _url, segments, deps) => {
  if ((req.method ?? 'GET') !== 'POST') return false
  const [, area, id, action] = segments

  if (area === 'apps' && id !== undefined && action === 'cache-clear') {
    const body = await readJsonBody(req)
    const dryRun = optionalBoolean(body, 'dryRun') === true
    // `AppNotInstalledError` carries `APP_NOT_INSTALLED`, which `sendThrown`
    // already answers 404 for — so an unknown id needs no check here.
    sendJson(res, 200, await clearAssets(deps.ctx, id, { dryRun }))
    return true
  }

  if (area === 'db' && id === 'prune' && action === undefined) {
    const body = await readJsonBody(req)
    const olderThanDays = optionalNumber(body, 'olderThanDays')
    if (olderThanDays === undefined) {
      throw new HttpError(400, 'BAD_REQUEST', '"olderThanDays" is required')
    }
    const dryRun = optionalBoolean(body, 'dryRun') === true
    // A non-integer or `< 1` age is `INVALID_PRUNE_AGE` from the runtime, which
    // `sendThrown` answers 400 for: one definition of the rule, not two.
    sendJson(res, 200, await prune(deps.ctx, { olderThanDays, dryRun }))
    return true
  }

  return false
}
