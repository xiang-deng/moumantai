/**
 * The dev loop: edit a linked app's source, and the running host swaps the new
 * code in.
 *
 * Only apps installed from a **local path** are watched. Those are the ones
 * `dsh plugin add <dir>` resolved as a pnpm `link:`, so the package directory in
 * the profile IS the author's checkout and a save there is a real source change.
 * A registry or git install is immutable by construction; watching it would
 * mean watching a directory only a reinstall can change.
 *
 * A change runs `mmtInstaller.update(appId)`, which is the SAME path a manual
 * `moumantai app update` takes: rebuild the artifact, re-read the manifest,
 * migrate a copy if the Drizzle journal moved, then `mmtActivator.update()` —
 * which drains `view` leases, disposes the live generation, updates the loader
 * row and emits `moumantai/app/updated` (P11). There is deliberately no shortcut
 * that only replaces the artifact: a dev loop that diverged from the real update
 * path would hide exactly the bugs it exists to surface.
 *
 * Cost control, in order of importance:
 *  - the row is DISABLED unless `MOUMANTAI_DEV=1` (the patch row's `disabled:`
 *    expression), so a shipped host never watches anything;
 *  - `node_modules`, the `drizzle` output and dot-directories are ignored, so a
 *    pnpm install inside the checkout does not trigger a rebuild storm;
 *  - edits are debounced, and one rebuild runs at a time per app; a save during
 *    a rebuild schedules exactly one more.
 *
 * @module @moumantai/runtime/dev-watch
 */
import fs from 'node:fs'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { createInflight } from '../app/inflight.ts'
import type { AppInstall } from '../domains/index.ts'
import type {} from '../events.ts'

export const name = 'mmt-dev-watch'
export const inject = ['mmtInstaller', 'mmtDirectory']

/** Defaults, named so the schema's `.default()` and a bare mount agree. */
const CONFIG_DEFAULTS = {
  debounceMs: 300,
  ignore: ['node_modules', 'drizzle', 'lib', 'dist', '.git'],
} as const

export const Config = z
  .object({
    /** Quiet period after the last change before a rebuild starts. */
    debounceMs: z.number().int().positive().default(CONFIG_DEFAULTS.debounceMs),
    /** Directory names never watched, whatever they contain. */
    ignore: z.array(z.string()).default([...CONFIG_DEFAULTS.ignore]),
  })
  .default({ debounceMs: CONFIG_DEFAULTS.debounceMs, ignore: [...CONFIG_DEFAULTS.ignore] })

export type DevWatchConfig = z.infer<typeof Config>

/** Whether one changed path inside a package should trigger a rebuild. */
export function isIgnored(relative: string, ignore: readonly string[]): boolean {
  if (relative === '') return true
  const segments = relative.split(/[\\/]/)
  return segments.some((segment) => segment.startsWith('.') || ignore.includes(segment))
}

/**
 * Apps whose package directory IS the author's checkout — the only ones a save
 * can change, and the only ones a draft may write back to: a `link:` or an
 * absolute path, which pnpm links. A `file:` source is copied into pnpm's
 * store, and a relative one names no checkout the host can find again.
 */
export function linkedApps(records: readonly AppInstall[]): AppInstall[] {
  return records.filter(
    (record) =>
      record.sourceKind === 'local' &&
      record.packageDir !== '' &&
      (record.source.startsWith('link:') || path.isAbsolute(record.source)),
  )
}

/** One watched app: its watcher, its debounce timer, and its in-flight rebuild. */
interface Watch {
  appId: string
  dir: string
  watcher: fs.FSWatcher
  timer?: NodeJS.Timeout
  running?: Promise<void>
  /** A save that landed while a rebuild was running. */
  again: boolean
}

/**
 * Mount the watcher.
 *
 * @param ctx - the row's context.
 * @param config - debounce and ignore list.
 */
export function apply(ctx: Context, config: DevWatchConfig): void {
  const logger = ctx.logger('mmt-dev-watch')
  const watches = new Map<string, Watch>()
  /**
   * Rebuilds the disposer has to outlive — the same `track`/`settle` pair the
   * data plane uses, and for the same reason.
   *
   * `mmtInstaller.update()` drains leases, disposes a generation, rewrites the
   * loader row and remounts. Closing the watchers and returning while one of
   * those is half-done leaves it writing into a row that is going away; on
   * Windows the rename inside it is a hard `EBUSY` against a handle the
   * disposing row still holds (P10). So the disposer waits it out instead.
   */
  const inflight = createInflight()
  /**
   * Set the moment teardown begins, and read in exactly two places: nothing new
   * may START once the row is going away. Without it the `again` re-trigger
   * below would queue a fresh rebuild from inside the very promise the disposer
   * is waiting on — a teardown that cannot converge.
   */
  let disposed = false

  const stop = (watch: Watch): void => {
    if (watch.timer) clearTimeout(watch.timer)
    watch.watcher.close()
  }

  const rebuild = (watch: Watch): void => {
    if (disposed) return
    if (watch.running) {
      watch.again = true
      return
    }
    watch.running = inflight
      .track(
        (async () => {
          try {
            logger.info('rebuilding %s after a source change', watch.appId)
            const record = await ctx.mmtInstaller.update(watch.appId)
            logger.info('%s is now artifact %s', watch.appId, record.artifactHash.slice(0, 12))
          } catch (error) {
            // A dev-loop rebuild failing is a normal part of editing (a syntax
            // error, a half-written migration). It must never take the host down.
            logger.warn(
              'rebuild of %s failed: %s',
              watch.appId,
              error instanceof Error ? error.message : String(error),
            )
          }
        })(),
      )
      .finally(() => {
        watch.running = undefined
        if (watch.again) {
          watch.again = false
          // A save that landed mid-rebuild is honoured — unless the row is
          // going away, in which case `rebuild` returns at its first line.
          rebuild(watch)
        }
      })
  }

  const watch = (record: AppInstall): void => {
    if (watches.has(record.appId)) return
    let watcher: fs.FSWatcher
    try {
      // `recursive` is supported on Windows and macOS, and since Node 20 on
      // Linux; a platform that refuses it falls through to the catch and the
      // app simply is not watched rather than the row failing to mount.
      watcher = fs.watch(record.packageDir, { recursive: true, persistent: false })
    } catch (error) {
      logger.warn('cannot watch %s at %s: %s', record.appId, record.packageDir, String(error))
      return
    }
    const entry: Watch = { appId: record.appId, dir: record.packageDir, watcher, again: false }
    watcher.on('error', (error) => {
      logger.warn('watcher for %s stopped: %s', record.appId, String(error))
      watches.delete(record.appId)
      stop(entry)
    })
    watcher.on('change', (_event, filename) => {
      const relative = typeof filename === 'string' ? filename : (filename?.toString('utf8') ?? '')
      if (isIgnored(relative, config.ignore)) return
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = setTimeout(() => {
        entry.timer = undefined
        rebuild(entry)
      }, config.debounceMs)
      // The debounce timer must not be what keeps the process alive.
      entry.timer.unref?.()
    })
    watches.set(record.appId, entry)
    logger.info('watching %s at %s', record.appId, record.packageDir)
  }

  const reconcile = (): void => {
    const linked = linkedApps(ctx.mmtDirectory.list())
    const wanted = new Map(linked.map((record) => [record.appId, record]))
    for (const [appId, entry] of watches) {
      const record = wanted.get(appId)
      if (record === undefined || path.resolve(record.packageDir) !== path.resolve(entry.dir)) {
        stop(entry)
        watches.delete(appId)
      }
    }
    for (const record of linked) watch(record)
  }

  ctx.effect(() => {
    reconcile()
    return async () => {
      // Order matters: stop admitting work, then stop the sources of it, then
      // wait out what is already running. Cordis awaits an async disposer, so
      // the row is not reported gone until the last rebuild has settled.
      disposed = true
      for (const entry of watches.values()) stop(entry)
      watches.clear()
      await inflight.settle()
    }
  }, 'mmt-dev-watch')

  // A newly installed (or removed) local app joins or leaves the watch set.
  // `reconcile` is synchronous, so there is nothing to `void`: the operator
  // read like a discarded promise and would have hidden a real rejection if it
  // ever became one.
  ctx.on('moumantai/catalog/changed', () => {
    reconcile()
  })
}
