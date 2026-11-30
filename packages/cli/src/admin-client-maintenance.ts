/**
 * The CLI's half of the maintenance routes (T7.10 / D6).
 *
 * Both verbs run twice: once with `dryRun: true` for the confirmation, then for
 * real. Functions rather than methods on {@link AdminClient} so this feature
 * owns its own file — the shared client keeps only the transport.
 *
 * @module @moumantai/cli/admin-client-maintenance
 */
import type { AdminClient } from './admin-client.ts'

/** What `POST /admin/apps/:id/cache-clear` answers. */
export interface CacheClearResult {
  /** Files removed from the app's assets directory. */
  files: number
  /** Bytes they held. */
  bytes: number
}

/** What `POST /admin/db/prune` answers. */
export interface DbPruneResult {
  /** `command_receipts` rows dropped. */
  receipts: number
  /** `db.<epochMs>.bak` files dropped. */
  backups: number
  /** Bytes the backups held. */
  bytes: number
}

/**
 * Clear one app's cached assets.
 *
 * @param client - the admin client.
 * @param appId - the installed app.
 * @param options - `dryRun` counts without deleting.
 * @returns what went, or would go.
 */
export async function clearAppCache(
  client: AdminClient,
  appId: string,
  options: { dryRun?: boolean } = {},
): Promise<CacheClearResult> {
  return await client.request<CacheClearResult>(
    'POST',
    `/admin/apps/${encodeURIComponent(appId)}/cache-clear`,
    { dryRun: options.dryRun === true },
  )
}

/**
 * Drop receipts and database backups older than `olderThanDays`.
 *
 * @param client - the admin client.
 * @param body - the age, and whether this is a dry run.
 * @returns what went, or would go.
 */
export async function pruneDatabases(
  client: AdminClient,
  body: { olderThanDays: number; dryRun?: boolean },
): Promise<DbPruneResult> {
  return await client.request<DbPruneResult>('POST', '/admin/db/prune', {
    olderThanDays: body.olderThanDays,
    dryRun: body.dryRun === true,
  })
}

/**
 * A byte count as a person reads it.
 *
 * @param bytes - the count.
 * @returns e.g. `1.4 MB`.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : String(Math.round(value))} ${units[unit] ?? 'KB'}`
}
