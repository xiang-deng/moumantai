/**
 * Bringing a v1 Moumantai home forward.
 *
 * v1 kept everything under `~/.moumantai/` (or `$MOUMANTAI_HOME`), one directory
 * per installed app:
 *
 * ```text
 * <v1home>/apps/<appId>/db.sqlite     the app's Drizzle database
 * <v1home>/apps/<appId>/config.json   settings — a flat record, the app's zod `config` shape
 * <v1home>/apps/<appId>/context.json  agent-visible preferences — flat, the app's `context` shape
 * <v1home>/apps/<appId>/.env          SECRETS, one `APPID_FIELD=value` line per secret field
 * <v1home>/apps/<appId>/assets/       the upstream asset cache
 * <v1home>/apps/<appId>/cwd/          the SDK's synthetic working directory
 * <v1home>/platform.db                chat history, devices, face params
 * ```
 *
 * v2 splits the same data across two media: the database and the asset cache
 * stay files (`$DSH_HOME/moumantai/apps/<id>/`), while settings and context
 * become records in the storage domains, keyed by app id with the whole flat
 * object under `data`.
 *
 * Three deliberate omissions:
 *
 *  - **chat history is not imported.** `platform.db` holds conversations bound
 *    to v1 SDK sessions that no longer exist; v2's transcript lives in the DSH
 *    session store with a different shape and different ids. This is the clean
 *    break the plan decided on, not an unimplemented case.
 *  - **`cwd/` is not imported.** It was a synthetic directory for a coding agent
 *    that v2 does not run this way.
 *  - **secrets are not imported.** v1 wrote them to a per-app `.env`; v2 resolves
 *    them through `ctx.credentials` at activation, and silently copying a secret
 *    from a plaintext file into a different store is exactly the kind of move a
 *    user should make deliberately. The importer REPORTS the file so they can.
 *
 * Idempotent by construction: an app whose v2 database already exists is left
 * alone unless `force` is set, so re-running after fixing one app cannot destroy
 * the data the earlier run already brought over.
 *
 * @module @moumantai/runtime/import-v1
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Environment variable that overrode the v1 home. */
export const V1_HOME_ENV = 'MOUMANTAI_HOME'

/** What happened to one piece of an app's data. */
export type ImportAction =
  /** Brought over by this run. */
  | 'imported'
  /** Present in v1 and already present in v2, left untouched (no `force`). */
  | 'kept'
  /** Not present in the v1 home. */
  | 'absent'
  /** Would be imported; this was a dry run. */
  | 'planned'

/** One v1 app directory, as found on disk. */
export interface V1AppData {
  appId: string
  /** `<v1home>/apps/<appId>`. */
  root: string
  dbFile?: string
  configFile?: string
  contextFile?: string
  assetsDir?: string
  /** The per-app `.env`; reported, never imported. */
  envFile?: string
}

/** What one app's import did. */
export interface AppImportResult {
  appId: string
  database: ImportAction
  /** Bytes of the copied database, when one was copied. */
  databaseBytes?: number
  settings: ImportAction
  /** Number of settings keys carried over. */
  settingsKeys: number
  context: ImportAction
  /** Number of context keys carried over. */
  contextKeys: number
  assets: ImportAction
  /** Number of asset files copied. */
  assetFiles: number
  /** A v1 `.env` the user has to re-enter through `moumantai auth`/app settings. */
  secretsFile?: string
}

/** The whole run. */
export interface ImportReport {
  v1Home: string
  dryRun: boolean
  /** One row per app present in BOTH homes. */
  apps: AppImportResult[]
  /** v1 app ids with no v2 install record. */
  skipped: string[]
  /** v2 app ids with no v1 data. */
  absent: string[]
}

/**
 * A flat record store keyed by app id — the shape both the settings and the
 * context domain expose, narrowed to what the importer needs so this module
 * takes no dependency on the storage layer.
 */
export interface RecordStore {
  /** The stored object for one app, or `undefined`. */
  get(appId: string): Record<string, unknown> | undefined
  /** Replace one app's object. */
  put(appId: string, data: Record<string, unknown>): Promise<void>
}

/** Where the importer writes. */
export interface ImportTargets {
  /** `$DSH_HOME/moumantai/apps/<appId>` — the per-app data directory. */
  appDir(appId: string): string
  settings: RecordStore
  context: RecordStore
}

/** Inputs for {@link importV1}. */
export interface ImportV1Options {
  /** The v1 home to read. */
  v1Home: string
  /** App ids installed in v2 — only these are imported. */
  installed: readonly string[]
  targets: ImportTargets
  /** Report what would happen and write nothing. */
  dryRun?: boolean
  /** Overwrite v2 data that already exists. */
  force?: boolean
}

/**
 * Resolve the v1 home the way v1 did, minus the cwd walk.
 *
 * v1 also walked up from the working directory looking for a `.moumantai/`
 * directory. That is deliberately not reproduced: the importer takes the home as
 * an argument, and guessing from wherever the user happened to `cd` would make
 * "which data am I importing" depend on the shell's history.
 *
 * @param explicit - the path the user passed, if any.
 * @param env - the environment to read `MOUMANTAI_HOME` from.
 * @returns the absolute v1 home.
 */
export function resolveV1Home(
  explicit?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (explicit !== undefined && explicit.trim() !== '') return path.resolve(explicit.trim())
  const override = env[V1_HOME_ENV]
  if (override !== undefined && override.trim() !== '') return path.resolve(override.trim())
  return path.join(os.homedir(), '.moumantai')
}

/**
 * Every app directory in a v1 home, with the files each one actually has.
 *
 * @param v1Home - the v1 home.
 * @returns one entry per `apps/<appId>` directory, sorted by id.
 */
export function scanV1Home(v1Home: string): V1AppData[] {
  const appsRoot = path.join(v1Home, 'apps')
  let entries: string[]
  try {
    entries = fs.readdirSync(appsRoot)
  } catch {
    return []
  }
  const out: V1AppData[] = []
  for (const appId of entries.sort()) {
    const root = path.join(appsRoot, appId)
    if (!isDirectory(root)) continue
    const data: V1AppData = { appId, root }
    const db = path.join(root, 'db.sqlite')
    if (fs.existsSync(db)) data.dbFile = db
    const config = path.join(root, 'config.json')
    if (fs.existsSync(config)) data.configFile = config
    const context = path.join(root, 'context.json')
    if (fs.existsSync(context)) data.contextFile = context
    const assets = path.join(root, 'assets')
    if (isDirectory(assets)) data.assetsDir = assets
    const env = path.join(root, '.env')
    if (fs.existsSync(env)) data.envFile = env
    out.push(data)
  }
  return out
}

/**
 * Import one v1 home into the v2 stores.
 *
 * @param options - the v1 home, the v2 install list, the targets, and the flags.
 * @returns what happened, per app.
 */
export async function importV1(options: ImportV1Options): Promise<ImportReport> {
  const dryRun = options.dryRun === true
  const force = options.force === true
  const found = scanV1Home(options.v1Home)
  const installed = new Set(options.installed)
  const byId = new Map(found.map((app) => [app.appId, app]))

  const apps: AppImportResult[] = []
  for (const app of found) {
    if (!installed.has(app.appId)) continue
    apps.push(await importOne(app, options.targets, { dryRun, force }))
  }

  return {
    v1Home: options.v1Home,
    dryRun,
    apps,
    skipped: found.filter((app) => !installed.has(app.appId)).map((app) => app.appId),
    absent: [...installed].filter((appId) => !byId.has(appId)).sort(),
  }
}

async function importOne(
  app: V1AppData,
  targets: ImportTargets,
  flags: { dryRun: boolean; force: boolean },
): Promise<AppImportResult> {
  const destDir = targets.appDir(app.appId)
  const result: AppImportResult = {
    appId: app.appId,
    database: 'absent',
    settings: 'absent',
    settingsKeys: 0,
    context: 'absent',
    contextKeys: 0,
    assets: 'absent',
    assetFiles: 0,
    ...(app.envFile === undefined ? {} : { secretsFile: app.envFile }),
  }

  // --- database ------------------------------------------------------------
  if (app.dbFile !== undefined) {
    const dest = path.join(destDir, 'db.sqlite')
    if (fs.existsSync(dest) && !flags.force) {
      result.database = 'kept'
    } else if (flags.dryRun) {
      result.database = 'planned'
      result.databaseBytes = sizeOf(app.dbFile)
    } else {
      fs.mkdirSync(destDir, { recursive: true })
      fs.copyFileSync(app.dbFile, dest)
      // v1 ran in rollback journal mode too, but a `-wal`/`-shm` left by an
      // unclean shutdown would be replayed over the copy and resurrect
      // pre-copy state; v2 opens `DELETE` and expects no sidecars (P10).
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${app.dbFile}${suffix}`
        if (fs.existsSync(sidecar)) fs.copyFileSync(sidecar, `${dest}${suffix}`)
      }
      result.database = 'imported'
      result.databaseBytes = sizeOf(dest)
    }
  }

  // --- settings / context --------------------------------------------------
  const settings = readFlatJson(app.configFile)
  if (settings !== undefined) {
    const [action, count] = await putRecord(targets.settings, app.appId, settings, flags)
    result.settings = action
    result.settingsKeys = count
  }
  const context = readFlatJson(app.contextFile)
  if (context !== undefined) {
    const [action, count] = await putRecord(targets.context, app.appId, context, flags)
    result.context = action
    result.contextKeys = count
  }

  // --- assets --------------------------------------------------------------
  if (app.assetsDir !== undefined) {
    const dest = path.join(destDir, 'assets')
    const files = countFiles(app.assetsDir)
    if (fs.existsSync(dest) && !flags.force) {
      result.assets = 'kept'
      result.assetFiles = files
    } else if (flags.dryRun) {
      result.assets = 'planned'
      result.assetFiles = files
    } else {
      fs.mkdirSync(destDir, { recursive: true })
      fs.cpSync(app.assetsDir, dest, { recursive: true, force: true })
      result.assets = 'imported'
      result.assetFiles = files
    }
  }

  return result
}

async function putRecord(
  store: RecordStore,
  appId: string,
  data: Record<string, unknown>,
  flags: { dryRun: boolean; force: boolean },
): Promise<[ImportAction, number]> {
  const count = Object.keys(data).length
  const existing = store.get(appId)
  if (existing !== undefined && Object.keys(existing).length > 0 && !flags.force)
    return ['kept', count]
  if (flags.dryRun) return ['planned', count]
  await store.put(appId, data)
  return ['imported', count]
}

/** A v1 `config.json` / `context.json`: a flat object, or nothing usable. */
function readFlatJson(file: string | undefined): Record<string, unknown> | undefined {
  if (file === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

function countFiles(dir: string): number {
  let count = 0
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(current, entry.name))
      else count += 1
    }
  }
  try {
    walk(dir)
  } catch {
    return count
  }
  return count
}
