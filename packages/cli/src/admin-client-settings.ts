/**
 * The `/admin/settings` slice of the admin API, for `moumantai config`.
 *
 * Its own module rather than more methods on {@link AdminClient}: the client is
 * the transport (endpoint lookup, bearer token, per-route deadline, error
 * mapping) and every feature lane adds its calls beside it instead of into it.
 * Everything here goes through the client's public `request<T>`.
 *
 * @module @moumantai/cli/admin-client-settings
 */
import type { AdminClient } from './admin-client.ts'

/**
 * One registered settings namespace, as `SettingsProvider.describe()` reports
 * it (redacted: the host never puts a `role('secret')` value on this wire).
 *
 * Mirrored rather than imported, for the same reason `PruneRequest` is: the CLI
 * is an HTTP client of the host, and typing its responses against a DSH package
 * would make the shipped `@moumantai/cli` carry a dependency it never calls.
 */
export interface SettingsNamespaceRecord {
  /** The namespace (`moumantai-device-server`, `agent-presets`, …). */
  ns: string
  /** Serialized schemastery schema. */
  schema?: unknown
  /** The resolved value: schema defaults, then `base`, then the user layer. */
  value?: unknown
  /** The registrant's composition layer, when it declared one. */
  base?: unknown
  /** The raw user section from `settings.yaml`, when the document has one. */
  user?: unknown
  /** Whether the owner picks a change up live or needs a restart. */
  applies?: string
  /** Monotonic revision of the raw user section. */
  revision?: number
  /** Schema-declared secret positions, enumerated because they were redacted. */
  secrets?: unknown
}

/** Where the host keeps the user settings layer. */
export interface SettingsDocumentRecord {
  /** Absolute path of the settings document. */
  path: string
  /** Whether the provider can be written through at all. */
  writable?: boolean
}

/**
 * Every registered namespace with its layers.
 *
 * @param client - the admin client.
 * @returns one descriptor per namespace, in registration order.
 */
export async function fetchSettings(client: AdminClient): Promise<SettingsNamespaceRecord[]> {
  const body = await client.request<{ namespaces?: SettingsNamespaceRecord[] }>(
    'GET',
    '/admin/settings',
  )
  return body.namespaces ?? []
}

/**
 * The path of the settings document, materializing it when it does not exist.
 *
 * The host does the materializing (the settings provider's own `prepare`
 * call), so the CLI never has to guess the format or write the file.
 *
 * @param client - the admin client.
 * @returns the document path the host named.
 */
export async function fetchSettingsDocument(client: AdminClient): Promise<SettingsDocumentRecord> {
  return await client.request<SettingsDocumentRecord>('GET', '/admin/settings/document')
}

/** Which layer a namespace's top-level key resolved from. */
export type SettingsLayer = 'default' | 'base' | 'user'

/** One printable line of `config show`. */
export interface SettingsLine {
  /** The top-level key inside its namespace. */
  key: string
  /** The resolved value. */
  value: unknown
  /** Where that value came from. */
  layer: SettingsLayer
}

/**
 * Flatten one descriptor into the lines `config show` prints.
 *
 * The layer is decided by PRESENCE, which is what the settings service says it
 * means: a key present in `user` was overridden by the operator, a key present
 * only in `base` came from the composition (the plugin's row), and a key in
 * neither is the schema's own default. Nesting is not flattened — a namespace's
 * top level is the granularity `settings.yaml` is edited at, and printing
 * `rateLimit.turnsPer30s` as five lines would suggest five independent
 * overrides where the document has one section.
 *
 * @param record - one namespace descriptor.
 * @returns one line per top-level key of the resolved value, in schema order.
 */
export function linesOf(record: SettingsNamespaceRecord): SettingsLine[] {
  const value = asRecord(record.value)
  const base = asRecord(record.base)
  const user = asRecord(record.user)
  return Object.keys(value).map((key) => ({
    key,
    value: value[key],
    layer: key in user ? 'user' : key in base ? 'base' : 'default',
  }))
}

/** A JSON object, or an empty one for anything else (`null` included). */
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}
