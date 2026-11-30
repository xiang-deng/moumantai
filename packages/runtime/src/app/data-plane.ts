import { Context, Service } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import path from 'node:path'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { loadSpec } from '@moumantai/app-tools'
import { FaceRegistry, registerFaces } from '../faces/face-loader.ts'
import { buildFacades, resolveSecrets } from '../capabilities/index.ts'
import type { AppCapabilities } from '../capabilities/index.ts'
import { AppActivationError, SdkRangeError } from '../errors.ts'
import type { ActiveApp } from '../types.ts'
import { AppRowConfig } from './config.ts'
import { createInflight } from './inflight.ts'
import { installedSdkVersion, sdkRangeAdmits } from './sdk-range.ts'
import type {} from '../events.ts'

/**
 * One app's open data plane, as a lazily mounted child fiber under its row.
 *
 * This is where the artifact is finally imported — never at boot, never by the
 * row, and never by the activator. `[Service.init]` runs only for constructor
 * plugins, which is why this is a class: everything below is async and the
 * fiber must not report ACTIVE until the db, domains, facades and face
 * registry are all open.
 *
 * The service key (`mmtApp.<appId>`) exists only because `Service` requires a
 * name. Nothing injects it: consumers reach the app through
 * `mmtActivator.peek()` / `lease()`, which hand out the `ActiveApp` this
 * fiber registers.
 */
export default class AppDataPlane extends Service {
  static inject = ['mmtActivator', 'mmtDatabases', 'credentials']
  static readonly Config = AppRowConfig

  private readonly inflight = createInflight()

  constructor(
    ctx: Context,
    private readonly config: AppRowConfig,
  ) {
    super(ctx, `mmtApp.${config.instance ?? config.appId}`)
  }

  /**
   * Keep a promise alive across disposal, so the db closes after it settles.
   * Published on {@link ActiveApp.track} — every caller reaches it that way.
   */
  track<T>(promise: Promise<T>): Promise<T> {
    return this.inflight.track(promise)
  }

  async [Service.init](): Promise<void> {
    const ctx = this.ctx
    const config = this.config
    const appId = config.appId
    // What this generation is keyed on: the app itself, or a draft preview of
    // it. Everything the instance owns (db, kv, assets, context writes, its
    // activator entry) follows `key`; what it borrows from the app it previews
    // (secrets, settings, context it has not written yet) stays on `appId`.
    const key = config.instance ?? appId

    // `loadSpec` takes the URL as-is (P11: content-hashed `file://`), so the
    // one canonical loader is also the only place an artifact is imported.
    const spec = await loadSpec(config.artifact)
    assertSdkRange(appId, config.sdk)

    // `open()` NEVER migrates — the installer created and migrated the file,
    // and an update migrates a COPY before swapping it in. An app that
    // declares no Drizzle schema has no database at all.
    const db = spec.schema ? openDatabase(ctx, key, spec.schema) : undefined

    const kvDomain = ctx.mmtActivator.kvDomain
    const settingsDomain = ctx.mmtActivator.settingsDomain
    const context = readContext(ctx, key, appId)
    const settings =
      (settingsDomain.table('records').get(appId)?.data as Record<string, unknown> | undefined) ??
      {}

    const secrets = await resolveSecrets(ctx, appId, spec.secrets ?? [], config.grants)
    const capabilities: AppCapabilities = buildFacades({
      appId: key,
      grants: config.grants,
      kvDomain,
      kvSchema: spec.kv,
      assetsRoot: path.join(ctx.mmtDatabases.appDir(key), 'assets'),
      secrets,
      secretsAppId: appId,
      ...(spec.upstream ? { upstream: spec.upstream } : {}),
    })

    const faceRegistry = new FaceRegistry()
    registerFaces(faceRegistry, spec.faces, {
      source: config.package,
      // Authoring guidance reaches the log the operator reads, not stdout.
      warn: (line) => ctx.logger.warn(line),
    })

    const generation = ctx.mmtActivator.generationOf(key)
    const app: ActiveApp = {
      appId: key,
      spec,
      fiber: ctx.fiber as Fiber,
      db,
      kv: capabilities.kv,
      settings,
      context,
      grants: config.grants,
      capabilities,
      artifactHash: config.artifactHash,
      generation,
      toolRegistry: new Map(spec.tools.map((t) => [t.name, t])),
      faceRegistry,
      refreshTasks: spec.refreshTasks ?? [],
      lastUsedAt: Date.now(),
      track: (promise) => this.inflight.track(promise),
      setContext: (field, value) => writeContext(ctx, key, appId, app, field, value),
    }

    ctx.effect(() => {
      const unregister = ctx.mmtActivator.registerActive(app)
      return async () => {
        // Emitted while the db is still open, so listeners can flush.
        ctx.emit('moumantai/app/disposing', { appId: key, generation })
        await this.inflight.settle()
        capabilities.dispose()
        // Awaited: a leaked sqlite handle is a hard EBUSY on the next swap
        // (P10), never a transient one.
        if (db) await ctx.mmtDatabases.close(key)
        unregister()
      }
    }, `mmtApp(${key})`)

    ctx.emit('moumantai/app/activated', { appId: key, generation })
  }
}

/**
 * An instance's context bag: its own row once it has written one, else the
 * app's — a preview starts from what the live app knows and never writes back.
 */
function readContext(ctx: Context, key: string, appId: string): Record<string, unknown> {
  const table = ctx.mmtActivator.contextDomain.table('records')
  return ((table.get(key) ?? table.get(appId))?.data as Record<string, unknown> | undefined) ?? {}
}

/**
 * The ONE writer for an app's LLM-visible context bag.
 *
 * Both the agent plane's `update_context` tool and a refresh worker's
 * `ctx.setContext` land here, through {@link ActiveApp.setContext}. Two
 * independent copies of this read-modify-write is how a plane ends up with a
 * live `app.context` that disagrees with its stored row.
 *
 * It deliberately does NOT invalidate faces: every caller already announces its
 * own work (`moumantai/tool/executed` after a tool, `onComplete` after a
 * refresh run), and reaching `mmtFaces` from here would make the data plane
 * inject the face runtime for a notification its callers already send.
 */
async function writeContext(
  ctx: Context,
  key: string,
  appId: string,
  app: ActiveApp,
  field: string,
  value: unknown,
): Promise<void> {
  const current = { ...readContext(ctx, key, appId) }
  current[field] = value
  await ctx.mmtActivator.contextDomain.table('records').put(key, { data: current })
  app.context = current
}

/**
 * An app that declares a schema must already have a database file: the
 * installer creates and migrates it (T4.7 step 5). Reaching this with no file
 * means the row outlived its data, which is a repair case, not something to
 * paper over by migrating here.
 */
function openDatabase(
  ctx: Context,
  appId: string,
  schema: Record<string, unknown>,
): BetterSQLite3Database {
  const db = ctx.mmtDatabases.open(appId, schema)
  if (!db) throw new AppActivationError(appId, 'declares a schema but has no database file')
  return db as unknown as BetterSQLite3Database
}

function assertSdkRange(appId: string, range: string): void {
  const installed = installedSdkVersion()
  if (!installed || !range) return
  if (sdkRangeAdmits(range, installed)) return
  throw new SdkRangeError(appId, range, installed)
}
