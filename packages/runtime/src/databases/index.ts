/**
 * Per-app SQLite files: open, create, migrate-on-a-copy, and swap.
 *
 * Layout under `appsRoot`:
 *
 * ```
 * <appsRoot>/<appId>/db.sqlite          live database (one connection, this process)
 * <appsRoot>/<appId>/db.staged.sqlite   migration staging copy, promoted by `swap()`
 * <appsRoot>/<appId>/db.<epochMs>.bak   the previous live file, pruned after `bakRetentionMs`
 * ```
 *
 * **Journal mode is explicitly rollback (`PRAGMA journal_mode = DELETE`), and WAL
 * stays off.** Probe P10 measured why:
 *
 *  - Moumantai opens exactly one connection per database in one process, so WAL
 *    buys no concurrency here.
 *  - `drizzle({ connection })` already opens in `delete` mode; the pragma makes
 *    that a decision instead of a default that a dependency bump could flip.
 *  - A `-wal` sidecar that survives an unclean shutdown is *replayed* over a file
 *    that was swapped in underneath it, silently resurrecting the pre-swap
 *    database. `swap()` therefore removes stray sidecars after the rename even
 *    though rollback mode should never leave any.
 *
 * `swap()` closes first and renames once. P10 measured 0 retries in 60
 * close-then-rename cycles on Windows, and proved that `EBUSY`/`EPERM` there mean
 * a leaked handle rather than a transient lock — so a leaked handle fails loud as
 * {@link DatabaseBusyError} and is never retried.
 *
 * Migrations run on a COPY (`migrateCopy`), never on the live file: a failed
 * migration must leave the running generation exactly as it was.
 *
 * @module @moumantai/runtime/app-databases
 */
import { MoumantaiRuntimeError } from '../errors.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtDatabases: AppDatabases
  }
}

/** Seven days, the window a swapped-out database stays recoverable. */
const BAK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export const Config = z.object({
  /** Directory holding one subdirectory per app. */
  appsRoot: z.string(),
  /** How long a `.bak` survives `prune()`. */
  bakRetentionMs: z.number().int().nonnegative().default(BAK_RETENTION_MS),
})

type AppDatabasesConfig = z.infer<typeof Config>

/** Drizzle's schema bag, as `defineApp({ schema })` hands it over. */
export type AppSchema = Record<string, unknown>

/** How {@link AppDatabases.prune} picks and treats the `.bak` files it finds. */
export interface PruneBackupsOptions {
  /**
   * Age in milliseconds; a `.bak` stamped that long ago or longer goes.
   * Omitted, the configured `bakRetentionMs` applies — which is what the
   * retention default means and what a caller with no opinion wants.
   */
  olderThanMs?: number
  /** Count what would go, delete nothing. */
  dryRun?: boolean
  /**
   * The instant the age is measured from. The maintenance verbs pass their own
   * so one prune pass measures receipts and backups against ONE clock; omitted,
   * the service's own clock applies.
   */
  now?: number
}

/** What one {@link AppDatabases.prune} pass found. */
export interface PrunedBackups {
  /** The `.bak` paths removed — or, on a dry run, the ones that would be. */
  files: string[]
  /** Their total size in bytes, measured before the delete. */
  bytes: number
}

/**
 * A rename refused because a handle on the file is still open. Never transient:
 * P10 proved retrying does not clear it, so this is raised instead of a retry loop.
 */
export class DatabaseBusyError extends MoumantaiRuntimeError {
  readonly code = 'DB_BUSY'
  constructor(
    readonly appId: string,
    readonly file: string,
    cause: unknown,
  ) {
    super(`database file for "${appId}" is locked by another open handle: ${file}`, { cause })
    this.name = 'DatabaseBusyError'
  }
}

/** The staged migration copy does not exist, so there is nothing to promote. */
export class NoStagedDatabaseError extends MoumantaiRuntimeError {
  readonly code = 'DB_NO_STAGED'
  constructor(readonly appId: string) {
    super(`no staged database to swap in for "${appId}"`)
    this.name = 'NoStagedDatabaseError'
  }
}

interface OpenHandle {
  db: BetterSQLite3Database<AppSchema>
  client: SqliteClient
  path: string
}

/** The slice of better-sqlite3's `Database` this module uses. */
interface SqliteClient {
  close(): void
  pragma(source: string): unknown
}

const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])

function isBusy(err: unknown): boolean {
  return (
    typeof (err as { code?: unknown })?.code === 'string' &&
    BUSY_CODES.has((err as { code: string }).code)
  )
}

function rm(file: string): void {
  try {
    fs.rmSync(file, { force: true })
  } catch {
    /* a sidecar that is already gone is the desired state */
  }
}

/** Size of one file, or 0 when it vanished between the listing and the stat. */
function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

export class AppDatabases extends Service {
  static Config = Config

  private readonly handles = new Map<string, OpenHandle>()
  /** Set once this instance's dispose effect ran; it opens nothing after that. */
  private disposed = false
  private readonly config: AppDatabasesConfig
  private readonly now: () => number

  constructor(
    ctx: Context,
    config?: Partial<AppDatabasesConfig>,
    deps: { now?: () => number } = {},
  ) {
    super(ctx, 'mmtDatabases')
    this.config = { appsRoot: '', bakRetentionMs: BAK_RETENTION_MS, ...config }
    this.now = deps.now ?? Date.now
    ctx.effect(() => () => {
      this.disposed = true
      for (const appId of [...this.handles.keys()]) this.closeSync(appId)
    })
  }

  /** Directory holding one app's database files. */
  appDir(appId: string): string {
    return path.join(this.config.appsRoot, appId)
  }

  /** The live database file, whether or not it exists. */
  dbPath(appId: string): string {
    return path.join(this.appDir(appId), 'db.sqlite')
  }

  /** The migration staging copy, whether or not it exists. */
  stagedPath(appId: string): string {
    return path.join(this.appDir(appId), 'db.staged.sqlite')
  }

  /** Whether this app has a live database file on disk. */
  exists(appId: string): boolean {
    return fs.existsSync(this.dbPath(appId))
  }

  /**
   * Open the live database for reads and writes. **Never migrates** — the schema
   * on disk is whatever the last `create()`/`swap()` put there.
   *
   * @param appId - the app whose database to open.
   * @param schema - the Drizzle schema bag, so `db.query.<table>` resolves.
   * @returns the handle, or `undefined` when the app has no database file.
   */
  open(appId: string, schema?: AppSchema): BetterSQLite3Database<AppSchema> | undefined {
    const existing = this.handles.get(appId)
    if (existing) return existing.db
    if (!this.exists(appId)) return undefined
    return this.openAt(appId, this.dbPath(appId), schema).db
  }

  /**
   * Create the live database and bring it up to date with `migrationsDir`.
   * Idempotent: Drizzle records applied migrations, so re-running is a no-op.
   *
   * @param appId - the app whose database to create.
   * @param migrationsDir - the package's `drizzle/` directory, or `undefined` for a db-less app.
   * @param schema - the Drizzle schema bag.
   * @returns the open handle, or `undefined` when the app declares no migrations.
   */
  create(
    appId: string,
    migrationsDir?: string,
    schema?: AppSchema,
  ): BetterSQLite3Database<AppSchema> | undefined {
    if (!migrationsDir) return undefined
    this.closeSync(appId)
    const { db } = this.openAt(appId, this.dbPath(appId), schema)
    try {
      migrate(db, { migrationsFolder: migrationsDir })
    } catch (error) {
      // Callers pair `create` with `close`, and a throw skips their close.
      this.closeSync(appId)
      throw error
    }
    return db
  }

  /**
   * Copy the live database to the staging path and migrate the COPY. The live
   * file is byte-identical afterwards; only `swap()` replaces it.
   *
   * @param appId - the app being migrated.
   * @param migrationsDir - the NEW package's `drizzle/` directory.
   * @param schema - the NEW Drizzle schema bag.
   * @returns the staged file's path.
   */
  migrateCopy(appId: string, migrationsDir: string, schema?: AppSchema): string {
    this.closeSync(appId)
    const staged = this.stagedPath(appId)
    fs.mkdirSync(this.appDir(appId), { recursive: true })
    rm(staged)
    rm(`${staged}-wal`)
    rm(`${staged}-shm`)
    if (this.exists(appId)) fs.copyFileSync(this.dbPath(appId), staged)
    const db = drizzle({
      connection: staged,
      schema,
      casing: 'snake_case',
    }) as BetterSQLite3Database<AppSchema> & {
      $client?: SqliteClient
    }
    const client = db.$client
    try {
      client?.pragma('journal_mode = DELETE')
      migrate(db, { migrationsFolder: migrationsDir })
    } finally {
      client?.close()
    }
    return staged
  }

  /**
   * Replace `toId`'s live database with a snapshot of `fromId`'s — how a draft's
   * shadow database starts from the app it edits.
   *
   * `VACUUM INTO` rather than a file copy: it reads through SQLite, so the copy
   * is consistent even while the source is open and in use. It runs on the
   * source's OPEN handle when there is one, and that handle is never closed —
   * `migrateCopy` closes first because a swap follows, but a clone must not
   * break a warm app. With no open handle, a short-lived read-only connection
   * does the same and is closed again.
   *
   * @param fromId - the database to copy; `toId` is left without a file when
   *   this one has none.
   * @param toId - the id whose database the copy replaces.
   * @throws {DatabaseBusyError} when `toId` has an open handle: replacing a
   *   file under a live connection is the leak P10 forbids.
   */
  cloneInto(fromId: string, toId: string): void {
    if (fromId === toId) throw new Error(`cannot clone "${fromId}" into itself`)
    const target = this.dbPath(toId)
    if (this.handles.has(toId)) throw new DatabaseBusyError(toId, target, undefined)
    fs.mkdirSync(this.appDir(toId), { recursive: true })
    // `VACUUM INTO` refuses a target that already exists.
    rm(target)
    rm(`${target}-wal`)
    rm(`${target}-shm`)
    const open = this.handles.get(fromId)
    if (open) {
      open.db.run(sql`VACUUM INTO ${target}`)
      return
    }
    if (!this.exists(fromId)) return
    const reader = drizzle({ connection: { source: this.dbPath(fromId), readonly: true } })
    try {
      reader.run(sql`VACUUM INTO ${target}`)
    } finally {
      reader.$client.close()
    }
  }

  /**
   * Promote the staged copy: close the live handle, move the live file aside as
   * `db.<epochMs>.bak`, rename the copy into place, then remove any stray
   * sidecars a crash could have left beside the live path (P10 (e)).
   *
   * @param appId - the app whose database to replace.
   * @throws {NoStagedDatabaseError} when `migrateCopy()` did not run first.
   * @throws {DatabaseBusyError} when a leaked handle blocks the rename.
   */
  swap(appId: string): void {
    const staged = this.stagedPath(appId)
    if (!fs.existsSync(staged)) throw new NoStagedDatabaseError(appId)
    this.closeSync(appId)
    const live = this.dbPath(appId)
    const bak = path.join(this.appDir(appId), `db.${this.now()}.bak`)
    if (fs.existsSync(live)) {
      try {
        fs.renameSync(live, bak)
      } catch (err) {
        if (isBusy(err)) throw new DatabaseBusyError(appId, live, err)
        throw err
      }
    }
    try {
      fs.renameSync(staged, live)
    } catch (err) {
      if (isBusy(err)) throw new DatabaseBusyError(appId, live, err)
      throw err
    }
    rm(`${live}-wal`)
    rm(`${live}-shm`)
    rm(`${staged}-wal`)
    rm(`${staged}-shm`)
  }

  /**
   * Migrate a copy and promote it — the callback the activator's `update()` runs
   * when a new generation's `dbSchemaHash` differs from the live one.
   *
   * @param appId - the app being updated.
   * @param migrationsDir - the NEW package's `drizzle/` directory.
   * @param schema - the NEW Drizzle schema bag.
   */
  migrateCopyAndSwap(appId: string, migrationsDir: string, schema?: AppSchema): void {
    this.migrateCopy(appId, migrationsDir, schema)
    this.swap(appId)
  }

  /**
   * Delete `.bak` files older than the configured retention, or than an age
   * the caller states.
   *
   * The explicit age is what `moumantai db prune --older-than-days <N>` runs
   * on: nothing in the composition calls this on a timer, so the operator's
   * verb is the only thing that ever removes a backup, and it must be able to
   * pick its own cutoff rather than inherit the row's.
   *
   * @param appId - one app, or every app when omitted.
   * @param options - an explicit age and/or a dry run.
   * @returns the paths removed (or, on a dry run, the ones that would be) and
   *   their total size.
   */
  prune(appId?: string, options: PruneBackupsOptions = {}): PrunedBackups {
    const files: string[] = []
    let bytes = 0
    const cutoff = (options.now ?? this.now()) - (options.olderThanMs ?? this.config.bakRetentionMs)
    const dirs = appId ? [this.appDir(appId)] : this.listAppDirs()
    for (const dir of dirs) {
      let names: string[]
      try {
        names = fs.readdirSync(dir)
      } catch {
        continue
      }
      for (const name of names) {
        const match = /^db\.(\d+)\.bak$/.exec(name)
        if (!match) continue
        if (Number(match[1]) > cutoff) continue
        const file = path.join(dir, name)
        // Sized BEFORE the delete: a dry run and a real one must report the
        // same number, and after `rm` there is nothing left to stat.
        bytes += sizeOf(file)
        if (options.dryRun !== true) rm(file)
        files.push(file)
      }
    }
    return { files, bytes }
  }

  /**
   * Close one app's connection. Awaited by callers so a swap or dispose never
   * races an open handle.
   *
   * @param appId - the app whose connection to close.
   */
  async close(appId: string): Promise<void> {
    this.closeSync(appId)
  }

  /** Whether a connection is currently open (test and diagnostic surface). */
  isOpen(appId: string): boolean {
    return this.handles.has(appId)
  }

  /**
   * Hash the Drizzle migration journal — the identity of the SCHEMA, not of the
   * data. Writing rows never changes it; adding a migration always does.
   *
   * @param migrationsDir - the package's `drizzle/` directory.
   * @returns the sha256 of the journal entries, or `''` for a db-less app.
   */
  schemaHash(migrationsDir?: string): string {
    return schemaHashOf(migrationsDir)
  }

  private listAppDirs(): string[] {
    try {
      return fs
        .readdirSync(this.config.appsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(this.config.appsRoot, e.name))
    } catch {
      return []
    }
  }

  private openAt(appId: string, file: string, schema?: AppSchema): OpenHandle {
    // A plugin still holding this instance — an app row whose init resumes, or
    // reloads, while the tree unwinds — would otherwise get a connection after
    // the dispose effect closed the rest, and nothing would ever close it: the
    // leak that surfaced as `EBUSY` on the next removal of the file.
    if (this.disposed) throw new Error(`mmtDatabases is disposed; refusing to open "${appId}"`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const db = drizzle({
      connection: file,
      schema,
      casing: 'snake_case',
    }) as BetterSQLite3Database<AppSchema> & {
      $client?: SqliteClient
    }
    const client: SqliteClient = db.$client ?? { close: () => {}, pragma: () => undefined }
    // Rollback journal, explicitly: see the module header (P10).
    client.pragma('journal_mode = DELETE')
    const handle: OpenHandle = { db, client, path: file }
    this.handles.set(appId, handle)
    return handle
  }

  private closeSync(appId: string): void {
    const handle = this.handles.get(appId)
    if (!handle) return
    this.handles.delete(appId)
    try {
      handle.client.close()
    } catch {
      /* already closed */
    }
  }
}

/**
 * Hash a Drizzle migration journal without an open service — the installer reads
 * a candidate package's schema identity before anything is mounted.
 *
 * @param migrationsDir - the package's `drizzle/` directory.
 * @returns the sha256 of the journal entries, or `''` when there is no journal.
 */
export function schemaHashOf(migrationsDir?: string): string {
  if (!migrationsDir) return ''
  const journal = path.join(migrationsDir, 'meta', '_journal.json')
  if (!fs.existsSync(journal)) return ''
  let parsed: { entries?: Array<{ idx?: number; tag?: string; version?: string }> }
  try {
    parsed = JSON.parse(fs.readFileSync(journal, 'utf8')) as typeof parsed
  } catch {
    return ''
  }
  // `when` is a wall-clock stamp drizzle-kit writes at generation time; it is not
  // part of the schema, so re-generating the same migrations must not move the hash.
  const identity = (parsed.entries ?? []).map((e) => ({
    idx: e.idx,
    tag: e.tag,
    version: e.version,
  }))
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

export default AppDatabases
