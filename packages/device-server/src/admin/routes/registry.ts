/**
 * App registries over the admin API: the configured list, browsing a catalog,
 * searching, and resolving an app id to an install source (T7.10 / D5).
 *
 * All six routes are thin: `mmtRegistry` owns the list, the fetch and the
 * specifier, and this slice only turns its typed failures into HTTP statuses.
 * The one thing it adds is that mapping — a client has to be able to tell
 * "no such app" (fall through to pnpm as a package name) from "that catalog did
 * not answer" (do not fall through), and both are 4xx to a naive reader.
 *
 * Writes go through `mmtRegistry.add` / `.remove`, which commit into the
 * `moumantai-registry` settings scope — so `registry add` and an operator
 * editing `$DSH_HOME/settings.yaml` are two doors onto one list, never two
 * stores that drift.
 *
 * @module @moumantai/device-server/admin/routes/registry
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { MmtRegistry } from '@moumantai/runtime'
import type {} from '@moumantai/runtime'
import { HttpError, optionalString, readJsonBody, requireString, sendJson } from '../http.ts'
import type { FeatureRoutes } from './index.ts'

/** The area this slice answers for. */
const AREA = 'registries'

/**
 * HTTP status per registry failure code.
 *
 * `APP_NOT_IN_REGISTRY` is 404 and `REGISTRY_UNREACHABLE` is 502 on purpose:
 * the CLI falls through to pnpm on the first and must NOT on the second, and
 * flattening both to 400 is how a network blip turns `moumantai app install
 * notes` into an npm install of something else called `notes`.
 */
const STATUS: Readonly<Record<string, number>> = {
  UNSUPPORTED_REGISTRY_URL: 400,
  SDK_RANGE_UNSATISFIED: 400,
  REGISTRY_EXISTS: 409,
  AMBIGUOUS_APP_ID: 409,
  REGISTRY_UNKNOWN: 404,
  APP_NOT_IN_REGISTRY: 404,
  REGISTRY_UNREACHABLE: 502,
  REGISTRY_INVALID: 502,
}

/**
 * The registry service, or a 503 that says exactly why it is not there.
 *
 * The shipped composition cannot reach this: `mmt-admin-api` declares
 * `mmtRegistry` in its `inject` list, so a host missing the `mmt-registry` row
 * has no admin realm either. It is here for a context assembled by hand, where
 * the property is `undefined` or — Cordis stores injected services on the
 * fiber — the read itself throws `cannot get property … without inject`. Both
 * are one-line composition mistakes, and neither is worth a 500 with a stack.
 *
 * The CLI treats `REGISTRY_UNAVAILABLE` as "no catalog claims this token" and
 * falls through to pnpm, which is right: a host with no registry plane has
 * nothing for an id to be in.
 */
function service(ctx: Context): MmtRegistry {
  let registry: MmtRegistry | undefined
  let refused: string | undefined
  try {
    registry = (ctx as { mmtRegistry?: MmtRegistry }).mmtRegistry
  } catch (error) {
    refused = error instanceof Error ? error.message : String(error)
  }
  if (registry === undefined) {
    throw new HttpError(
      503,
      'REGISTRY_UNAVAILABLE',
      refused === undefined
        ? 'this host composes no `mmt-registry` row, so it has no app registries'
        : `the admin realm cannot reach mmtRegistry (${refused}); ` +
            "add 'mmtRegistry' to the `inject` list of @moumantai/device-server/admin",
    )
  }
  return registry
}

/** Re-raise a registry failure with the status its code deserves. */
function rethrow(error: unknown): never {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code in STATUS) {
    const message = error instanceof Error ? error.message : String(error)
    const prefix = `${code}: `
    throw new HttpError(
      STATUS[code]!,
      code,
      message.startsWith(prefix) ? message.slice(prefix.length) : message,
    )
  }
  throw error
}

export const registryRoutes: FeatureRoutes = async (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  segments: string[],
  deps,
): Promise<boolean> => {
  const [, area, id] = segments
  if (area !== AREA) return false
  const method = req.method ?? 'GET'
  const registry = service(deps.ctx)

  if (method === 'GET' && id === undefined) {
    sendJson(res, 200, { registries: registry.registries() })
    return true
  }

  if (method === 'POST' && id === undefined) {
    const body = await readJsonBody(req)
    const ref = optionalString(body, 'ref')
    const registries = await registry
      .add({
        name: requireString(body, 'name'),
        url: requireString(body, 'url'),
        ...(ref === undefined ? {} : { ref }),
      })
      .catch(rethrow)
    sendJson(res, 200, { registries })
    return true
  }

  if (method === 'DELETE' && id !== undefined) {
    const removed = await registry.remove(id).catch(rethrow)
    sendJson(res, 200, { removed, registries: registry.registries() })
    return true
  }

  if (method === 'GET' && id === 'catalog') {
    const from = url.searchParams.get('from') ?? undefined
    const catalog = await registry.catalog(from).catch(rethrow)
    sendJson(res, 200, {
      registry: catalog.name,
      url: catalog.url,
      ref: catalog.ref ?? null,
      name: catalog.document.name,
      version: catalog.document.version,
      apps: catalog.document.apps,
    })
    return true
  }

  if (method === 'GET' && id === 'search') {
    const from = url.searchParams.get('from') ?? undefined
    const query = url.searchParams.get('q') ?? ''
    const found = await registry.search(query, { from }).catch(rethrow)
    sendJson(res, 200, found)
    return true
  }

  if (method === 'POST' && id === 'resolve') {
    const body = await readJsonBody(req)
    const from = optionalString(body, 'from')
    const resolved = await registry.resolve(requireString(body, 'id'), { from }).catch(rethrow)
    sendJson(res, 200, resolved)
    return true
  }

  // The area is this slice's, so an unmatched method/path is a client mistake
  // here rather than something the shared table might still answer.
  throw new HttpError(404, 'NOT_FOUND', `no route ${method} ${url.pathname}`)
}
