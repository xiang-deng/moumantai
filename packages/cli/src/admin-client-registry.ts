/**
 * The registry half of the admin API, as typed calls (T7.10 / D5).
 *
 * Same shape as the other per-feature clients: functions over
 * {@link AdminClient.request}, so the transport, the per-route deadline and the
 * `{ error: { code, message } }` mapping stay in one place and a command here
 * only decides what to print.
 *
 * The wire types are the mini-app plane's own (`@moumantai/runtime/registry`),
 * imported as types: one canonical definition of a catalog entry, and no
 * runtime edge from the CLI to the plane for the sake of a shape.
 *
 * @module @moumantai/cli/admin-client-registry
 */
import type { AdminClient } from './admin-client.ts'
import type {
  ConfiguredRegistry,
  RegistryEntry,
  RegistryFailure,
  RegistrySearchHit,
} from '@moumantai/runtime/registry'

export type {
  ConfiguredRegistry,
  RegistryEntry,
  RegistryFailure,
  RegistrySearchHit,
} from '@moumantai/runtime/registry'

/** One catalog, as `GET /admin/registries/catalog` returns it. */
export interface RegistryCatalogView {
  /** The configured name, or the `--from` value when the target was ad hoc. */
  registry: string
  /** The URL or path the catalog was read from. */
  url: string
  /** The ref it was read at, or `null`. */
  ref: string | null
  /** The catalog's own display name. */
  name: string
  /** Document version (`"2"` today). */
  version: string
  apps: RegistryEntry[]
}

/** What `POST /admin/registries/resolve` answers. */
export interface ResolvedAppView {
  /** The specifier to hand `POST /admin/apps`. */
  source: string
  entry: RegistryEntry
  registry: string
}

/** What `GET /admin/registries/search` answers. */
export interface RegistrySearchView {
  results: RegistrySearchHit[]
  failures: RegistryFailure[]
}

/**
 * The configured registries.
 * @param client - the admin client.
 * @returns the list, in settings order.
 */
export async function listRegistries(client: AdminClient): Promise<ConfiguredRegistry[]> {
  return (await client.request<{ registries: ConfiguredRegistry[] }>('GET', '/admin/registries'))
    .registries
}

/**
 * Add one registry.
 * @param client - the admin client.
 * @param entry - name, URL or path, and optional ref.
 * @returns the list as it now stands.
 */
export async function addRegistry(
  client: AdminClient,
  entry: ConfiguredRegistry,
): Promise<ConfiguredRegistry[]> {
  return (
    await client.request<{ registries: ConfiguredRegistry[] }>('POST', '/admin/registries', entry)
  ).registries
}

/**
 * Remove one registry by name.
 * @param client - the admin client.
 * @param name - the configured name.
 * @returns whether a row was removed, and the remaining list.
 */
export async function removeRegistry(
  client: AdminClient,
  name: string,
): Promise<{ removed: boolean; registries: ConfiguredRegistry[] }> {
  return await client.request('DELETE', `/admin/registries/${encodeURIComponent(name)}`)
}

/**
 * Browse one catalog without installing anything.
 * @param client - the admin client.
 * @param from - a configured name, a URL, or a local path.
 * @returns the catalog.
 */
export async function browseRegistry(
  client: AdminClient,
  from: string,
): Promise<RegistryCatalogView> {
  return await client.request('GET', `/admin/registries/catalog?from=${encodeURIComponent(from)}`)
}

/**
 * Substring search over `id` and `description`.
 * @param client - the admin client.
 * @param query - the substring.
 * @param from - one registry to search instead of all of them.
 * @returns the hits, and any catalog that did not answer.
 */
export async function searchRegistries(
  client: AdminClient,
  query: string,
  from?: string,
): Promise<RegistrySearchView> {
  const scope = from === undefined ? '' : `&from=${encodeURIComponent(from)}`
  return await client.request(
    'GET',
    `/admin/registries/search?q=${encodeURIComponent(query)}${scope}`,
  )
}

/**
 * Resolve an app id to the source the installer takes.
 * @param client - the admin client.
 * @param id - the catalogued app id.
 * @param from - one registry to resolve against instead of all of them.
 * @returns the source, the entry and which registry answered.
 */
export async function resolveRegistryApp(
  client: AdminClient,
  id: string,
  from?: string,
): Promise<ResolvedAppView> {
  return await client.request('POST', '/admin/registries/resolve', {
    id,
    ...(from === undefined ? {} : { from }),
  })
}
