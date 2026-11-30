/**
 * Maintenance (T7.10 / D6): clear an app's asset cache, prune old command
 * receipts and database backups.
 *
 * Two operator verbs, both of which delete data the host would otherwise keep
 * forever:
 *
 *  - **`clearAssets`** empties `<appDir>/assets`. The cache is URL-keyed and has
 *    no eviction (`capabilities/asset-cache.ts`), so a changed image at the same
 *    URL serves stale until somebody clears the directory. Nothing is held in
 *    memory: `cacheAsset` probes the filesystem on every call, so clearing under
 *    a WARM app is safe and the next call refetches. That is a property of the
 *    cache, not a coincidence, and `tests/maintenance.test.ts` pins it — a future
 *    in-memory index here would need an invalidation hook.
 *  - **`prune`** drops `command_receipts` rows and `db.<epochMs>.bak` files older
 *    than a cutoff the operator names. The receipts table is also swept on a
 *    24 h TTL by `mmt-app-agents`; the `.bak` files have **no** sweeper at all,
 *    so this verb is the only thing that ever removes one.
 *
 * Both are plain functions over the root context rather than a service: they
 * own no state and run once per CLI invocation, and a service would need its own
 * loader row for nothing. They read `mmtDirectory`, `mmtDatabases` and
 * `mmtControlStore`, so a caller inside a plugin fiber must inject those.
 *
 * @module @moumantai/runtime/maintenance
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { AppNotInstalledError, MoumantaiRuntimeError } from '../errors.ts'

/** Milliseconds in one day — the unit `--older-than-days` counts in. */
export const DAY_MS = 24 * 60 * 60 * 1000

/** How {@link clearAssets} treats what it finds. */
export interface ClearAssetsOptions {
  /** Count what would go, delete nothing. */
  dryRun?: boolean
}

/** What one {@link clearAssets} pass removed. */
export interface ClearAssetsResult {
  /** How many files went (or would go). */
  files: number
  /** Their total size in bytes. */
  bytes: number
}

/** What {@link prune} selects. */
export interface PruneOptions {
  /** Rows and backups at least this many days old go. A positive integer. */
  olderThanDays: number
  /** Count what would go, delete nothing. */
  dryRun?: boolean
}

/** What one {@link prune} pass removed. */
export interface PruneResult {
  /** `command_receipts` rows dropped (or that would be). */
  receipts: number
  /** `db.<epochMs>.bak` files dropped (or that would be). */
  backups: number
  /** Bytes freed by those backups; a receipt row has no size of its own. */
  bytes: number
}

/**
 * `--older-than-days` was not a positive whole number of days.
 *
 * Its own code because the admin API and the CLI both have to say the same
 * thing about it, and because `prune({ olderThanDays: 0 })` would otherwise
 * delete every receipt and every backup the host has.
 */
export class InvalidPruneAgeError extends MoumantaiRuntimeError {
  readonly code = 'INVALID_PRUNE_AGE'
  constructor(readonly value: unknown) {
    super(
      `INVALID_PRUNE_AGE: "olderThanDays" must be a positive whole number of days, got ${JSON.stringify(value)}`,
    )
    this.name = 'InvalidPruneAgeError'
  }
}

/**
 * Empty one app's asset cache, keeping the directory itself.
 *
 * @param ctx - a context that can reach `mmtDirectory` and `mmtDatabases`.
 * @param appId - the installed app whose cache to clear.
 * @param options - a dry run.
 * @returns how many files went and how many bytes they held.
 * @throws {AppNotInstalledError} when no app by that id is installed — the
 *   admin API maps its code to 404.
 */
export async function clearAssets(
  ctx: Context,
  appId: string,
  options: ClearAssetsOptions = {},
): Promise<ClearAssetsResult> {
  if (ctx.mmtDirectory.get(appId) === undefined) throw new AppNotInstalledError(appId)
  return await clearAssetsAt(assetsDirOf(ctx, appId), options)
}

/**
 * Empty one assets directory, keeping the directory itself.
 *
 * The installed-app check lives in {@link clearAssets}; this is the half that
 * only knows about files, so a test can drive it without a directory service.
 *
 * @param assetsDir - `<appDir>/assets`.
 * @param options - a dry run.
 * @returns how many files went and how many bytes they held.
 */
export async function clearAssetsAt(
  assetsDir: string,
  options: ClearAssetsOptions = {},
): Promise<ClearAssetsResult> {
  let names: string[]
  try {
    names = await fs.promises.readdir(assetsDir)
  } catch {
    // An app that never cached anything has no directory, which is the same
    // end state as an empty one — not a failure to report to the operator.
    return { files: 0, bytes: 0 }
  }
  let files = 0
  let bytes = 0
  for (const name of names) {
    const target = path.join(assetsDir, name)
    // Sized before the delete: a dry run and a real one report the same number.
    let size = 0
    try {
      const stat = await fs.promises.stat(target)
      size = stat.isDirectory() ? 0 : stat.size
    } catch {
      continue
    }
    if (options.dryRun !== true) {
      try {
        await fs.promises.rm(target, { recursive: true, force: true })
      } catch {
        // A file another process holds open stays; it is not counted, so the
        // number the operator sees is what actually went.
        continue
      }
    }
    files += 1
    bytes += size
  }
  return { files, bytes }
}

/**
 * Drop command receipts and database backups older than `olderThanDays`.
 *
 * @param ctx - a context that can reach `mmtControlStore` and `mmtDatabases`.
 * @param options - the age, and whether this is a dry run.
 * @param now - the instant to measure the age against (tests).
 * @returns what went, or on a dry run what would.
 * @throws {InvalidPruneAgeError} when the age is not a positive whole number.
 */
export async function prune(
  ctx: Context,
  options: PruneOptions,
  now: number = Date.now(),
): Promise<PruneResult> {
  const days = options.olderThanDays
  if (!Number.isInteger(days) || days < 1) throw new InvalidPruneAgeError(days)
  const dryRun = options.dryRun === true
  const olderThanMs = days * DAY_MS
  const cutoff = now - olderThanMs

  // One owner per domain: the receipts table is reached through the control
  // store's already-open handle, never by opening `moumantai_control_v1` again.
  const table = ctx.mmtControlStore.domain.table('command_receipts')
  const stale: string[] = []
  for (const [key, value] of table.entries()) {
    if (value.createdAt <= cutoff) stale.push(key)
  }
  if (!dryRun) for (const key of stale) await table.delete(key)

  // `now` goes through too: receipts and backups must be measured against ONE
  // clock, or a pass straddling midnight reports two different cutoffs.
  const backups = ctx.mmtDatabases.prune(undefined, { olderThanMs, dryRun, now })

  return { receipts: stale.length, backups: backups.files.length, bytes: backups.bytes }
}

/** Where one app's cached assets live (`data-plane.ts` builds the same path). */
export function assetsDirOf(ctx: Context, appId: string): string {
  return path.join(ctx.mmtDatabases.appDir(appId), 'assets')
}
