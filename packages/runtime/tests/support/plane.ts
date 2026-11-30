/**
 * A real mini-app plane on a bare Cordis `Context`.
 *
 * Everything below the Moumantai rows is the actual DSH stack — `dsh-storage`,
 * `dsh-storage-json`, `dsh-storage-domain`, `cordis-plugin-timer` — on a temp
 * `$DSH_HOME`. Only two things are stand-ins: the credential provider (a real
 * one would read `~/.credentials.yaml`) and the artifacts, which tests write
 * themselves. Nothing here mocks a Moumantai service.
 *
 * TODO(lane-G): fold into `@moumantai/test-support` once `bootTestHost()` can
 * boot the composed profile in-process for unit-scale tests too. The rows and
 * their order are the same either way.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as ControlStore from '../../src/control-store.ts'
import * as Directory from '../../src/directory/index.ts'
import * as Activator from '../../src/activator/index.ts'
import AppDatabases from '../../src/databases/index.ts'
import FaceRuntime from '../../src/faces/index.ts'
import RefreshRuntime from '../../src/refresh/index.ts'
import * as HomePlugin from '../../src/home/plugin.ts'
import { linkNodeModules } from './profile.ts'
import type {} from '../../src/events.ts'

/** Every `moumantai/*` event the plane emitted, in order. */
export interface RecordedEvent {
  name: string
  payload: Record<string, unknown>
}

export interface TestPlane {
  ctx: Context
  home: string
  appsRoot: string
  buildsRoot: string
  /** Append-only event log; `reset()` clears it between phases. */
  events: RecordedEvent[]
  /** Events of one name, in order. */
  of(name: string): Array<Record<string, unknown>>
  reset(): void
  dispose(): Promise<void>
}

export interface MountPlaneOptions {
  /** Secret name → value, keyed by the full `MOUMANTAI_<APP>_<NAME>` env name. */
  secrets?: Record<string, string>
  activator?: { maxWarmApps?: number; appIdleMs?: number }
  /** Version the directory's `sdk` gate compares against. */
  sdkVersion?: string
  /** Mount the Home row too. */
  home?: boolean
  /** Mount the refresh runtime. */
  refresh?: boolean
}

/** Stand-in credential provider: an in-memory map, resolved like the real one. */
class TestCredentials extends Service {
  constructor(
    ctx: Context,
    private values: Record<string, string>,
  ) {
    super(ctx, 'credentials')
  }

  async resolve(ref: string): Promise<{ value: string; source: string } | undefined> {
    const value = this.values[String(ref)]
    return value === undefined ? undefined : { value, source: 'test' }
  }
}

const EVENT_NAMES = [
  'moumantai/app/activated',
  'moumantai/app/disposing',
  'moumantai/app/updating',
  'moumantai/app/updated',
  'moumantai/app/removed',
  'moumantai/catalog/changed',
  'moumantai/face/updated',
  'moumantai/view/changed',
  'moumantai/tool/executed',
  'moumantai/navigate/requested',
] as const

export async function mountPlane(options: MountPlaneOptions = {}): Promise<TestPlane> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-plane-'))
  const appsRoot = path.join(home, 'moumantai', 'apps')
  const buildsRoot = path.join(home, 'moumantai', 'builds')
  fs.mkdirSync(appsRoot, { recursive: true })
  fs.mkdirSync(buildsRoot, { recursive: true })
  // An artifact keeps its bare imports (`packages: 'external'`), so it can
  // only load from a tree where Node's parent walk finds them — the profile's
  // own `node_modules` in production (P4), this checkout's here.
  linkNodeModules(path.join(home, 'moumantai'))

  const ctx = new Context()
  // Recorded BEFORE the rows mount: Home emits `activated` from its own
  // `apply`, so a listener installed afterwards would miss it.
  const events: RecordedEvent[] = []
  for (const name of EVENT_NAMES) {
    ctx.on(name, (payload: unknown) => {
      events.push({ name, payload: payload as Record<string, unknown> })
    })
  }

  await ctx.plugin(Timer)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: path.join(home, 'storages') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(TestCredentials, options.secrets ?? {})
  await ctx.plugin(ControlStore)
  await ctx.plugin(Directory, options.sdkVersion ? { sdkVersion: options.sdkVersion } : {})
  await ctx.plugin(AppDatabases, { appsRoot })
  await ctx.plugin(Activator, options.activator ?? {})
  await ctx.plugin(FaceRuntime)
  if (options.refresh !== false) await ctx.plugin(RefreshRuntime)
  if (options.home) await ctx.plugin(HomePlugin)
  // Every row above is async somewhere; wait for the whole tree to settle.
  await ctx.inject(['mmtActivator', 'mmtFaces'], () => {})

  return {
    ctx,
    home,
    appsRoot,
    buildsRoot,
    events,
    of: (name) => events.filter((e) => e.name === name).map((e) => e.payload),
    reset: () => {
      events.length = 0
    },
    async dispose() {
      await ctx.fiber.dispose()
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          fs.rmSync(home, { recursive: true, force: true })
          return
        } catch {
          /* Windows releases sqlite/JSON handles a tick later */
        }
      }
    },
  }
}

/** Wait until `fn` is truthy, or throw. */
export async function waitFor<T>(
  fn: () => T,
  timeoutMs = 3_000,
  stepMs = 5,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = fn()
    if (value) return value as NonNullable<T>
    if (Date.now() >= deadline) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

/** Let queued microtasks (the faces invalidation batch) run. */
export async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0))
}
