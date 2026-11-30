/**
 * Feature slices of the admin route table.
 *
 * `dispatchAdmin` offers every request to these in order before its own
 * table, so a feature owns one file here and never edits the shared
 * dispatcher. A slice answers the request and returns `true`, or returns
 * `false` untouched when the path is not its own. Each slice may read any
 * service the admin plugin injects (`deps.ctx`), and throws `HttpError` for
 * a client mistake exactly as the shared table does.
 *
 * @module @moumantai/device-server/admin/routes/index
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AdminDeps } from '../routes.ts'
import { settingsRoutes } from './settings.ts'
import { setupRoutes } from './setup.ts'
import { appSettingsRoutes } from './app-settings.ts'
import { registryRoutes } from './registry.ts'
import { maintenanceRoutes } from './maintenance.ts'

/**
 * One feature's slice of the admin API.
 *
 * @param req - the request.
 * @param res - the response to write when the request is this slice's.
 * @param url - the parsed request URL.
 * @param segments - `url.pathname` split on `/`: `['admin', area, id?, action?]`.
 * @param deps - what the admin plugin injects.
 * @returns `true` when the request was answered here.
 */
export type FeatureRoutes = (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  segments: string[],
  deps: AdminDeps,
) => Promise<boolean>

/** Tried in order; the first `true` wins. */
export const FEATURE_ROUTES: readonly FeatureRoutes[] = [
  settingsRoutes,
  setupRoutes,
  appSettingsRoutes,
  registryRoutes,
  maintenanceRoutes,
]
