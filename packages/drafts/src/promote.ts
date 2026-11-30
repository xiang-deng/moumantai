/**
 * Promote: a draft becomes the app.
 *
 * An EDIT draft is written back into the live app's own checkout and the app is
 * updated from there — `mmtInstaller.update(appId)` with no `src`, the path a
 * manual `moumantai app update` takes. The recorded source never changes, so
 * the live app never points into the draft directory the promote then removes.
 * In order:
 *
 *  1. pre-flight — the draft's migrations run on a clone of the live database;
 *     a failure there ends the promote with nothing touched;
 *  2. snapshot — the checkout is copied to `<draftsRoot>/.rollback/<id>`;
 *  3. mirror — the draft is mirrored into the checkout;
 *  4. update — rebuild, stage-validate, migrate a copy of the live database and
 *     swap it in, restart the row.
 *
 * A throw in 3 or 4 mirrors the snapshot back. The installer fails a build or a
 * validation before it drains anything, and a failed migration leaves the live
 * file as it was, so the old row simply comes back.
 *
 * A NEW-APP draft is mirrored into `<sourcesRoot>/<appId>` and installed from
 * there with its capabilities approved; a failure undoes the install and
 * removes that directory.
 *
 * Either way the draft's shadow data is dropped with the draft (v1): the data
 * that survives a promote is the live app's.
 *
 * The lock, the promotions record, the teardown and the events belong to the
 * service; this module moves code and undoes its own moves.
 *
 * @module @moumantai/drafts/promote
 */
import type { Context } from '@deepseek-ai/cordis'
import fs from 'node:fs'
import path from 'node:path'
import { editScope } from '@moumantai/protocol'
import { linkedApps, migrationsDirOf, type InstalledApp } from '@moumantai/runtime'
import { copySource, mirrorInto } from './fs.ts'
import type { Draft } from './summary.ts'

/** Where one promote reads and writes. */
export interface PromotePaths {
  /** The draft directory. */
  dir: string
  /** The edit snapshot: `<draftsRoot>/.rollback/<draftId>`. */
  rollback: string
  /** Where a new app's source goes: `<sourcesRoot>`. */
  sources: string
}

/**
 * Why this draft cannot be promoted right now, or `undefined` when it can.
 * Asked when the promote is requested and again when it starts.
 *
 * @param ctx - a context with `mmtAppAgents` and `mmtDirectory`.
 * @param draft - the control row.
 * @param paths - the promote's paths.
 * @returns a reason for a person, or `undefined`.
 */
export function promoteRefusal(
  ctx: Context,
  draft: Draft,
  paths: PromotePaths,
): string | undefined {
  // Promote removes the draft and its conversation; a turn still writing files
  // would lose its work halfway, and a promote would ship whatever half it got.
  if (ctx.mmtAppAgents.peek(editScope(draft.draftId))?.agent.status === 'running') {
    return 'the agent is still working on this draft; stop the agent first'
  }
  const { appId } = draft
  if (appId === undefined) return 'the draft has not named its app yet'
  if (draft.kind === 'edit') {
    const record = ctx.mmtDirectory.get(appId)
    if (!record || linkedApps([record]).length === 0) {
      return `"${appId}" is no longer installed from a local checkout`
    }
    // A snapshot left behind means an earlier promote died mid-swap: it may be
    // the only copy of the author's source. Never write over it.
    if (fs.existsSync(paths.rollback)) {
      return `an earlier promote of this draft left ${paths.rollback}; restore or remove it first`
    }
    return undefined
  }
  if (ctx.mmtDirectory.get(appId)) {
    return `app id "${appId}" is already installed; ask the agent to choose another`
  }
  const dest = path.join(paths.sources, appId)
  if (fs.existsSync(dest)) return `${dest} already exists; remove it or choose another app id`
  return undefined
}

/**
 * Promote one draft: pre-flight, write the code where the app lives, update or
 * install it. On a throw, everything this call wrote has been undone (bar the
 * forward-only gap in `spec.md`).
 *
 * @param ctx - a context with `mmtInstaller`, `mmtDirectory`, `mmtDatabases`, `mmtAppAgents`.
 * @param draft - the control row.
 * @param paths - the promote's paths.
 * @returns the app's install record after the promote.
 * @throws with a reason for a person when the promote failed.
 */
export async function promoteDraft(
  ctx: Context,
  draft: Draft,
  paths: PromotePaths,
): Promise<InstalledApp> {
  const refused = promoteRefusal(ctx, draft, paths)
  if (refused !== undefined || draft.appId === undefined) throw new Error(refused)
  return draft.kind === 'edit'
    ? await promoteEdit(ctx, draft.appId, `promote.${draft.draftId}`, paths)
    : await promoteNewApp(ctx, draft.appId, paths)
}

async function promoteEdit(
  ctx: Context,
  appId: string,
  checkKey: string,
  paths: PromotePaths,
): Promise<InstalledApp> {
  const { packageDir } = ctx.mmtDirectory.require(appId)
  await preflight(ctx, appId, checkKey, paths.dir)
  try {
    copySource(packageDir, paths.rollback)
  } catch (error) {
    fs.rmSync(paths.rollback, { recursive: true, force: true })
    throw new Error(`could not snapshot ${packageDir}, nothing was changed: ${messageOf(error)}`)
  }
  let installed: InstalledApp
  try {
    mirrorInto(paths.dir, packageDir)
    installed = await ctx.mmtInstaller.update(appId)
  } catch (error) {
    try {
      mirrorInto(paths.rollback, packageDir)
    } catch (restoreError) {
      throw new Error(
        `promote failed (${messageOf(error)}) and restoring the source failed too ` +
          `(${messageOf(restoreError)}); restore ${packageDir} from ${paths.rollback} by hand`,
      )
    }
    dropSnapshot(ctx, paths.rollback)
    throw new Error(`promote failed and the source was restored: ${messageOf(error)}`)
  }
  // Promoted: the update is the point of no return, so what follows is
  // cleanup and cannot turn the outcome into a failure. The snapshot's only
  // use was undoing the update.
  dropSnapshot(ctx, paths.rollback)
  return installed
}

/**
 * Remove a rollback snapshot that has served its purpose. Best effort: one left
 * behind is logged here and again by the boot scan, and blocks only a promote
 * of the same draft — which a finished promote has retired.
 */
function dropSnapshot(ctx: Context, rollback: string): void {
  try {
    fs.rmSync(rollback, { recursive: true, force: true })
  } catch (error) {
    ctx.logger('mmt-drafts').warn('could not remove %s: %s', rollback, error)
  }
}

/**
 * Run the draft's migrations on a throwaway clone of the live database. Live
 * data may have grown since the draft's shadow was cloned — a unique index over
 * rows that are now duplicates, say — and this is where that surfaces, before
 * anything is touched.
 */
async function preflight(ctx: Context, appId: string, key: string, dir: string): Promise<void> {
  const migrations = migrationsDirOf(dir)
  if (migrations === undefined) return
  try {
    ctx.mmtDatabases.cloneInto(appId, key)
    ctx.mmtDatabases.create(key, migrations)
  } catch (error) {
    throw new Error(`migration would fail on live data: ${messageOf(error)}`)
  } finally {
    await ctx.mmtDatabases.close(key)
    fs.rmSync(ctx.mmtDatabases.appDir(key), { recursive: true, force: true })
  }
}

async function promoteNewApp(
  ctx: Context,
  appId: string,
  paths: PromotePaths,
): Promise<InstalledApp> {
  const dest = path.join(paths.sources, appId)
  try {
    mirrorInto(paths.dir, dest)
    return await ctx.mmtInstaller.install(dest, { approve: true })
  } catch (error) {
    // Undo the install if it got as far as a record, then the source it was
    // made from — left behind, the directory would refuse the next attempt.
    if (ctx.mmtDirectory.get(appId)) await ctx.mmtInstaller.uninstall(appId).catch(() => false)
    fs.rmSync(dest, { recursive: true, force: true })
    throw new Error(`installing "${appId}" failed: ${messageOf(error)}`)
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
