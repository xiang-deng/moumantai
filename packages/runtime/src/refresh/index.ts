import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import type { ActiveApp } from '../types.ts'
import { paramsKeyOf, RefreshScheduler, type RefreshWorkerSpec } from './scheduler.ts'
import { appIo } from './app-io.ts'
import type {} from '../events.ts'

export { parseEvery, paramsKeyOf, RefreshScheduler } from './scheduler.ts'
export type { RefreshSchedulerDeps, RefreshWorkerSpec } from './scheduler.ts'
export { appIo, type AppIoBase } from './app-io.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtRefresh: RefreshRuntime
  }
}

/**
 * Server-driven data refresh: the path that keeps an app's cache warm without
 * the LLM in the loop.
 *
 * Two kinds of work, one scheduler per app:
 *   - **app-level tasks** from `defineRefreshTask`, gated on "any face of this
 *     app is mounted";
 *   - **face-bound workers** from `defineFace({ refresh })`, one per
 *     (face, params) a device is actually viewing — a phone and a watch on the
 *     same `game(id=X)` share one worker, and two devices on different params
 *     get one each.
 *
 * The lifecycle is entirely event-driven: `activated` starts, `disposing` and
 * `removed` stop, `updating` is the awaited drain, and `view/changed`
 * reconciles the face-bound set.
 */
export class RefreshRuntime extends Service {
  static inject = ['mmtActivator', 'mmtFaces', 'timer']

  private schedulers = new Map<string, RefreshScheduler>()
  private stalenessOff = new Map<string, () => void>()

  constructor(ctx: Context) {
    super(ctx, 'mmtRefresh')

    ctx.on('moumantai/app/activated', ({ appId }) => {
      const app = ctx.mmtActivator.peek(appId)
      if (app) this.startApp(app)
    })

    ctx.on('moumantai/app/disposing', ({ appId }) => this.stopApp(appId))
    ctx.on('moumantai/app/removed', ({ appId }) => this.stopApp(appId))

    // Awaited drain: an update must not dispose the database under a run that
    // is mid-write. `parallel`, so every listener drains concurrently.
    ctx.on('moumantai/app/updating', async ({ appId }) => {
      await this.schedulers.get(appId)?.drain()
    })

    ctx.on('moumantai/view/changed', ({ scope }) => {
      const appId = scope.startsWith('app:') ? scope.slice(4) : scope
      const app = ctx.mmtActivator.peek(appId)
      if (app) this.reconcileFaceWorkers(app)
    })

    ctx.effect(
      () => async () => {
        // Drain, not stop. This disposer is the row going away, and cordis
        // awaits an async one, so there is no excuse for abandoning a run
        // mid-write against an app's sqlite handle — which is exactly what
        // `stop()` alone did. The `moumantai/app/updating` listener above
        // already drains for an update; the two teardown paths should not
        // differ in whether they wait.
        const schedulers = [...this.schedulers.values()]
        for (const appId of [...this.schedulers.keys()]) this.stopApp(appId)
        await Promise.all(schedulers.map((scheduler) => scheduler.drain()))
      },
      'mmtRefresh',
    )
  }

  /** The scheduler for an app, for tests and diagnostics. */
  scheduler(appId: string): RefreshScheduler | undefined {
    return this.schedulers.get(appId)
  }

  /** Stop future ticks and wait for in-flight runs. */
  async drain(appId: string): Promise<void> {
    await this.schedulers.get(appId)?.drain()
  }

  private startApp(app: ActiveApp): void {
    this.stopApp(app.appId)
    const faceBound = app.faceRegistry.list().filter((f) => f.refresh)
    if (app.refreshTasks.length === 0 && faceBound.length === 0) return

    const scheduler = new RefreshScheduler({
      schedule: (cb, ms) => this.ctx.timeout(cb, ms),
      shouldTick: (spec) => this.shouldTick(app.appId, spec),
      onComplete: () => this.ctx.mmtFaces.invalidate(app.appId),
      hold: () => this.ctx.mmtActivator.hold(app.appId),
      track: (promise) => app.track(promise),
    })
    this.schedulers.set(app.appId, scheduler)

    for (const task of app.refreshTasks) {
      scheduler.add({
        id: task.id,
        every: task.every,
        warmup: task.warmup,
        mountedOnly: task.mountedOnly,
        run: task.run,
        context: () => appIo(this.ctx, app),
      })
    }

    this.stalenessOff.set(
      app.appId,
      this.ctx.mmtFaces.registerStalenessSource(app.appId, {
        task: (taskId) =>
          scheduler.getStaleness(taskId) ?? {
            fetchedAt: null,
            isFailing: false,
            lastError: null,
            refresh: () => scheduler.invoke(taskId),
          },
        face: (faceId, params) => scheduler.getStaleness(faceWorkerId(faceId, params)),
      }),
    )

    scheduler.start()
    this.reconcileFaceWorkers(app)
  }

  /**
   * Unregister an app's scheduler and cancel its ticks.
   *
   * Deliberately synchronous: its callers are `moumantai/app/disposing` and
   * `moumantai/app/removed`, which are plain emits with nobody to await them,
   * and `startApp`, which must have the old scheduler out of the map before it
   * puts the new one in. An in-flight run is not abandoned by that — every run
   * is wrapped in `ActiveApp.track`, so the data plane holds the app's sqlite
   * handle open until it settles. Callers that CAN wait (the row disposer, the
   * `updating` listener) drain instead.
   */
  private stopApp(appId: string): void {
    this.stalenessOff.get(appId)?.()
    this.stalenessOff.delete(appId)
    const scheduler = this.schedulers.get(appId)
    if (!scheduler) return
    scheduler.stop()
    this.schedulers.delete(appId)
  }

  /**
   * Bring the face-bound worker set in line with what devices are viewing:
   * spawn for newly mounted (face, params) pairs, stop workers nobody watches.
   */
  private reconcileFaceWorkers(app: ActiveApp): void {
    const scheduler = this.schedulers.get(app.appId)
    if (!scheduler) return

    const desired = new Map<string, { faceId: string; params: Record<string, unknown> }>()
    for (const mount of this.ctx.mmtFaces.mountedEntries(app.appId)) {
      const faceIds = mount.faceId ? [mount.faceId] : app.faceRegistry.list().map((f) => f.id)
      for (const faceId of faceIds) {
        const face = app.faceRegistry.get(faceId)
        if (!face?.refresh) continue
        const params = face.params
          ? this.ctx.mmtFaces.getParams(mount.deviceId, app.appId, faceId)
          : {}
        desired.set(faceWorkerId(faceId, params), { faceId, params })
      }
    }

    for (const [id, info] of desired) {
      const face = app.faceRegistry.get(info.faceId)
      if (!face?.refresh) continue
      scheduler.add({
        id,
        every: face.refresh.every,
        warmup: face.refresh.warmup ?? true,
        // Face-bound work is intrinsically mounted-only.
        mountedOnly: true,
        faceId: info.faceId,
        params: info.params,
        run: face.refresh.run,
        context: () => appIo(this.ctx, app),
      })
    }

    for (const id of scheduler.ids()) {
      if (!id.includes(':')) continue
      if (!desired.has(id)) scheduler.remove(id)
    }
  }

  private shouldTick(appId: string, spec: RefreshWorkerSpec): boolean {
    if (!spec.mountedOnly) return true
    const mounted = this.ctx.mmtFaces.mountedFaceIds(appId)
    // App-level: any face of this app being watched is reason enough.
    const faceId = spec.faceId
    if (faceId === undefined) return mounted.size > 0
    if (!mounted.has(faceId)) return false
    // Face-bound: a mount must still match this worker's PARAMS, not just its
    // face id — two devices on different filters are two different workers.
    return this.ctx.mmtFaces.mountedEntries(appId).some((mount) => {
      if (mount.faceId !== undefined && mount.faceId !== faceId) return false
      return (
        faceWorkerId(faceId, this.ctx.mmtFaces.getParams(mount.deviceId, appId, faceId)) === spec.id
      )
    })
  }
}

/** `<faceId>:<paramsKey>` — the `:` is what marks a worker as face-bound. */
function faceWorkerId(faceId: string, params: Record<string, unknown>): string {
  return `${faceId}:${paramsKeyOf(params)}`
}

export default RefreshRuntime
