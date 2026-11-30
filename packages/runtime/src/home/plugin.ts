import type { Context, Fiber } from '@deepseek-ai/cordis'
import { FaceRegistry, registerFaces } from '../faces/face-loader.ts'
import { buildFacades } from '../capabilities/index.ts'
import { createInflight } from '../app/inflight.ts'
import { HomeHasNoContextError } from '../errors.ts'
import type { ActiveApp } from '../types.ts'
import { createHomeSpec, type LauncherEntry } from './spec.ts'
import type {} from '../events.ts'
import { pinnedBuildOf } from '../app/config.ts'

export const name = 'mmt-home'
export const inject = ['mmtActivator', 'mmtDirectory', 'mmtFaces']

export const HOME_APP_ID = 'home'
/** Catalog label + Material Symbols icon for the pinned Home entry (the shell sends them in AppListMsg). */
export const HOME_LABEL = 'Home'
export const HOME_ICON = 'home'

/**
 * Home as a first-class row.
 *
 * It mounts on its OWN context rather than through the activator, which is the
 * whole point: Home is not a special case inside residency policy, it is an
 * app that happens to be pinned. Everything downstream — faces, refresh, the
 * agent binding — sees the same `moumantai/app/activated` it sees for any
 * installed app.
 */
export function apply(ctx: Context): void {
  const listApps = (): LauncherEntry[] =>
    ctx.mmtDirectory.listActive().map((install) => ({
      appId: install.appId,
      label: install.displayName,
      description: install.description,
      icon: install.icon,
      color: install.color,
    }))

  const spec = createHomeSpec({
    listApps,
    navigate: (deviceId, appId) => ctx.emit('moumantai/navigate/requested', { deviceId, appId }),
  })
  const faceRegistry = new FaceRegistry()
  registerFaces(faceRegistry, spec.faces, {
    source: '@moumantai/runtime/home',
    warn: (line) => ctx.logger.warn(line),
  })
  const inflight = createInflight()

  const capabilities = buildFacades({
    appId: HOME_APP_ID,
    grants: [],
    kvDomain: undefined,
    kvSchema: undefined,
    assetsRoot: '',
  })

  const app: ActiveApp = {
    appId: HOME_APP_ID,
    spec,
    fiber: ctx.fiber as Fiber,
    // Home declares no Drizzle schema, so it genuinely has no database.
    db: undefined,
    kv: capabilities.kv,
    settings: {},
    context: {},
    grants: [],
    capabilities,
    artifactHash: '',
    // Stated, not asked for: the ActiveApp has to exist before
    // `registerPinned` can seed the activator with it, so asking here reads a
    // build that has not been recorded yet. Both sides call the same pure
    // function, so they agree by construction. Home has no row config to hash
    // — its code ships with the host.
    generation: pinnedBuildOf(HOME_APP_ID),
    toolRegistry: new Map(spec.tools.map((t) => [t.name, t])),
    faceRegistry,
    refreshTasks: [],
    lastUsedAt: Date.now(),
    track: (promise) => inflight.track(promise),
    // Home has no database and no context domain row of its own: its whole
    // state is the live catalog, read on every resolve. A write would have
    // nowhere to land, so it fails loudly instead of silently succeeding.
    setContext: () => Promise.reject(new HomeHasNoContextError()),
  }

  ctx.effect(() => {
    const unregister = ctx.mmtActivator.registerPinned(app)
    return async () => {
      ctx.emit('moumantai/app/disposing', { appId: HOME_APP_ID, generation: app.generation })
      await inflight.settle()
      capabilities.dispose()
      unregister()
    }
  }, 'mmt-home')

  // The launcher reads the directory on every resolve, so a catalog change
  // only needs to mark it dirty.
  ctx.on('moumantai/catalog/changed', () => ctx.mmtFaces.invalidate(HOME_APP_ID))

  ctx.emit('moumantai/app/activated', { appId: HOME_APP_ID, generation: app.generation })
}
