/**
 * The CLI's half of the per-app settings routes (T7.10 / D3).
 *
 * A separate module rather than two more methods on {@link AdminClient}: the
 * client is the shared transport (endpoint discovery, bearer header, deadline,
 * error mapping) and every feature lane hangs its own routes off its public
 * `request` instead of growing that one file.
 *
 * @module @moumantai/cli/admin-client-app-settings
 */
import type { AdminClient } from './admin-client.ts'

/** A JSON Schema node, as the host projects an app's Zod `settings`. */
export type JsonSchemaNode = Record<string, unknown>

/** One app's stored settings section. */
export interface AppSettingsSection {
  value: Record<string, unknown>
  /** The app's declared `settingsVersion`. */
  version: number
}

/** A section plus the schema that describes it — what the GET answers. */
export interface AppSettingsView extends AppSettingsSection {
  schema: JsonSchemaNode
}

function settingsPath(appId: string): string {
  return `/admin/apps/${encodeURIComponent(appId)}/settings`
}

/**
 * Read an app's settings schema and current section.
 *
 * @param client - the admin client for the running host.
 * @param appId - the wire app id.
 * @returns the schema, the current section and the declared version.
 * @throws {AdminApiError} `NO_SETTINGS_SCHEMA` when the app declares none.
 */
export async function getAppSettings(client: AdminClient, appId: string): Promise<AppSettingsView> {
  return await client.request<AppSettingsView>('GET', settingsPath(appId))
}

/**
 * Replace an app's settings section.
 *
 * The whole section is sent: the host validates it against the author's Zod and
 * stores what Zod returned, so declared defaults come back filled in.
 *
 * @param client - the admin client for the running host.
 * @param appId - the wire app id.
 * @param value - the complete new section.
 * @returns the stored section.
 * @throws {AdminApiError} `APP_SETTINGS_INVALID` with the failing fields in its message.
 */
export async function putAppSettings(
  client: AdminClient,
  appId: string,
  value: Record<string, unknown>,
): Promise<AppSettingsSection> {
  return await client.request<AppSettingsSection>('PUT', settingsPath(appId), { value })
}
