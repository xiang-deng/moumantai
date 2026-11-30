/**
 * Operator settings over the admin realm (T7.10 / D1).
 *
 * Two routes, both reads:
 *
 *   `GET /admin/settings`           every registered namespace, with its layers.
 *   `GET /admin/settings/document`  where the user layer lives on disk.
 *
 * There is deliberately no write route in this MVP. v1 had `config show` and
 * `config edit` and nothing else, and the decision note is explicit that a CLI
 * write, when one is needed, goes through the settings service's `update` /
 * `mutate` — never by the CLI rewriting the YAML behind the host's back. Until
 * a verb needs it, the editor IS the write path.
 *
 * The listing is the WHOLE host, DSH's namespaces included, because that is
 * what an operator is looking at: `settings.yaml` is one document and a view
 * that hid `agent-presets` would make `moumantai config show` disagree with the
 * file it just told the operator to open. `redactSecrets: true` is mandatory —
 * this is a wire surface, and the service's own contract says so.
 *
 * @module @moumantai/device-server/admin/routes/settings
 */
import path from 'node:path'
import type {} from '@deepseek-ai/dsh-settings'
import { sendJson } from '../http.ts'
import type { FeatureRoutes } from './index.ts'

/** Profile patch filename `dsh-config-editor` / `dsh-settings` owns. */
const DEFAULT_DOCUMENT = 'cordis.patch.yml'

export const settingsRoutes: FeatureRoutes = async (req, res, _url, segments, deps) => {
  const [, area, id] = segments
  if (area !== 'settings') return false
  const method = req.method ?? 'GET'

  if (method === 'GET' && id === undefined) {
    // `describe()` reports schema default, composition `base` and the raw user
    // section separately, which is the only reason `config show` can name the
    // layer a value came from rather than just printing the value.
    sendJson(res, 200, { namespaces: deps.ctx.settings.describe({ redactSecrets: true }) })
    return true
  }

  if (method === 'GET' && id === 'document') {
    // `prepareDocument()` returns the active profile's `cordis.patch.yml` path
    // managed by `dsh-config-editor` so `moumantai config edit` opens the exact
    // document the host watches.
    const prepared = await deps.ctx.settings.prepareDocument()
    sendJson(res, 200, {
      path: prepared ?? path.join(deps.dshHome, DEFAULT_DOCUMENT),
      writable: deps.ctx.settings.writable,
    })
    return true
  }

  return false
}
