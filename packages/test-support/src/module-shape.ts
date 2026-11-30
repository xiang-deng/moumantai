/**
 * The two module shapes Cordis accepts for a Loader row, as assertions.
 *
 * Cordis will take either a constructor plugin (a `Service` subclass with
 * `static inject`, whose `[Service.init]` runs) or an object plugin
 * (`{ name, inject, Config, apply }`). Anything else fails deep inside
 * `cordis-plugin-loader` at boot with a stack that names the loader, not the
 * mistake — which is exactly what the module-shape guards prevent.
 */
import { Service } from '@deepseek-ai/cordis'
import type { PatchRow } from './patch.ts'

/**
 * Rows that carry a `config:` block in a patch file but export no `Config`
 * schema, so their config would reach the plugin unvalidated.
 *
 * **Empty, and meant to stay empty.** Every `mmt-*` row publishes a Standard
 * Schema `Config` today. The set survives as the shape an exemption would take,
 * so granting one is a review-visible edit rather than a silent regression; a
 * row with a `config:` block and no schema fails the module-shape guard.
 */
export const UNVALIDATED_CONFIG_ROWS: ReadonlySet<string> = new Set<string>()

/** Whether a value implements the Standard Schema contract Cordis validates with. */
export function isStandardSchema(value: unknown): boolean {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    '~standard' in (value as Record<string, unknown>)
  )
}

/** The `Config` schema a plugin module publishes, from either shape. */
export function configSchemaOf(module: Record<string, unknown>): unknown {
  const named = module.Config
  if (named !== undefined) return named
  const fromClass = (module.default as { Config?: unknown } | undefined)?.Config
  return fromClass
}

/** Whether `value` is a class extending Cordis's `Service`. */
export function isServiceClass(value: unknown): boolean {
  if (typeof value !== 'function') return false
  for (let proto: unknown = Object.getPrototypeOf(value); typeof proto === 'function'; ) {
    if (proto === Service) return true
    proto = Object.getPrototypeOf(proto)
  }
  return false
}

/**
 * Assert one row module is a shape Cordis can mount.
 * @param row - the row as its patch file declares it (used in failure text).
 * @param module - the imported module namespace.
 * @throws an `Error` naming the row and what is missing.
 */
export function assertPluginShape(row: PatchRow, module: Record<string, unknown>): void {
  const where = `${row.id} (${row.name})`
  const fail = (why: string): never => {
    throw new Error(
      `${where}: ${why}. A Loader row must be either a default-exported Service subclass ` +
        'with `static inject`, or an object plugin exporting `apply` (plus `name` and `inject`).',
    )
  }

  const applyFn = module.apply
  if (typeof applyFn === 'function') {
    if (typeof module.name !== 'string' || module.name === '') fail('object plugin has no `name`')
    if (!Array.isArray(module.inject) && typeof module.inject !== 'object') {
      fail('object plugin has no `inject`')
    }
    return
  }

  const def = module.default
  if (!isServiceClass(def))
    fail('default export is not a `Service` subclass and there is no `apply`')
  // `static inject` is optional — a row with no service dependencies declares
  // none — but when it exists it must be the array Cordis reads, not a stray
  // object or a string.
  const inject = (def as { inject?: unknown }).inject
  if (inject !== undefined) {
    if (!Array.isArray(inject)) fail('`static inject` is present but is not an array')
    for (const key of inject as unknown[]) {
      if (typeof key !== 'string' || key === '')
        fail('`static inject` holds a non-string service key')
    }
  }
}
