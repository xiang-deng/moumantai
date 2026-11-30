import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import type { Fiber } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { appIdToScope, scopeToAppId } from '@moumantai/protocol'
import { appContextDomain, appKvDomain, appSettingsDomain } from '../domains/index.ts'
import { AppActivationError, AppNotInstalledError, AppUpdatingError } from '../errors.ts'
import type { AppRowConfig } from '../app/config.ts'
import { buildOf, pinnedBuildOf } from '../app/config.ts'
import type { ActiveApp, Lease, LeaseKind } from '../types.ts'
import type {} from '../events.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtActivator: AppActivator
  }
}

/**
 * How an app row brings its data plane up. Supplied by the row plugin, which
 * owns the child fiber; the activator never imports an artifact itself.
 */
export interface AppRowHandle {
  config: AppRowConfig
  /** `ctx.plugin(AppDataPlane, config)` on the ROW's context. */
  mount(): Fiber
}

const CONFIG_DEFAULTS = { maxWarmApps: 16, appIdleMs: 600_000 }

export const Config = z
  .object({
    /** Data planes kept open at once; the coldest unleased one is evicted. */
    maxWarmApps: z.number().int().positive().default(CONFIG_DEFAULTS.maxWarmApps),
    /** Idle time after which an unleased data plane is disposed. */
    appIdleMs: z.number().int().positive().default(CONFIG_DEFAULTS.appIdleMs),
  })
  .default(CONFIG_DEFAULTS)

export type AppActivatorConfig = z.infer<typeof Config>

export const name = 'mmt-activator'
export const inject = ['mmtDirectory', 'mmtDatabases', 'storageDomain', 'timer']

interface RowRecord {
  appId: string
  handle: AppRowHandle
  fiber?: Fiber
  app?: ActiveApp
  mounting?: Promise<ActiveApp>
}

/**
 * Row facts that must OUTLIVE a row restart. A restart runs the row's
 * disposers before its `apply` (P11), so anything kept on {@link RowRecord}
 * is gone by the time the new registration lands — including the previous
 * config the generation bump is computed from.
 */
interface RowMeta {
  /** Bumped on every `registerRow` — how `update()` sees the row come back. */
  seq: number
  config: AppRowConfig
}

interface LeaseCounts {
  view: number
  chat: number
  delegate: number
}

const HOME_APP_ID = 'home'
const VIEW_DRAIN_MS = 5_000
/** How long a dispose waits for background work to release its hold. */
const HOLD_DRAIN_MS = 5_000
const ROW_RETURN_MS = 15_000

/**
 * Residency policy for mini-app data planes.
 *
 * Rows are cheap and always registered; data planes are expensive and mounted
 * on the first lease. A lease is a refcount, not a mutex: two `chat` leases
 * and one release keep the app warm. Only `update()` is exclusive — it is the
 * one operation that swaps the code under everyone's feet, so it drains
 * `view` leases, refuses new ones, and makes `chat`/`delegate` wait rather
 * than fail (a user's message must survive a background reinstall).
 */
export class AppActivator extends Service {
  readonly homeAppId = HOME_APP_ID
  readonly kvDomain: Domain<typeof appKvDomain>
  readonly contextDomain: Domain<typeof appContextDomain>
  readonly settingsDomain: Domain<typeof appSettingsDomain>

  private rows = new Map<string, RowRecord>()
  private rowMeta = new Map<string, RowMeta>()
  private active = new Map<string, ActiveApp>()
  private pinned = new Set<string>()
  private leases = new Map<string, LeaseCounts>()
  private holds = new Map<string, number>()
  /** appId -> build hash of its row config; see `buildOf`. */
  private builds = new Map<string, number>()
  private updating = new Map<string, Promise<void>>()
  private viewDrained = new Map<string, Array<() => void>>()
  private holdDrained = new Map<string, Array<() => void>>()
  private rowReturn = new Map<string, Array<() => void>>()
  private readonly config: AppActivatorConfig

  constructor(
    ctx: Context,
    config: AppActivatorConfig,
    domains: {
      kv: Domain<typeof appKvDomain>
      context: Domain<typeof appContextDomain>
      settings: Domain<typeof appSettingsDomain>
    },
  ) {
    super(ctx, 'mmtActivator')
    this.config = config
    this.kvDomain = domains.kv
    this.contextDomain = domains.context
    this.settingsDomain = domains.settings

    ctx.effect(
      () => ctx.interval(() => this.sweepIdle(), Math.min(this.config.appIdleMs, 30_000)),
      'mmtActivator:sweep',
    )
  }

  /**
   * Dispose every data plane this activator mounted.
   *
   * Called from ONE composite disposer in `apply`, not from an effect of its
   * own, and the order is the whole point: two independent disposers unwind in
   * reverse registration order, so the domains (registered last, as `apply`'s
   * return) closed BEFORE the data planes that read them. An app whose
   * `[Service.init]` had opened the kv domain then tore down against a closed
   * handle. One disposer means one order, stated here.
   */
  async disposeAll(): Promise<void> {
    await Promise.allSettled([...this.rows.values()].map((row) => this.disposeRow(row)))
    this.active.clear()
  }

  // -------------------------------------------------------------------------
  // Row registry — written by `@moumantai/runtime/app` rows
  // -------------------------------------------------------------------------

  /**
   * Register an installed app's row. Returns the disposer the row hands to
   * `ctx.effect`, so a row restart (config change) or removal takes the
   * registration with it.
   */
  registerRow(appId: string, handle: AppRowHandle): () => void {
    const previous = this.rowMeta.get(appId)
    const record: RowRecord = { appId, handle }
    this.rowMeta.set(appId, { seq: (previous?.seq ?? 0) + 1, config: handle.config })
    // The build tracks the app's CODE, not its residency: evict-and-remount
    // must not look like an update to faces or chat. Deriving it from the row
    // config gets that for free — a remount hashes the same config to the same
    // value — where the old counter needed a `sameConfig` comparison and two
    // separate bump sites to fake it.
    this.builds.set(appId, buildOf(handle.config))
    this.rows.set(appId, record)
    // An `update()` in flight is waiting for exactly this: the restarted row's
    // new registration.
    for (const waiter of [...(this.rowReturn.get(appId) ?? [])]) waiter()
    return () => {
      if (this.rows.get(appId) !== record) return
      this.rows.delete(appId)
      // The child fiber is an effect of the row's own fiber, so Cordis is
      // already tearing it down; just drop our handles on it.
      record.fiber = undefined
      record.app = undefined
      record.mounting = undefined
    }
  }

  /** Called by the data plane once it is fully open. */
  registerActive(app: ActiveApp): () => void {
    this.active.set(app.appId, app)
    const row = this.rows.get(app.appId)
    if (row) row.app = app
    return () => {
      if (this.active.get(app.appId) === app) this.active.delete(app.appId)
      const current = this.rows.get(app.appId)
      if (current?.app === app) current.app = undefined
    }
  }

  /**
   * Register an app that has no row and is never evicted (Home). The plugin
   * that owns it mounts it on its own context and hands the handle here.
   */
  registerPinned(app: ActiveApp): () => void {
    this.pinned.add(app.appId)
    if (!this.builds.has(app.appId)) this.builds.set(app.appId, pinnedBuildOf(app.appId))
    const off = this.registerActive(app)
    return () => {
      this.pinned.delete(app.appId)
      off()
    }
  }

  /**
   * Which build of an app is mounted — the wire's `app_build`.
   *
   * `0` before anything registers, which is also the wire's "no claim": an app
   * with no row has no code for a screen to be stale against.
   */
  generationOf(appId: string): number {
    return this.builds.get(appId) ?? 0
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** The open data plane, or `undefined`. Never mounts. */
  peek(appId: string): ActiveApp | undefined {
    return this.active.get(normalize(appId))
  }

  listWarm(): ActiveApp[] {
    return [...this.active.values()]
  }

  isInstalled(appId: string): boolean {
    const id = normalize(appId)
    return this.rows.has(id) || this.pinned.has(id)
  }

  /**
   * Mark an app busy without taking a lease: background work (a refresh run)
   * that must not be evicted mid-flight, but that must not keep the app warm
   * on its own either. Returns the release.
   */
  hold(appId: string): () => void {
    const id = normalize(appId)
    this.holds.set(id, (this.holds.get(id) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (this.holds.get(id) ?? 1) - 1
      if (next <= 0) {
        this.holds.delete(id)
        this.notifyHoldsDrained(id)
      } else this.holds.set(id, next)
    }
  }

  /**
   * Wait for background work to let go of an app, bounded.
   *
   * `busy()` keeps eviction off a held app, but `update()` and shutdown call
   * `disposeRow` directly, and a hold is exactly the claim "there is a refresh
   * run mid-write against this database". Disposing under it closes the sqlite
   * handle while the run is still writing, and the next artifact swap fails
   * `EBUSY` (P10) — the failure lands on the install, far from its cause.
   *
   * Bounded, because a worker that never releases must not make an app
   * un-updatable and un-shutdownable: after the wait the dispose proceeds and
   * the data plane's own `track`/`settle` pair is the second line of defence.
   */
  private holdsDrained(appId: string): Promise<void> {
    if (!this.holds.has(appId)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const waiters = this.holdDrained.get(appId) ?? []
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolve()
      }
      const cancel = this.ctx.timeout(finish, HOLD_DRAIN_MS)
      waiters.push(() => {
        cancel()
        finish()
      })
      this.holdDrained.set(appId, waiters)
    })
  }

  private notifyHoldsDrained(appId: string): void {
    const waiters = this.holdDrained.get(appId)
    if (!waiters) return
    this.holdDrained.delete(appId)
    for (const w of waiters) w()
  }

  // -------------------------------------------------------------------------
  // Leases
  // -------------------------------------------------------------------------

  /**
   * Hold an app open. The first lease mounts its data plane and awaits the
   * CHILD fiber (awaiting the row's fiber would return before an async
   * `[Service.init]` finished — P11's test-authoring trap), so `lease.app` is
   * fully open when this resolves.
   */
  async lease(appId: string, kind: LeaseKind): Promise<Lease> {
    const id = normalize(appId)
    const inFlight = this.updating.get(id)
    if (inFlight) {
      if (kind === 'view') throw new AppUpdatingError(id)
      await inFlight
    }

    const app = await this.ensureActive(id)
    const counts = this.leases.get(id) ?? { view: 0, chat: 0, delegate: 0 }
    counts[kind] += 1
    this.leases.set(id, counts)
    app.lastUsedAt = Date.now()

    let held = true
    return {
      appId: id,
      scope: appIdToScope(id),
      kind,
      app,
      release: () => {
        if (!held) return
        held = false
        const current = this.leases.get(id)
        if (!current) return
        current[kind] = Math.max(0, current[kind] - 1)
        const app = this.active.get(id)
        if (app) app.lastUsedAt = Date.now()
        if (current.view === 0) this.notifyViewDrained(id)
        if (current.view + current.chat + current.delegate === 0) this.leases.delete(id)
      },
    }
  }

  private async ensureActive(appId: string): Promise<ActiveApp> {
    const existing = this.active.get(appId)
    if (existing) {
      existing.lastUsedAt = Date.now()
      return existing
    }
    if (this.pinned.has(appId)) {
      // Pinned apps are mounted by their own plugin; if it is not up yet the
      // caller is early, not wrong about the app existing.
      throw new AppActivationError(appId, 'pinned app is not mounted yet')
    }
    const row = this.rows.get(appId)
    if (!row) throw new AppNotInstalledError(appId)
    if (row.mounting) return row.mounting

    const mounting = this.mount(row).finally(() => {
      row.mounting = undefined
    })
    row.mounting = mounting
    return mounting
  }

  private async mount(row: RowRecord): Promise<ActiveApp> {
    await this.evictIfNeeded(row.appId)
    const fiber = row.handle.mount()
    row.fiber = fiber
    try {
      await fiber.await()
    } catch (err) {
      row.fiber = undefined
      await fiber.dispose().catch(() => {})
      throw new AppActivationError(row.appId, err instanceof Error ? err.message : String(err))
    }
    const app = this.active.get(row.appId)
    if (!app) {
      row.fiber = undefined
      await fiber.dispose().catch(() => {})
      throw new AppActivationError(
        row.appId,
        `data-plane fiber settled in state ${fiber.state} without registering (missing service?)`,
      )
    }
    app.lastUsedAt = Date.now()
    return app
  }

  // -------------------------------------------------------------------------
  // Update
  // -------------------------------------------------------------------------

  /**
   * Swap an app's code. Exclusive per app.
   *
   * `apply` is the installer's callback: it migrates the database copy when
   * `dbSchemaHash` changed and updates the loader row, whose restart re-runs
   * the row's `apply` and re-registers here. This method resolves once that
   * new registration has landed, so the caller can rely on the next lease
   * mounting the new artifact.
   */
  async update(appId: string, next: AppRowConfig, apply: () => Promise<void>): Promise<void> {
    const id = normalize(appId)
    // Serialize: a second update waits for the first rather than interleaving.
    while (this.updating.has(id)) await this.updating.get(id)

    let settle!: () => void
    const gate = new Promise<void>((resolve) => {
      settle = resolve
    })
    this.updating.set(id, gate)
    try {
      const row = this.rows.get(id)
      if (!row) throw new AppNotInstalledError(id)
      const previousGeneration = this.generationOf(id)
      const previousSeq = this.rowMeta.get(id)?.seq ?? 0

      // Awaited drain: agent turns cancel, queued taps answer `busy`, refresh
      // workers finish. `parallel`, never `serial` — `serial` bails early.
      await this.ctx.parallel('moumantai/app/updating', {
        appId: id,
        generation: previousGeneration,
      })
      await this.drainViewLeases(id)
      await this.disposeRow(row)

      await apply()
      await this.waitForRow(id, previousSeq, next)

      // No forced bump any more. The build IS the config hash, so an update
      // that produced byte-identical code reports the same build — which is
      // the truth, and stops a re-install of an unchanged source from
      // invalidating every screen for nothing.
      this.ctx.emit('moumantai/app/updated', {
        appId: id,
        generation: this.generationOf(id),
        previousGeneration,
      })
    } finally {
      this.updating.delete(id)
      settle()
    }
  }

  private async disposeRow(row: RowRecord): Promise<void> {
    const fiber = row.fiber
    row.fiber = undefined
    row.mounting = undefined
    if (!fiber) return
    await this.holdsDrained(row.appId)
    await fiber.dispose()
  }

  private drainViewLeases(appId: string): Promise<void> {
    if ((this.leases.get(appId)?.view ?? 0) === 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const waiters = this.viewDrained.get(appId) ?? []
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolve()
      }
      // Bounded: a device that never releases must not block a reinstall.
      const cancel = this.ctx.timeout(finish, VIEW_DRAIN_MS)
      waiters.push(() => {
        cancel()
        finish()
      })
      this.viewDrained.set(appId, waiters)
    })
  }

  private notifyViewDrained(appId: string): void {
    const waiters = this.viewDrained.get(appId)
    if (!waiters) return
    this.viewDrained.delete(appId)
    for (const w of waiters) w()
  }

  /**
   * Wait for the restarted row to re-register.
   *
   * Event-driven, not polled. The 10 ms poll it replaces was wrong in both
   * directions: it added up to a tick of latency to every single update for no
   * reason, and — worse — it made the SUCCESS condition depend on the wall
   * clock, so on a loaded machine a row that came back promptly could still be
   * read late. `registerRow` now resolves the waiter directly, and the timeout
   * is the only thing left on a timer.
   */
  private waitForRow(appId: string, previousSeq: number, next: AppRowConfig): Promise<void> {
    // Either the row already came back, or `apply` was a loader no-op because
    // the config was deep-equal (P11) — in which case the registration we
    // already hold IS the new one.
    if (this.rowReturned(appId, previousSeq, next)) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const waiters = this.rowReturn.get(appId) ?? []
      let done = false
      const cancel = this.ctx.timeout(() => {
        if (done) return
        done = true
        this.dropRowWaiter(appId, waiter)
        reject(new AppActivationError(appId, `row did not re-register within ${ROW_RETURN_MS}ms`))
      }, ROW_RETURN_MS)
      const waiter = (): void => {
        if (done) return
        if (!this.rowReturned(appId, previousSeq, next)) return
        done = true
        cancel()
        this.dropRowWaiter(appId, waiter)
        resolve()
      }
      waiters.push(waiter)
      this.rowReturn.set(appId, waiters)
    })
  }

  /** Whether the row registration `update()` is waiting for has landed. */
  private rowReturned(appId: string, previousSeq: number, next: AppRowConfig): boolean {
    const meta = this.rowMeta.get(appId)
    return meta !== undefined && (meta.seq > previousSeq || sameConfig(meta.config, next))
  }

  private dropRowWaiter(appId: string, waiter: () => void): void {
    const waiters = this.rowReturn.get(appId)
    if (!waiters) return
    const at = waiters.indexOf(waiter)
    if (at >= 0) waiters.splice(at, 1)
    if (waiters.length === 0) this.rowReturn.delete(appId)
  }

  // -------------------------------------------------------------------------
  // Eviction
  // -------------------------------------------------------------------------

  private busy(appId: string): boolean {
    if (this.pinned.has(appId)) return true
    if (this.holds.has(appId)) return true
    const counts = this.leases.get(appId)
    return !!counts && counts.view + counts.chat + counts.delegate > 0
  }

  private async evictIfNeeded(incoming: string): Promise<void> {
    while (this.active.size >= this.config.maxWarmApps) {
      const candidate = [...this.active.values()]
        .filter((a) => a.appId !== incoming && !this.busy(a.appId))
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0]
      if (!candidate) return
      await this.evict(candidate.appId)
    }
  }

  private sweepIdle(): void {
    const now = Date.now()
    for (const app of [...this.active.values()]) {
      if (this.busy(app.appId)) continue
      if (now - app.lastUsedAt < this.config.appIdleMs) continue
      void this.evict(app.appId).catch((err) => this.ctx.logger.error(err))
    }
  }

  private async evict(appId: string): Promise<void> {
    const row = this.rows.get(appId)
    if (row?.fiber) {
      await this.disposeRow(row)
      return
    }
    const app = this.active.get(appId)
    if (row) {
      row.fiber = undefined
      row.mounting = undefined
    }
    if (app) await app.fiber.dispose()
    this.active.delete(appId)
  }
}

/** Accepts a wire app id or a legacy `app:<id>` scope string. */
function normalize(appIdOrScope: string): string {
  return scopeToAppId(appIdOrScope) ?? appIdOrScope
}

function sameConfig(a: AppRowConfig, b: AppRowConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * `Partial` for the caller's sake: Cordis validates through {@link Config}
 * first, so `config` is already complete by the time this runs — but a
 * programmatic `ctx.plugin(activator, { maxWarmApps: 1 })` should not have to
 * restate every default to typecheck.
 */
export async function apply(ctx: Context, config: Partial<AppActivatorConfig> = {}) {
  const kv = await ctx.storageDomain.open(appKvDomain)
  const context = await ctx.storageDomain.open(appContextDomain)
  const settings = await ctx.storageDomain.open(appSettingsDomain)
  const activator = new AppActivator(
    ctx,
    { ...CONFIG_DEFAULTS, ...config },
    { kv, context, settings },
  )
  // One disposer, one order: data planes first (they read these domains and
  // hold sqlite handles), domains second.
  return async () => {
    await activator.disposeAll()
    await kv.close()
    await context.close()
    await settings.close()
  }
}
