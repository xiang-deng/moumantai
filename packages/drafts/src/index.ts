/**
 * `mmtDrafts` — coding-agent drafts (dev-only row).
 *
 * A draft is a directory an edit agent works in, plus a PREVIEW: one more
 * activator row keyed `draft.<draftId>` instead of an app id, with its own
 * shadow database seeded from the live app's. The activator, faces, refresh and
 * databases already key on an opaque string, so a preview is served by exactly
 * the machinery that serves an app; only this service knows it is a draft.
 *
 * The lifecycle, all here:
 *
 *  - `create(scope)` — `app:<id>` edits a LOCAL live app (source copied, db
 *    cloned, first preview built); `home` starts a new app (an empty directory,
 *    previewed from its first successful reload). One active draft per scope.
 *  - `reload(id)` — rebuild the directory and swap the preview through
 *    `mmtActivator.update`, the installer's own drain → dispose → apply path. A
 *    build that fails changes nothing.
 *  - `discard(id)` — forget the dev conversation, drop the preview, remove the
 *    shadow data and the directory.
 *  - `promote(id)` — write the draft where the app lives and update (or
 *    install) it, then retire the draft as `discard` does. See `./promote.ts`.
 *  - `tap(instance, req)` — a device's tap on a preview, run on the shadow.
 *  - `bind(agentCtx, id)` / `dir(id)` / `restarted(id)` — the edit world: the
 *    `edit:<id>` agent's tools, file guard, prompt and auto-reload, the
 *    directory its session works in, and the message count reset when its
 *    conversation starts over, published to `mmtAgentBinding`. See `./edit/`.
 *
 * Every state change is announced as `moumantai/draft/changed`.
 *
 * @module @moumantai/drafts
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { editScope, HOME_SCOPE, scopeToAppId } from '@moumantai/protocol'
import { DraftStatus } from '@moumantai/protocol/generated/moumantai/v1'
import {
  createKeyedFifo,
  linkedApps,
  type ControlDomainHandle,
  type InstalledApp,
} from '@moumantai/runtime'
import { TapLedger } from '@moumantai/dsh'
import type { EditWorld, UiActionRequest, UiActionResult } from '@moumantai/dsh'
import { buildPreview, type PreviewBuild } from './build.ts'
import { bindEditWorld } from './edit/world.ts'
import { copySource, linkNodeModules, removeDraftDir } from './fs.ts'
import {
  DRAFT_ID,
  draftIdOf,
  draftsRoot,
  hostModulesDir,
  instanceKey,
  sourcesRoot,
} from './paths.ts'
import { promoteDraft, promoteRefusal, type PromotePaths } from './promote.ts'
import * as PreviewRow from './preview-row.ts'
import type { PreviewConfig } from './preview-row.ts'
import { toSummary, type Draft } from './summary.ts'
import { previewTap } from './tap.ts'
import type { DraftSummaryInit } from './events.ts'

export { draftsRoot, draftIdOf, instanceKey, sourcesRoot } from './paths.ts'
export type { Draft } from './summary.ts'
export type {
  DraftChangedEvent,
  DraftSummaryInit,
  DraftTodosEvent,
  TodoItemInit,
} from './events.ts'
export type { PreviewConfig } from './preview-row.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtDrafts: DraftsRuntime
  }
}

/** Row config for `@moumantai/drafts`. */
export const Config = z
  .object({
    /**
     * Where draft worktrees live. Absolute is taken as given; omitted resolves
     * to `$DSH_HOME/moumantai/drafts`. A row supplies it so a second host on
     * one machine — or a test — can keep its drafts out of the shared home.
     */
    draftsRoot: z.string().optional(),
    /**
     * Where a promoted NEW app's source is written and installed from
     * (`<sourcesRoot>/<appId>`). Resolved as `draftsRoot` is; omitted is
     * `$DSH_HOME/moumantai/sources`.
     */
    sourcesRoot: z.string().optional(),
  })
  .prefault({})

export type DraftsConfig = z.infer<typeof Config>

/** A draft action succeeded. */
export interface DraftOk {
  ok: true
}

/** A draft action was refused or failed; `error` says why, for a person. */
export interface DraftRefused {
  ok: false
  error: string
}

/** How `reload` and `discard` end — v1's `DraftActionOutcome`. */
export type DraftOutcome = DraftOk | DraftRefused

/**
 * A promote was accepted and is running. `done` settles — never rejects — once
 * it has ended and `PROMOTED` or `FAILED` has been announced.
 */
export interface PromoteAccepted {
  ok: true
  done: Promise<void>
}

/** How `promote` answers, synchronously: accepted, or why not. */
export type PromoteStart = PromoteAccepted | DraftRefused

/** The two things a draft can be for. */
type DraftTarget = { kind: 'edit'; appId: string } | { kind: 'new-app' }

/** Where a promote's rollback snapshots live, under the drafts root; the boot scan keeps them. */
const ROLLBACK_DIR = '.rollback'

/** The database a promote's pre-flight migrates, keyed `promote.<draftId>`. */
const PREFLIGHT_KEY = /^promote\.[0-9a-f-]{36}$/

/** Any valid draft id; the boot scan reads only its instance key's parent directory. */
const DRAFT_ZERO = '00000000-0000-0000-0000-000000000000'

export class DraftsRuntime extends Service implements EditWorld {
  static inject = [
    'mmtInstaller',
    'mmtBuilds',
    'mmtDatabases',
    'mmtDirectory',
    'mmtActivator',
    'mmtFaces',
    'mmtControlStore',
    'mmtAppAgents',
    'mmtChat',
    'mmtAgentBinding',
  ]
  static Config = Config

  private readonly root: string
  private readonly sources: string
  private readonly control: ControlDomainHandle
  private readonly logger: ReturnType<Context['logger']>
  /** The mounted preview row of each previewed draft. */
  private readonly previews = new Map<string, Fiber>()
  /** Creates in flight, by scope — the half of one-per-scope a table scan cannot see. */
  private readonly creating = new Map<string, Promise<Draft>>()
  /** Per draft, its reload/discard/promote chain: one runs once the earlier ones settled. */
  private readonly queues = createKeyedFifo()
  /** Preview taps by instance — the same once-per-id rule a live app's taps follow. */
  private readonly taps = new TapLedger()
  /**
   * Per draft, the artifacts it wrote this session (every reload, validate and
   * review builds one) plus the preview it came back with at boot — what
   * {@link sweep} may remove.
   */
  private readonly artifacts = new Map<string, Set<string>>()
  /** Drafts a promote is running for; `reload`, `discard` and `promote` refuse them. */
  private readonly promoting = new Set<string>()
  /** The settled tail of the row writes `patch` chains. */
  private writes: Promise<void> = Promise.resolve()

  constructor(ctx: Context, config?: DraftsConfig) {
    super(ctx, 'mmtDrafts')
    const configured = Config.parse(config ?? {})
    this.root =
      configured.draftsRoot === undefined ? draftsRoot() : path.resolve(configured.draftsRoot)
    this.sources =
      configured.sourcesRoot === undefined ? sourcesRoot() : path.resolve(configured.sourcesRoot)
    this.control = ctx.mmtControlStore.domain
    this.logger = ctx.logger('mmt-drafts')
    // Creating the drafts root has no teardown, so it is not an effect.
    fs.mkdirSync(this.root, { recursive: true })
    // The push edge: the binding composes `edit:<id>` agents with this world
    // and never imports this package. An effect, so a restart withdraws it.
    ctx.effect(() => ctx.mmtAgentBinding.registerEditWorld(this), 'mmtDrafts:edit-world')
    // An edit draft does not outlive the app it edits: uninstalling the app
    // retires it as a discard would.
    ctx.on('moumantai/app/removed', ({ appId }) => {
      for (const draft of this.list()) {
        if (draft.kind !== 'edit' || draft.appId !== appId) continue
        void this.discard(draft.draftId).catch((error: unknown) => {
          this.logger.warn(
            'draft %s outlived its app and was not retired: %s',
            draft.draftId,
            error,
          )
        })
      }
    })
  }

  /**
   * Boot scan: make the directories, the control rows and the shadow data agree,
   * then register every preview whose artifact is still on disk — lazily, with
   * no rebuild, exactly as an installed app's row comes back.
   */
  async [Service.init](): Promise<void> {
    const rows = this.control.table('drafts')
    for (const name of fs.readdirSync(this.root)) {
      if (name === ROLLBACK_DIR) {
        for (const id of fs.readdirSync(path.join(this.root, name))) {
          this.logger.warn(
            'a promote of draft %s left a rollback snapshot; kept for inspection',
            id,
          )
        }
        continue
      }
      if (DRAFT_ID.test(name) && !rows.get(name)) this.removeBestEffort(this.dir(name), true)
    }
    // One draft at a time, each on its own: a draft that cannot be torn down or
    // brought back is logged (and left without a preview), never allowed to
    // fail the row — and every other draft with it. A row is an orphan without
    // its directory, or — an edit — without its app, uninstalled while this
    // row was not mounted.
    for (const [draftId, draft] of [...rows.entries()]) {
      const appGone =
        draft.kind === 'edit' &&
        draft.appId !== undefined &&
        this.ctx.mmtDirectory.get(draft.appId) === undefined
      if (fs.existsSync(this.dir(draftId)) && !appGone) continue
      await this.end(draftId).catch((error: unknown) => {
        this.logger.warn('orphaned draft %s was not torn down: %s', draftId, error)
      })
    }
    // The directory every app's data directory — and every instance's — sits in.
    const appsRoot = path.dirname(this.ctx.mmtDatabases.appDir(instanceKey(DRAFT_ZERO)))
    for (const name of listDir(appsRoot)) {
      const draftId = draftIdOf(name)
      // A pre-flight clone outlives its promote only when the host died mid-check.
      if ((draftId !== undefined && !rows.get(draftId)) || PREFLIGHT_KEY.test(name)) {
        this.removeBestEffort(path.join(appsRoot, name))
      }
    }
    for (const [draftId, draft] of [...rows.entries()]) {
      const preview = draft.preview as PreviewConfig | undefined
      if (!preview || !this.ctx.mmtBuilds.has(preview.artifactHash)) continue
      this.noteArtifact(draftId, preview.artifactHash)
      try {
        await this.mount(draftId, preview)
      } catch (error) {
        this.logger.warn('the preview of draft %s did not come back; cleared: %s', draftId, error)
        await this.unmount(draftId).catch(() => undefined)
        await this.patch(draftId, { preview: undefined }).catch(() => undefined)
      }
    }
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** The drafts root this row is using. */
  get dirRoot(): string {
    return this.root
  }

  /** One draft's directory, whether or not it exists. */
  dir(draftId: string): string {
    return path.join(this.root, draftId)
  }

  /** A draft's row. */
  get(draftId: string): Draft | undefined {
    return this.control.table('drafts').get(draftId)
  }

  /** Every draft. */
  list(): Draft[] {
    return [...this.control.table('drafts').entries()].map(([, draft]) => draft)
  }

  /**
   * The active draft a dev chat in `scope` belongs to: the edit draft of the
   * app for `app:<id>`, the one new-app draft for `home`.
   */
  forScope(scope: string): Draft | undefined {
    const target = targetOf(scope)
    if (!target) return undefined
    return this.list().find((draft) =>
      target.kind === 'edit'
        ? draft.kind === 'edit' && draft.appId === target.appId
        : draft.kind === 'new-app',
    )
  }

  /** Whether the draft has a mounted, renderable preview — the promote gate. */
  previewable(draftId: string): boolean {
    return (
      this.get(draftId)?.preview !== undefined &&
      this.ctx.mmtActivator.isInstalled(instanceKey(draftId))
    )
  }

  /**
   * Which instance a connection previewing `previews` sees for the wire app
   * `appId`: the preview of a draft of that app, else `undefined` (the app
   * itself). Both kinds answer here — an edit draft previews under its live
   * app's id, a new-app draft under the id its manifest chose, which the
   * catalog lists as a DRAFT entry for the connections that preview it.
   *
   * @param appId - the wire app id the connection is looking at.
   * @param previews - the draft ids the connection opted in to.
   * @returns `draft.<id>`, or `undefined`.
   */
  previewInstance(appId: string, previews: ReadonlySet<string>): string | undefined {
    for (const draftId of previews) {
      if (this.get(draftId)?.appId === appId && this.previewable(draftId)) {
        return instanceKey(draftId)
      }
    }
    return undefined
  }

  /** The wire `DraftSummary` of one draft, or `undefined` when it is gone. */
  summary(draftId: string): DraftSummaryInit | undefined {
    const draft = this.get(draftId)
    return draft && toSummary(draft, this.previewable(draftId))
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * The draft for a dev chat in `scope`, created if there is none.
   *
   * A second call for the same scope returns the draft the first made, as v1's
   * dev turn did (it looked the draft up before creating one) — whether the
   * first is on disk or still being built. A draft's row is written — and the
   * draft visible to `get`, `list` and `forScope`, and announced (`CREATED`) —
   * only once it exists for good: an edit after its first build succeeded, a
   * new app once its directory is laid down. Until then it has only files, which
   * the boot scan removes if the host dies. Anything a failed create made is
   * removed before it throws.
   *
   * @param scope - `app:<appId>` (edit a local app) or `home` (a new app).
   * @returns the draft.
   * @throws when the scope names no editable app, or the first build fails.
   */
  async create(scope: string): Promise<Draft> {
    const target = targetOf(scope)
    if (!target) throw new Error(`drafts are created from an app or from home, not "${scope}"`)
    const existing = this.forScope(scope)
    if (existing) return existing
    const inFlight = this.creating.get(scope)
    if (inFlight) return await inFlight
    const run = this.materialize(target).finally(() => this.creating.delete(scope))
    this.creating.set(scope, run)
    return await run
  }

  /**
   * Rebuild the draft and swap its preview. One at a time per draft.
   *
   * @returns `ok`, or why not — a failed build keeps the previous preview.
   */
  async reload(draftId: string): Promise<DraftOutcome> {
    const refused = this.refusal(draftId)
    if (refused) return refused
    return await this.queues.run(draftId, async () => {
      if (!this.get(draftId)) return notFound(draftId)
      try {
        await this.rebuild(draftId)
      } catch (error) {
        const message = messageOf(error)
        this.announce(draftId, DraftStatus.FAILED, message)
        return { ok: false, error: message }
      }
      this.announce(draftId, DraftStatus.UPDATED)
      return { ok: true }
    })
  }

  /**
   * Remove a draft for good: its dev conversation (the session log stays as
   * the archive), its preview, its shadow data and its directory.
   */
  async discard(draftId: string): Promise<DraftOutcome> {
    const refused = this.refusal(draftId)
    if (refused) return refused
    return await this.queues.run(draftId, async () => {
      if (!this.get(draftId)) return notFound(draftId)
      await this.retire(draftId, DraftStatus.DISCARDED)
      return { ok: true }
    })
  }

  /** A dev-chat message reached the draft: count it, and it is no longer ready. */
  async noteMessage(draftId: string): Promise<void> {
    if (!this.get(draftId)) return
    await this.patch(draftId, (draft) => ({
      messageCount: draft.messageCount + 1,
      readyForReview: false,
    }))
    this.announce(draftId, DraftStatus.UPDATED)
  }

  /** The edit agent asked for review with every validator passing. */
  async markReady(draftId: string, summary: string): Promise<void> {
    if (!this.get(draftId)) return
    await this.patch(draftId, { readyForReview: true, summary })
    this.announce(draftId, DraftStatus.UPDATED)
  }

  /** Start the dev conversation over; the directory and preview stay. */
  async resetThread(draftId: string): Promise<void> {
    if (!this.get(draftId)) return
    await this.ctx.mmtAppAgents.reset(editScope(draftId))
    await this.restarted(draftId)
  }

  /**
   * `EditWorld.restarted`: the draft's conversation started over — a reset, or
   * the agent plane replacing a session it could not resume in the draft — so
   * its message count does too.
   */
  async restarted(draftId: string): Promise<void> {
    if (!this.get(draftId)) return
    await this.patch(draftId, { messageCount: 0 })
    this.announce(draftId, DraftStatus.UPDATED)
  }

  /**
   * A tap on a preview, run against its shadow instance (see `./tap.ts`) —
   * once per `clientCommandId`, by the live path's rule (`TapLedger`).
   *
   * @param instance - `draft.<id>`, as `previewInstance` answered.
   * @param request - the tap, with the wire app id the device sees.
   */
  tap(instance: string, request: UiActionRequest): Promise<UiActionResult> {
    return this.taps.once(instance, request.clientCommandId, () =>
      previewTap(this.ctx, instance, request),
    )
  }

  /**
   * Build the draft and validate it as the installer would — manifest, id
   * rule, build, stage validation — without touching the preview.
   *
   * @throws what fails, with a message for the edit agent.
   */
  async validate(draftId: string): Promise<void> {
    await this.build(draftId)
  }

  /**
   * `EditWorld.bind`: compose the `edit:<draftId>` agent's world on its own
   * layer — the edit tools, the guard on the preset's file tools, the prompt
   * section, the reload after a turn that wrote files. See `./edit/world.ts`.
   *
   * @throws when the draft does not exist.
   */
  async bind(agentCtx: Context, draftId: string): Promise<void> {
    await bindEditWorld(this.ctx, this, agentCtx, draftId)
  }

  /**
   * Make the draft the app: an edit is written back into the live app's
   * checkout and the app updated from it; a new app is written to
   * `<sourcesRoot>/<appId>` and installed. Then the draft is retired as
   * `discard` retires it. See `./promote.ts`.
   *
   * Decided now, finished later: an update can outlast any client's patience
   * (a pnpm resolve, a drain, a row restart), so the caller acknowledges on
   * acceptance and the ending arrives as `PROMOTED` or `FAILED`. The lock is
   * taken before this returns — a second promote, a reload or a discard asked
   * while it runs is refused.
   *
   * @returns `ok` with the running promote, or why it cannot start.
   */
  promote(draftId: string): PromoteStart {
    const draft = this.get(draftId)
    if (!draft) return notFound(draftId)
    if (this.promoting.has(draftId)) {
      return { ok: false, error: 'a promote is already running for this draft' }
    }
    if (!this.previewable(draftId)) {
      return { ok: false, error: 'the draft has no working preview; reload it first' }
    }
    const refused = promoteRefusal(this.ctx, draft, this.promotePaths(draftId))
    if (refused !== undefined) return { ok: false, error: refused }
    this.promoting.add(draftId)
    // Behind a reload already running for the draft; `reload` and `discard`
    // asked from here on are refused, so nothing queues behind it.
    const done = this.queues.run(draftId, async () => {
      let installed: InstalledApp
      try {
        // Asked again: a reload queued ahead of this one may have dropped it.
        if (!this.previewable(draftId)) {
          throw new Error('the draft lost its preview; reload it first')
        }
        installed = await promoteDraft(this.ctx, this.require(draftId), this.promotePaths(draftId))
      } catch (error) {
        this.promoting.delete(draftId)
        this.announce(draftId, DraftStatus.FAILED, messageOf(error))
        return
      }
      // The app is updated (or installed): whatever happens from here on is
      // bookkeeping, and the outcome is PROMOTED regardless.
      const promoted = this.require(draftId)
      try {
        await this.control.table('promotions').put(draftId, {
          draftId,
          appId: installed.appId,
          promotedAt: Date.now(),
          artifactHash: installed.artifactHash,
          ...(promoted.summary === undefined ? {} : { summary: promoted.summary }),
          messageCount: promoted.messageCount,
        })
        await this.end(draftId)
      } catch (error) {
        this.logger.warn('draft %s was promoted, but retiring it failed: %s', draftId, error)
      } finally {
        this.promoting.delete(draftId)
      }
      this.ctx.emit('moumantai/draft/changed', {
        draft: toSummary(promoted, false),
        status: DraftStatus.PROMOTED,
      })
    })
    return { ok: true, done }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Lay a new draft down, its row last; everything it made is removed if a step throws. */
  private async materialize(target: DraftTarget): Promise<Draft> {
    const draftId = crypto.randomUUID()
    const dir = this.dir(draftId)
    const now = Date.now()
    const draft: Draft = {
      draftId,
      kind: target.kind,
      ...(target.kind === 'edit' ? { appId: target.appId } : {}),
      messageCount: 0,
      readyForReview: false,
      createdAt: now,
      updatedAt: now,
    }
    try {
      if (target.kind === 'edit') {
        // The same rule the dev watcher uses: only a local checkout is a source
        // a promote can write back to.
        const record = this.ctx.mmtDirectory.get(target.appId)
        if (!record || linkedApps([record]).length === 0) {
          throw new Error(`"${target.appId}" is not installed from a local checkout`)
        }
        copySource(record.packageDir, dir)
        linkNodeModules(dir, path.join(record.packageDir, 'node_modules'))
        this.ctx.mmtDatabases.cloneInto(target.appId, instanceKey(draftId))
        const preview = await this.rebuild(draftId, draft)
        await this.control.table('drafts').put(draftId, { ...draft, preview })
      } else {
        fs.mkdirSync(dir, { recursive: true })
        // The host's own module tree: the SDK the host runs, and the toolchain
        // this package ships for new apps (`typescript`, `drizzle-kit`).
        const modules = hostModulesDir()
        if (modules) linkNodeModules(dir, modules)
        await this.control.table('drafts').put(draftId, draft)
      }
    } catch (error) {
      // Ended as a retired draft ends: nothing — a conversation included — may
      // outlive a draft that never existed for anyone. The caller hears why
      // the create failed, not why the cleanup did.
      await this.end(draftId).catch((cleanup: unknown) => {
        this.logger.warn('draft %s failed to create and was not torn down: %s', draftId, cleanup)
      })
      throw error
    }
    this.announce(draftId, DraftStatus.CREATED)
    return this.get(draftId) ?? draft
  }

  /**
   * Build the directory and bring the preview up on it.
   *
   * First time: migrate the shadow database in place (which also rolls a clone
   * forward), then mount the row. After that: `mmtActivator.update`, whose
   * `apply` migrates and restarts the row with the new config. Either way a
   * `view` lease proves the instance opens. A preview that fails anywhere past
   * the build — the migration, the mount, the update, the lease — is dropped
   * rather than left registered and broken; a build that fails keeps the old.
   *
   * @param draft - the draft's row; a create passes the one it has not stored yet.
   * @returns the preview config now mounted.
   */
  private async rebuild(draftId: string, draft = this.require(draftId)): Promise<PreviewConfig> {
    const key = instanceKey(draftId)
    const { config, migrations } = await this.build(draftId, draft)
    // A remembered answer belongs to the preview it ran on.
    this.taps.clear(key)
    const migrate = async (): Promise<void> => {
      this.ctx.mmtDatabases.create(key, migrations)
      await this.ctx.mmtDatabases.close(key)
    }
    try {
      const fiber = this.previews.get(draftId)
      if (fiber) {
        await this.ctx.mmtActivator.update(key, config, async () => {
          await migrate()
          await fiber.update(config)
        })
      } else {
        await migrate()
        await this.mount(draftId, config)
      }
      const lease = await this.ctx.mmtActivator.lease(key, 'view')
      lease.release()
    } catch (error) {
      await this.unmount(draftId)
      await this.patch(draftId, { preview: undefined })
      this.sweep(draftId)
      throw error
    }
    await this.patch(draftId, { appId: config.appId, preview: config })
    this.sweep(draftId, config.artifactHash)
    return config
  }

  /** Build and validate the draft directory; no other draft may claim its app id. */
  private build(draftId: string, draft = this.require(draftId)): Promise<PreviewBuild> {
    return buildPreview(
      this.ctx,
      draft,
      this.dir(draftId),
      (appId) => this.list().some((d) => d.draftId !== draftId && d.appId === appId),
      (hash) => this.noteArtifact(draftId, hash),
    )
  }

  private noteArtifact(draftId: string, hash: string): void {
    const own = this.artifacts.get(draftId) ?? new Set<string>()
    own.add(hash)
    this.artifacts.set(draftId, own)
  }

  /**
   * Remove the artifacts this draft wrote, except `keep` (the one its preview
   * now mounts) and any another owner still uses: an installed app's record or
   * mounted row, or another draft's preview or build — a hash names bytes, so
   * an unedited draft shares the live app's file. Best effort: a file that will
   * not go is logged. Runs inside the draft's queue (after a rebuild, at its
   * end), so no reload races it; a `validate` (not queued) that races it can at
   * worst lose its own artifact mid-check and report that as its failure.
   */
  private sweep(draftId: string, keep?: string): void {
    const own = this.artifacts.get(draftId)
    if (!own) return
    const used = new Set<string>()
    for (const record of this.ctx.mmtDirectory.list()) used.add(record.artifactHash)
    for (const row of this.ctx.mmtDirectory.listRows()) used.add(row.artifactHash)
    for (const draft of this.list()) {
      if (draft.draftId === draftId) continue
      const preview = draft.preview as PreviewConfig | undefined
      if (preview) used.add(preview.artifactHash)
    }
    for (const [other, hashes] of this.artifacts) {
      if (other !== draftId) for (const hash of hashes) used.add(hash)
    }
    for (const hash of [...own]) {
      if (hash === keep) continue
      own.delete(hash)
      if (used.has(hash)) continue
      try {
        this.ctx.mmtBuilds.remove(hash)
      } catch (error) {
        this.logger.warn('could not remove artifact %s of draft %s: %s', hash, draftId, error)
      }
    }
    if (own.size === 0) this.artifacts.delete(draftId)
  }

  /** Mount the preview row and wait for it to register with the activator. */
  private async mount(draftId: string, config: PreviewConfig): Promise<void> {
    const fiber = this.ctx.plugin(PreviewRow, config)
    this.previews.set(draftId, fiber)
    await fiber.await()
  }

  private async unmount(draftId: string): Promise<void> {
    const fiber = this.previews.get(draftId)
    this.previews.delete(draftId)
    await fiber?.dispose()
  }

  /** The end of a draft that is done with — discarded or promoted — then its announcement. */
  private async retire(draftId: string, status: DraftStatus): Promise<void> {
    const draft = this.require(draftId)
    await this.end(draftId)
    this.ctx.emit('moumantai/draft/changed', { draft: toSummary(draft, false), status })
  }

  private promotePaths(draftId: string): PromotePaths {
    return {
      dir: this.dir(draftId),
      rollback: path.join(this.root, ROLLBACK_DIR, draftId),
      sources: this.sources,
    }
  }

  /**
   * Drop everything a draft owns; idempotent.
   *
   * The row is the truth and the files are garbage: the preview, the dev
   * conversation (its session log stays as the archive), the instance's stored
   * state and the control row go first; the shadow data and the directory
   * after, best effort — a failure is logged, never thrown. A file left behind
   * has no row, which is exactly what the boot scan removes.
   */
  private async end(draftId: string): Promise<void> {
    const key = instanceKey(draftId)
    const scope = editScope(draftId)
    this.taps.clear(key)
    await this.unmount(draftId)
    const preview = this.get(draftId)?.preview as PreviewConfig | undefined
    if (preview) this.noteArtifact(draftId, preview.artifactHash)
    // Face state, mounts and refresh workers keyed on the instance go with it.
    this.ctx.emit('moumantai/app/removed', { appId: key })
    await this.ctx.mmtAppAgents.forget(scope)
    this.ctx.mmtChat.forget(scope)
    await this.forgetInstanceState(key)
    await this.control.table('drafts').delete(draftId)
    this.sweep(draftId)
    try {
      await this.ctx.mmtDatabases.close(key)
    } catch (error) {
      this.logger.warn('the shadow database of draft %s did not close: %s', draftId, error)
    }
    this.removeBestEffort(this.ctx.mmtDatabases.appDir(key))
    this.removeBestEffort(this.dir(draftId), true)
  }

  /** The instance's kv rows (`draft.<id>:*`) and its context row (`draft.<id>`). */
  private async forgetInstanceState(key: string): Promise<void> {
    const kv = this.ctx.mmtActivator.kvDomain.table('records')
    for (const [id] of [...kv.entries()]) {
      if (id.startsWith(`${key}:`)) await kv.delete(id)
    }
    await this.ctx.mmtActivator.contextDomain.table('records').delete(key)
  }

  /**
   * Remove a directory, logging instead of throwing. A draft directory
   * (`draftDir`) has its `node_modules` link unlinked first (`removeDraftDir`).
   */
  private removeBestEffort(dir: string, draftDir = false): void {
    try {
      if (draftDir) removeDraftDir(dir)
      else fs.rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      this.logger.warn('could not remove %s; the next boot retries: %s', dir, error)
    }
  }

  private require(draftId: string): Draft {
    const draft = this.get(draftId)
    if (!draft) throw new Error(`draft "${draftId}" not found`)
    return draft
  }

  /**
   * Merge `fields` into a draft's row — a no-op once the row is gone. Writes
   * are chained, each reading the row it replaces only when its turn comes:
   * two devices' messages landing together would otherwise both count from the
   * same stale row, and one would be lost.
   */
  private patch(
    draftId: string,
    fields: Partial<Draft> | ((draft: Draft) => Partial<Draft>),
  ): Promise<void> {
    const write = this.writes.then(async () => {
      const draft = this.get(draftId)
      if (!draft) return
      const changed = typeof fields === 'function' ? fields(draft) : fields
      await this.control
        .table('drafts')
        .put(draftId, { ...draft, ...changed, updatedAt: Date.now() })
    })
    this.writes = write.catch(() => undefined)
    return write
  }

  private announce(draftId: string, status: DraftStatus, error?: string): void {
    const draft = this.summary(draftId)
    if (!draft) return
    this.ctx.emit('moumantai/draft/changed', {
      draft,
      status,
      ...(error === undefined ? {} : { error }),
    })
  }

  /** Why `reload`/`discard` cannot start, or `undefined` when they can. */
  private refusal(draftId: string): DraftRefused | undefined {
    if (!this.get(draftId)) return notFound(draftId)
    if (this.promoting.has(draftId)) {
      return { ok: false, error: 'a promote is running for this draft; try again when it ends' }
    }
    return undefined
  }
}

/** What a dev chat in `scope` would draft, or `undefined` for no draftable scope. */
function targetOf(scope: string): DraftTarget | undefined {
  if (scope === HOME_SCOPE) return { kind: 'new-app' }
  const appId = scopeToAppId(scope)
  return appId ? { kind: 'edit', appId } : undefined
}

function notFound(draftId: string): DraftRefused {
  return { ok: false, error: `draft "${draftId}" not found` }
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default DraftsRuntime
