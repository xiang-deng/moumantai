import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import { scopeToAppId } from '@moumantai/protocol'
import { SizeClass } from '@moumantai/protocol/generated/moumantai/v1'
import type { Action, ComponentDef, DeviceClass } from '@moumantai/protocol/generated/moumantai/v1'
import { coerceUiArgsOrError } from '@moumantai/app'
import { canonicalKey } from '@moumantai/app-tools'
import type { FaceDefinition, StalenessRecord } from '@moumantai/app'
import type { ActiveApp } from '../types.ts'
import type { ControlDomainHandle } from '../control-store.ts'
import { FaceParamsInvalidError } from '../errors.ts'
import type { FaceRegistry } from './face-loader.ts'
import { filterComponentsForDevice } from './device-filter.ts'
import { sanitizeFaceData } from './json-data.ts'
import type {} from '../events.ts'

export { filterComponentsForDevice, componentTypeOf, COMPONENT_SUPPORT } from './device-filter.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtFaces: FaceRuntime
  }
}

export interface FaceStamp {
  epoch: bigint
  generation: bigint
  revision: bigint
}

/** One face resolved for one params bag. Device-independent by construction. */
export interface ResolvedFace {
  appId: string
  faceId: string
  label: string
  position: number
  /** Default-variant components; the shell selects the size variant. */
  components: ComponentDef[]
  data: Record<string, unknown>
  params: Record<string, unknown>
  stamp: FaceStamp
}

/** What a single device is currently looking at. */
export interface FaceMount {
  deviceId: string
  appId: string
  /** Absent when the device mounted the whole scope rather than one face. */
  faceId?: string
}

/** Freshness of the refresh workers behind a face, supplied by `mmtRefresh`. */
export interface FaceStalenessSource {
  task(taskId: string): StalenessRecord
  face(faceId: string, params: Record<string, unknown>): StalenessRecord | null
}

const PARAMS_TABLE = 'face_state'

/**
 * Face residency and resolution.
 *
 * Two rules shape everything here:
 *
 * 1. **Resolve once per (app, face, params).** Device differences are the
 *    size-class variant and the component filter, both of which are applied at
 *    fan-out in the shell — never by re-running a resolver. A face with no
 *    declared `params` therefore resolves exactly once for every device.
 * 2. **Only mounted faces cost anything.** Nobody's resolver runs because a
 *    tool wrote a row nobody is looking at.
 */
export class FaceRuntime extends Service {
  static inject = ['mmtActivator', 'mmtControlStore', 'timer']

  private apps = new Map<string, ActiveApp>()
  private mounts = new Map<string, FaceMount>()
  private resolutions = new Map<string, ResolvedFace>()
  private staleness = new Map<string, FaceStalenessSource>()
  private revisions = new Map<string, number>()
  private pending = new Map<string, Set<string> | null>()
  private flushScheduled = false
  private cancelFlush: (() => void) | undefined
  private readonly epoch = Date.now()
  private control: ControlDomainHandle

  constructor(ctx: Context) {
    super(ctx, 'mmtFaces')
    this.control = ctx.mmtControlStore.domain
    ctx.effect(
      () => () => {
        this.cancelFlush?.()
        this.cancelFlush = undefined
        this.pending.clear()
      },
      'mmtFaces:flush',
    )

    ctx.on('moumantai/app/activated', ({ appId }) => {
      const app = ctx.mmtActivator.peek(appId)
      if (!app) return
      this.apps.set(appId, app)
      void this.sweepStaleParams(appId).catch((err) => ctx.logger.error(err))
      this.invalidate(appId)
    })

    ctx.on('moumantai/app/disposing', ({ appId }) => {
      this.apps.delete(appId)
      this.dropResolutions(appId)
      this.staleness.delete(appId)
    })

    ctx.on('moumantai/app/updated', ({ appId }) => {
      const app = ctx.mmtActivator.peek(appId)
      if (app) this.apps.set(appId, app)
      this.dropResolutions(appId)
      void this.sweepStaleParams(appId).catch((err) => ctx.logger.error(err))
      this.invalidate(appId)
    })

    ctx.on('moumantai/app/removed', ({ appId }) => {
      this.apps.delete(appId)
      this.dropResolutions(appId)
      this.staleness.delete(appId)
      for (const [deviceId, mount] of [...this.mounts]) {
        if (mount.appId === appId) this.mounts.delete(deviceId)
      }
      void this.forgetParams(appId).catch((err) => ctx.logger.error(err))
    })

    ctx.on('moumantai/view/changed', (payload) => {
      void this.onViewChanged(payload).catch((err) => ctx.logger.error(err))
    })

    ctx.on('moumantai/tool/executed', ({ appId, deviceId }) => {
      this.invalidate(appId, deviceId)
    })
  }

  // -------------------------------------------------------------------------
  // Registry reads
  // -------------------------------------------------------------------------

  registry(appId: string): FaceRegistry | undefined {
    return this.apps.get(normalize(appId))?.faceRegistry
  }

  get(appId: string, faceId: string): FaceDefinition | undefined {
    return this.registry(appId)?.get(faceId)
  }

  list(appId: string): FaceDefinition[] {
    return this.registry(appId)?.list() ?? []
  }

  /**
   * The components to send one connection: size-class variant first, then the
   * device-class filter. Both are per-connection concerns; the resolved data
   * is shared.
   */
  componentsFor(
    appId: string,
    faceId: string,
    sizeClass: SizeClass = SizeClass.UNSPECIFIED,
    deviceClass?: DeviceClass,
  ): ComponentDef[] {
    const registry = this.registry(appId)
    if (!registry?.get(faceId)) return []
    const components = registry.selectForSize(faceId, sizeClass).components
    return deviceClass === undefined
      ? [...components]
      : filterComponentsForDevice(components, deviceClass)
  }

  /** The `Action` behind a tapped component id. */
  componentAction(appId: string, faceId: string, componentId: string): Action | undefined {
    return this.registry(appId)?.actionFor(faceId, componentId)
  }

  stamp(appId: string): FaceStamp {
    const id = normalize(appId)
    return {
      epoch: BigInt(this.epoch),
      generation: BigInt(this.ctx.mmtActivator.generationOf(id)),
      revision: BigInt(this.revisions.get(id) ?? 0),
    }
  }

  // -------------------------------------------------------------------------
  // Mounted set
  // -------------------------------------------------------------------------

  /** Every device currently viewing `appId`. */
  mountedEntries(appId: string): FaceMount[] {
    const id = normalize(appId)
    return [...this.mounts.values()].filter((m) => m.appId === id)
  }

  /**
   * Face ids at least one device is viewing. A device that mounted the scope
   * without naming a face is viewing all of them — that is what a client that
   * renders the whole face list does.
   */
  mountedFaceIds(appId: string): Set<string> {
    const id = normalize(appId)
    const out = new Set<string>()
    for (const mount of this.mounts.values()) {
      if (mount.appId !== id) continue
      if (mount.faceId) out.add(mount.faceId)
      else for (const face of this.list(id)) out.add(face.id)
    }
    return out
  }

  /**
   * Forget what a device is viewing: it disconnected. Its faces stop being
   * re-resolved for it and its `mountedOnly` refresh work stops ticking; its
   * stored view state is kept, for when it comes back. The only way a mount
   * ends — `moumantai/view/changed` only ever moves one.
   *
   * @param deviceId - the device that left.
   */
  unmount(deviceId: string): void {
    this.mounts.delete(deviceId)
  }

  // -------------------------------------------------------------------------
  // Device-scoped view state
  // -------------------------------------------------------------------------

  getParams(deviceId: string, appId: string, faceId: string): Record<string, unknown> {
    const row = this.control.table(PARAMS_TABLE).get(paramsKey(deviceId, normalize(appId), faceId))
    return (row?.params as Record<string, unknown> | undefined) ?? {}
  }

  /**
   * Write one device's view state for a face and return the effective bag.
   *
   * Validation is against the face's declared `params`, so a bad `view_<face>`
   * call is rejected at the boundary instead of reaching a resolver.
   * `paramsMerge: 'merge'` composes successive partial calls (a `null` field
   * is the per-dimension reset); the default replaces the whole bag.
   */
  async setParams(
    deviceId: string,
    appId: string,
    faceId: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = normalize(appId)
    const face = this.get(id, faceId)
    if (!face) throw new FaceParamsInvalidError(id, faceId, 'unknown face')
    if (!face.params) throw new FaceParamsInvalidError(id, faceId, 'face declares no params')

    const version = face.paramsVersion ?? 1
    let next = params
    if (face.paramsMerge === 'merge') {
      const stored = this.control.table(PARAMS_TABLE).get(paramsKey(deviceId, id, faceId))
      const base =
        stored?.paramsVersion === version ? ((stored.params as Record<string, unknown>) ?? {}) : {}
      next = { ...base, ...params }
      for (const [key, value] of Object.entries(params)) {
        if (value === null) delete next[key]
      }
    }

    const { args, error } = coerceUiArgsOrError(face.params, next)
    if (error || !args) throw new FaceParamsInvalidError(id, faceId, error ?? 'validation failed')

    await this.control.table(PARAMS_TABLE).put(paramsKey(deviceId, id, faceId), {
      params: args,
      paramsVersion: version,
    })
    this.invalidate(id, deviceId)
    return args
  }

  // -------------------------------------------------------------------------
  // Resolution
  // -------------------------------------------------------------------------

  /** Register the freshness view `mmtRefresh` keeps for one app. */
  registerStalenessSource(appId: string, source: FaceStalenessSource): () => void {
    const id = normalize(appId)
    this.staleness.set(id, source)
    return () => {
      if (this.staleness.get(id) === source) this.staleness.delete(id)
    }
  }

  /**
   * The last resolution for a face, resolving on demand when nothing is
   * cached — that is what makes a device's bootstrap work before it has told
   * anyone what it is viewing.
   */
  resolved(appId: string, faceId: string, deviceId?: string): ResolvedFace | undefined {
    const id = normalize(appId)
    const app = this.apps.get(id)
    if (!app) return undefined
    const face = app.faceRegistry.get(faceId)
    if (!face) return undefined
    const params = face.params && deviceId ? this.getParams(deviceId, id, faceId) : {}
    const key = resolutionKey(id, faceId, params)
    return this.resolutions.get(key) ?? this.resolve(app, face, params)
  }

  /**
   * Mark an app's mounted faces dirty. Batched to a microtask: a turn that
   * runs five tools re-resolves once, not five times.
   */
  invalidate(appId: string, deviceId?: string): void {
    const id = normalize(appId)
    // Drop the cache NOW, not in the batched flush: `resolved()` resolves on
    // demand for faces nobody has mounted (a device's bootstrap, Home's
    // launcher), and a stale hit there would outlive the data that changed.
    this.dropResolutions(id)
    const current = this.pending.get(id)
    if (current === null) {
      // Already dirty for every device — a narrower request adds nothing.
    } else if (deviceId === undefined) {
      this.pending.set(id, null)
    } else {
      const set = current ?? new Set<string>()
      set.add(deviceId)
      this.pending.set(id, set)
    }
    if (this.flushScheduled) return
    this.flushScheduled = true
    // `ctx.timeout`, not `queueMicrotask`: the batch is owned by this fiber, so
    // a dispose cancels a pending flush instead of running one against a
    // half-unloaded plane. The try/catch is the other half — `flush` emits
    // `moumantai/face/updated`, `ctx.emit` runs listeners synchronously, and a
    // throwing listener used to take the whole batch (and every later one,
    // since `flushScheduled` never reset) down with it.
    this.cancelFlush = this.ctx.timeout(() => {
      this.cancelFlush = undefined
      this.flushScheduled = false
      const work = [...this.pending]
      this.pending.clear()
      for (const [target, devices] of work) {
        try {
          this.flush(target, devices)
        } catch (error) {
          this.ctx.logger.error(`face flush for ${target} failed: ${String(error)}`)
        }
      }
    }, 0)
  }

  private flush(appId: string, devices: Set<string> | null): void {
    const app = this.apps.get(appId)
    if (!app) return
    this.revisions.set(appId, (this.revisions.get(appId) ?? 0) + 1)

    for (const faceId of this.mountedFaceIds(appId)) {
      const face = app.faceRegistry.get(faceId)
      if (!face) continue

      if (!face.params) {
        // No view state — one resolution serves every device.
        this.resolve(app, face, {})
        this.ctx.emit('moumantai/face/updated', { appId, faceId })
        continue
      }

      const seen = new Set<string>()
      for (const mount of this.mountedEntries(appId)) {
        if (mount.faceId && mount.faceId !== faceId) continue
        if (devices && !devices.has(mount.deviceId)) continue
        const params = this.getParams(mount.deviceId, appId, faceId)
        const key = resolutionKey(appId, faceId, params)
        if (!seen.has(key)) {
          seen.add(key)
          this.resolve(app, face, params)
        }
        this.ctx.emit('moumantai/face/updated', { appId, faceId, deviceId: mount.deviceId })
      }
    }
  }

  private resolve(
    app: ActiveApp,
    face: FaceDefinition,
    params: Record<string, unknown>,
  ): ResolvedFace {
    const source = this.staleness.get(app.appId)
    const data = app.faceRegistry.resolveOne(face.id, {
      db: app.db,
      kv: app.kv,
      paramsByFaceId: { [face.id]: params },
      context: app.context,
      ...(source ? { staleness: (taskId: string) => source.task(taskId) } : {}),
      ...(source
        ? { faceStaleness: (faceId: string, p: Record<string, unknown>) => source.face(faceId, p) }
        : {}),
      onError: (faceId, error) =>
        this.ctx.logger.error(`face ${app.appId}/${faceId} resolve failed: ${String(error)}`),
    })
    // The wire carries a protobuf `Struct`, which is JSON and nothing else. A
    // `Date`, a `bigint` from `count(*)`, or a `Map` would otherwise reach the
    // renderer as an ISO string by luck, a throw, or a silent `{}`.
    const projected = sanitizeFaceData(data)
    for (const note of projected.report.notes) {
      this.ctx.logger.warn(`face ${app.appId}/${face.id} data ${note}`)
    }
    const resolvedFace: ResolvedFace = {
      appId: app.appId,
      faceId: face.id,
      label: face.label,
      position: face.position,
      components: [...face.components],
      data: projected.data,
      params,
      stamp: this.stamp(app.appId),
    }
    this.resolutions.set(resolutionKey(app.appId, face.id, params), resolvedFace)
    return resolvedFace
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async onViewChanged(payload: {
    deviceId: string
    scope: string
    faceId?: string
    params?: Record<string, unknown>
  }): Promise<void> {
    const appId = normalize(payload.scope)
    const mount: FaceMount = {
      deviceId: payload.deviceId,
      appId,
      ...(payload.faceId ? { faceId: payload.faceId } : {}),
    }
    this.mounts.set(payload.deviceId, mount)

    if (payload.faceId && payload.params && this.get(appId, payload.faceId)?.params) {
      await this.setParams(payload.deviceId, appId, payload.faceId, payload.params)
      return
    }
    this.invalidate(appId, payload.deviceId)
  }

  private dropResolutions(appId: string): void {
    for (const key of [...this.resolutions.keys()]) {
      if (key.startsWith(resolutionPrefix(appId))) this.resolutions.delete(key)
    }
  }

  /**
   * Drop stored view state that the current artifact can no longer honour:
   * the face is gone, no longer parameterized, its `paramsVersion` moved, or
   * the stored bag fails today's schema. Merging into a stale schema is worse
   * than starting from defaults.
   */
  private async sweepStaleParams(appId: string): Promise<void> {
    const registry = this.registry(appId)
    if (!registry) return
    for (const [key, row] of [...this.control.table(PARAMS_TABLE).entries()]) {
      const parsed = parseParamsKey(key)
      if (!parsed || parsed.appId !== appId) continue
      const face = registry.get(parsed.faceId)
      const stored = (row.params as Record<string, unknown> | undefined) ?? {}
      const stale =
        !face ||
        !face.params ||
        row.paramsVersion !== (face.paramsVersion ?? 1) ||
        coerceUiArgsOrError(face.params, stored).error !== undefined
      if (!stale) continue
      await this.control.table(PARAMS_TABLE).delete(key)
      this.ctx.logger.warn(`dropped stale face_state ${key}`)
    }
  }

  private async forgetParams(appId: string): Promise<void> {
    for (const key of [...this.control.table(PARAMS_TABLE).keys()]) {
      const parsed = parseParamsKey(key)
      if (parsed?.appId === appId) await this.control.table(PARAMS_TABLE).delete(key)
    }
  }
}

/** Accepts a wire app id or an `app:<id>` / `home` scope string. */
function normalize(appIdOrScope: string): string {
  return scopeToAppId(appIdOrScope) ?? appIdOrScope
}

function paramsKey(deviceId: string, appId: string, faceId: string): string {
  return `${deviceId}:${appId}:${faceId}`
}

/**
 * Split from the RIGHT: app ids are kebab-case and face ids are lowercase, so
 * neither can contain `:` — a device id may.
 */
function parseParamsKey(key: string): { deviceId: string; appId: string; faceId: string } | null {
  const parts = key.split(':')
  if (parts.length < 3) return null
  const faceId = parts.pop()!
  const appId = parts.pop()!
  return { deviceId: parts.join(':'), appId, faceId }
}

/** A JSON tuple: no id or params value can forge a collision with another. */
function resolutionKey(appId: string, faceId: string, params: Record<string, unknown>): string {
  return JSON.stringify([appId, faceId, canonicalKey(params)])
}

/** The prefix every {@link resolutionKey} of one app starts with. */
function resolutionPrefix(appId: string): string {
  return `[${JSON.stringify(appId)},`
}

export default FaceRuntime
