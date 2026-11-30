/**
 * The in-host installer: the one path by which an app becomes a loader row.
 *
 * `install(src)` is nine steps, in this order, and the order is the design:
 *
 *  1. `dsh plugin --profile <p> add <src>` — pnpm resolves the package and its
 *     dependencies into the profile tree (a local path lands as a `link:`, P5);
 *     Moumantai's build policy (`allowBuilds` + `onlyBuiltDependencies`) is
 *     merged in first, so pnpm runs the native builds instead of refusing them.
 *  2. read `package.json#moumantai` and gate the declared `sdk` range against the
 *     `@moumantai/app` this host ships — before anything is built or imported.
 *  3. build a content-hashed artifact inside the profile directory (P4, P11).
 *  4. stage-validate the artifact: spec shape, reserved `view_` names, face
 *     component graphs, and every action against a `ui: 'direct'` tool.
 *  5. create or migrate the database — on a COPY when the app already had one.
 *  6. create the loader row through the ROOT loader with the include's id (P3:
 *     `subtree.create` throws after activating), and flush the include's
 *     debounced write so `apps.cordis.yml` is on disk. The mounted app row
 *     registers its own per-app agent preset with `dsh-agent-preset-registry`
 *     (and retired revisions are reclaimed automatically).
 *  7. write the directory record LAST, so a record exists only for an app that
 *     is fully installed; an app asking for a capability the user has not
 *     granted lands in `staged` rather than `active`.
 *
 * `uninstall` mirrors it through `ctx.loader.remove(parent:rowId)` + `flush()`.
 *
 * @module @moumantai/runtime/app-installer
 */
import { MoumantaiRuntimeError } from '../errors.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { EntryOptions, EntryTree } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { AppRowConfig, appRowId } from '../app/config.ts'
import { readManifest, type MoumantaiManifest } from '@moumantai/app-tools'
import { profileDir as profileDirOf, profileName as profileNameOf } from './profile.ts'
import { ensureBuiltDependencies, ignoredBuildsHint } from './pnpm-workspace.ts'
import { DshCommandError, runDsh } from './dsh-cli.ts'
import { stageValidate } from './validate.ts'
import { removePreset, writePreset } from '../presets/index.ts'
import { schemaHashOf } from '../databases/index.ts'
import type { AppInstall } from '../domains/index.ts'
import type {} from '../events.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtInstaller: MmtInstaller
  }
}

/** Default location of the Moumantai-owned apps composition, relative to the profile. */
const APPS_INCLUDE_PATH = './moumantai/apps.cordis.yml'
/** The loader row id of the `cordis:include` that owns the apps composition. */
const APPS_INCLUDE_ROW = 'mmt-apps-include'
/**
 * The default deadline on one `dsh plugin add`. It has to expire before the CLI
 * stops waiting for the admin answer (`INSTALL_TIMEOUT_MS` in `@moumantai/cli`,
 * itself under the 300 s Node's `fetch` waits for response headers), with room
 * for the build and migration after it — otherwise the user reads a client-side
 * timeout instead of the install's own error.
 */
export const DEFAULT_INSTALL_TIMEOUT_MS = 240_000

/** The queue `dsh plugin add` runs on — not an app id, so no app's queue is it. */
const PROFILE_QUEUE = ':profile'

export const Config = z.object({
  /**
   * Optional legacy preset root; presets are now registered directly with
   * `dsh-agent-preset-registry` by each app row. Kept optional so existing
   * configs do not fail schema validation.
   */
  presetRoot: z.string().optional(),
  /** Row id of the `cordis:include` holding the apps composition. */
  includeRow: z.string().default(APPS_INCLUDE_ROW),
  /** Profile name for `dsh plugin --profile`; defaults to this row's own profile. */
  profile: z.string().optional(),
  /** Explicit `dsh` launcher path; only tests and unusual layouts need it. */
  dshBin: z.string().optional(),
  /** Hard timeout on one `dsh plugin` invocation; see {@link DEFAULT_INSTALL_TIMEOUT_MS}. */
  installTimeoutMs: z.number().int().positive().default(DEFAULT_INSTALL_TIMEOUT_MS),
})

type MmtInstallerConfig = z.infer<typeof Config>

/**
 * What an install or update hands back: the directory record, plus the
 * authoring warnings THIS build produced.
 *
 * `warnings` is deliberately not a field of {@link AppInstall}. The record is
 * what the directory persists and what `app list` reads back forever; a warning
 * describes one build of one source tree, so storing it would keep telling the
 * user about an artifact that no longer exists. Carrying it on the result
 * instead means the admin API can put it in the install response, the CLI can
 * print it under the line that says the app installed, and it evaporates after
 * that — which is the whole life it should have.
 *
 * Additive: every existing caller reads {@link AppInstall} fields off this and
 * is unaffected.
 */
export interface InstalledApp extends AppInstall {
  /** Bundler + SDK authoring findings for this build; never a refusal. */
  warnings: string[]
}

/** Options for {@link MmtInstaller.install}. */
interface InstallOptions {
  /** Grant every requested capability instead of parking the app in `staged`. */
  approve?: boolean
}

/** Options for {@link MmtInstaller.uninstall}. */
interface UninstallOptions {
  /** Leave `$DSH_HOME/moumantai/apps/<id>` in place. */
  keepData?: boolean
}

/** The installer needs a profile, and there is none outside a loader boot. */
class NoProfileError extends MoumantaiRuntimeError {
  readonly code = 'NO_PROFILE'
  constructor() {
    super('the installer must run inside a dsh profile boot (no profile directory on ctx.baseUrl)')
    this.name = 'NoProfileError'
  }
}

/**
 * `loader.create` filed the app's row under an id nobody asked for.
 *
 * The row id is an ADDRESS, not a label: `update` and `remove` find a row by
 * `include:<include>:<rowId>` and by nothing else. `EntryTree.create` publishes
 * its options as `Omit<EntryOptions, 'id'>` while `ensureId()` honours a
 * supplied id, so the installer passes one through a cast. If a DSH bump ever
 * stops honouring it, the cast keeps compiling and every app silently gets a
 * random id: the install looks fine, and the next update or uninstall of that
 * app quietly does nothing. Comparing the id `create` RETURNS turns that into a
 * failure at the install that caused it.
 */
export class RowIdNotHonouredError extends MoumantaiRuntimeError {
  readonly code = 'ROW_ID_NOT_HONOURED'
  constructor(
    readonly requested: string,
    readonly assigned: string,
  ) {
    super(
      `the loader filed this app's row as "${assigned}" instead of the requested "${requested}"; ` +
        'a row the installer cannot address is a row `app update` and `app uninstall` will ' +
        'never find, so this DSH pin no longer honours `EntryTree.create({ id })`',
    )
    this.name = 'RowIdNotHonouredError'
  }
}

/** The apps `cordis:include` row is missing, so no app row can be written. */
export class MissingIncludeError extends MoumantaiRuntimeError {
  readonly code = 'MISSING_INCLUDE'
  constructor(readonly rowId: string) {
    super(`loader row "${rowId}" (cordis:include over ${APPS_INCLUDE_PATH}) is not mounted`)
    this.name = 'MissingIncludeError'
  }
}

/** An `EntryTree` backed by a file, with the include's own journal flush. */
type IncludeTree = EntryTree & { filename?: string; flush?: () => Promise<unknown> }

/**
 * The package could not be brought into the profile.
 *
 * One code for every way step 1 fails — a `dsh plugin add` that exited
 * non-zero, a source that installed nothing identifiable, a package that is not
 * where pnpm should have put it — because from a caller's point of view they are
 * the same outcome: this source is not installable here. The underlying failure
 * is attached rather than flattened into the message, so `DshCommandError`'s
 * launcher transcript is still there for whoever has to read it.
 */
export class PackageInstallFailedError extends MoumantaiRuntimeError {
  readonly code = 'PACKAGE_INSTALL_FAILED'
  constructor(
    readonly src: string,
    readonly cause: unknown,
  ) {
    super(
      `could not install "${src}" into the profile: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
    this.name = 'PackageInstallFailedError'
  }
}

/**
 * The installer writes presets somewhere `dsh-agent-presets` never looks.
 *
 * This is the failure the whole preset design is most exposed to, and it is
 * completely silent: every install succeeds, every preset file lands on disk,
 * and every app agent then falls back to Home's world with a single
 * `logger.warn` from the binding. Two config blocks in two different rows have
 * to name the same directory, and nothing else checks that they do.
 */
export class PresetRootNotScannedError extends MoumantaiRuntimeError {
  readonly code = 'PRESET_ROOT_NOT_SCANNED'
  constructor(
    readonly presetRoot: string,
    readonly scanned: readonly string[],
  ) {
    super(
      `mmt-installer presetRoot ${JSON.stringify(presetRoot)} is not one of the roots ` +
        `dsh-agent-presets scans (${scanned.map((r) => JSON.stringify(r)).join(', ') || 'none'}); ` +
        'presets written there would never be discovered and every app agent would ' +
        'silently fall back to the Home preset',
    )
    this.name = 'PresetRootNotScannedError'
  }
}

/**
 * Fail loud when the two rows disagree about where presets live.
 *
 * `roots` is the roster's DERIVED list (shipped root, configured roots, user
 * root) rather than its `config.roots`, which is what makes it the right thing
 * to compare against. Paths are compared after resolution and case-folded on
 * Windows, where `C:\…` and `c:\…` are the same directory.
 *
 * @param presetRoot - the directory this installer writes presets into.
 * @param roots - `ctx.agentPresets.roots`.
 * @throws {PresetRootNotScannedError} when the directory is not scanned.
 */
export function assertPresetRootScanned(
  presetRoot: string,
  roots: readonly { path: string }[],
): void {
  const scanned = roots.map((root) => root.path)
  const same = (a: string, b: string): boolean => {
    const left = path.resolve(a)
    const right = path.resolve(b)
    return process.platform === 'win32'
      ? left.toLowerCase() === right.toLowerCase()
      : left === right
  }
  if (scanned.some((root) => same(root, presetRoot))) return
  throw new PresetRootNotScannedError(presetRoot, scanned)
}

export class MmtInstaller extends Service {
  // `agentPresets` is injected for ONE reason: to prove at construction that
  // this row's `presetRoot` is a directory the roster actually scans. See
  // `assertPresetRootScanned`.
  static inject = ['mmtDirectory', 'mmtBuilds', 'mmtDatabases', 'mmtActivator', 'loader']
  static Config = Config

  private readonly config: MmtInstallerConfig
  /** Per app (and {@link PROFILE_QUEUE}), the settled tail of its chain. */
  private readonly queues = new Map<string, Promise<void>>()

  constructor(ctx: Context, config: MmtInstallerConfig) {
    super(ctx, 'mmtInstaller')
    this.config = config
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  /**
   * Install one app from a local directory, a git spec, or a registry name.
   *
   * @param src - anything `pnpm add` accepts; a local path must be absolute.
   * @param options - whether to auto-grant the requested capabilities.
   * @returns the install record now in the directory, with this build's
   *   authoring warnings attached (never persisted — see {@link InstalledApp}).
   */
  async install(src: string, options: InstallOptions = {}): Promise<InstalledApp> {
    const resolved = await this.resolvePackage(src)
    return await this.serialized(resolved.manifest.id, () =>
      this.installLocked(src, options, resolved),
    )
  }

  /** {@link install} once the app's id is known and its queue is ours. */
  private async installLocked(
    src: string,
    options: InstallOptions,
    resolved: ResolvedPackage,
  ): Promise<InstalledApp> {
    const profile = this.profile()
    const { packageName, packageDir, manifest, version, manifestDigest } = resolved
    const appId = manifest.id
    this.ctx.mmtDirectory.assertSdk(appId, manifest.sdk)

    // Already in the directory? Then this is an UPDATE and has to take the
    // update path, which drains the live generation, copies the database,
    // migrates the COPY and swaps it with a `.bak` left behind.
    //
    // Falling through instead reached `mmtDatabases.create(appId, …)`, whose
    // first act is to close the open handle and run `migrate()` against the
    // live file — the handle the warm generation opened at activation and still
    // holds. Every tool and face for that app then threw
    // `The database connection is not open` until idle eviction (ten minutes,
    // which never arrives while the app is being used) or a host restart. The
    // loader row does not save it: the config is deep-equal, so cordis skips
    // the restart.
    //
    // `moumantai app install <same src>` is the ordinary way in, and `POST
    // /apps` has no already-installed guard of its own — unlike the update
    // route, which requires the app to exist.
    if (this.ctx.mmtDirectory.get(appId)) {
      return await this.updateLocked(appId, { ...options, src }, resolved)
    }

    const built = await this.ctx.mmtBuilds.build(packageDir)
    const validated = await stageValidate(appId, built.artifact)
    // Both halves: the bundler's own warnings and the SDK's authoring
    // guidance. Neither refuses an install; both are things only the author can
    // fix, so both have to reach them — the log for an operator watching the
    // host, and the returned result for the person who just typed the command.
    const warnings = [...built.warnings, ...validated.warnings]
    this.reportWarnings(appId, warnings)

    const migrationsDir = migrationsDirOf(packageDir)
    const dbSchemaHash = schemaHashOf(migrationsDir)
    if (migrationsDir) {
      this.ctx.mmtDatabases.create(appId, migrationsDir)
      await this.ctx.mmtDatabases.close(appId)
    }

    const grants = options.approve
      ? [...manifest.capabilities]
      : this.ctx.mmtDirectory.grants(appId)
    const missing = manifest.capabilities.filter((cap) => !grants.includes(cap))

    if (this.config.presetRoot) {
      await writePreset(this.config.presetRoot, appId, {
        displayName: manifest.displayName,
        description: manifest.description,
        grants,
      })
    }

    const now = Date.now()
    const record: AppInstall = {
      appId,
      packageName,
      packageDir,
      version,
      displayName: manifest.displayName,
      description: manifest.description,
      icon: manifest.icon,
      color: manifest.color,
      sourceKind: sourceKindOf(src),
      source: src,
      artifact: built.artifact,
      artifactHash: built.artifactHash,
      manifestDigest,
      dbSchemaHash,
      sdk: manifest.sdk,
      requestedCapabilities: [...manifest.capabilities],
      grantedCapabilities: grants,
      presetCapabilities: grants,
      // NAMES only. The values live in the credentials provider; the record is
      // what lets `mmtDirectory.readiness()` say which references are unset
      // without importing the artifact again.
      secrets: validated.secrets,
      settingsVersion: manifest.settingsVersion,
      state: missing.length ? 'staged' : 'active',
      installedAt: now,
      updatedAt: now,
    }
    await this.createRow(rowConfigFor(record, manifest))
    // Last: a step that throws above leaves no record of an app with no row.
    await this.ctx.mmtDirectory.put(record)
    if (options.approve) await this.ctx.mmtDirectory.putGrants(appId, grants)
    this.ctx
      .logger('mmt-installer')
      .info('installed %s from %s into profile %s', appId, src, profile)
    // Spread, not mutated: `record` is the object already handed to the
    // directory, and attaching a build-scoped field to it would be the one way
    // a warning could end up persisted.
    return { ...record, warnings }
  }

  /**
   * Run `work` once every earlier install, update or uninstall of the same app
   * has settled, whether it succeeded or not. Different apps never wait on
   * each other.
   *
   * Two writers reach `update` for one app without knowing about each other —
   * the dev watcher's debounced rebuild and a manual `app update` or a draft
   * promote. `mmtActivator.update` already serializes the swap itself, but
   * everything before it does not: interleaved, the two run concurrent
   * `dsh plugin add`s on one profile, each builds its record from a `previous`
   * the other is about to replace, and whichever build finishes LAST swaps in
   * — which need not be the newer source.
   *
   * @param appId - the app the work touches.
   * @param work - the unlocked body; it must not call back into a public method.
   * @returns what `work` returns.
   */
  private serialized<T>(appId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(appId) ?? Promise.resolve()).then(work)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(appId, tail)
    void tail.then(() => {
      if (this.queues.get(appId) === tail) this.queues.delete(appId)
    })
    return run
  }

  /**
   * Log the SDK validator's non-fatal findings.
   *
   * Authoring guidance, not policy: a compact face that will not fit a watch
   * screen, or an image `fit` the catalog does not know, still installs. It has
   * to be SAID, though — the renderer that drops it cannot report anything, so
   * silence here is how an author never learns.
   *
   * The log alone was that silence: an author running `moumantai app install`
   * never sees the host's log. This is the operator's copy; the author's copy
   * rides back on {@link InstalledApp.warnings}, through the install response,
   * to the terminal that asked.
   *
   * @param appId - the app being installed or updated.
   * @param warnings - the lines from `stageValidate`.
   */
  private reportWarnings(appId: string, warnings: readonly string[]): void {
    if (warnings.length === 0) return
    const logger = this.ctx.logger('mmt-installer')
    for (const warning of warnings) logger.warn('%s: %s', appId, warning)
  }

  /**
   * Re-resolve, rebuild and swap one installed app in place.
   *
   * The exclusive part — draining leases, disposing the live generation, running
   * the migration, updating the loader row — belongs to the activator; this
   * method supplies the new config and the `apply` callback (contract §3/§4).
   *
   * @param appId - the app to update.
   * @param options - `src` overrides the recorded source (a moved checkout).
   * @returns the new install record, with this build's authoring warnings
   *   attached (never persisted — see {@link InstalledApp}).
   */
  async update(
    appId: string,
    options: { src?: string; approve?: boolean } = {},
  ): Promise<InstalledApp> {
    return await this.serialized(appId, () => this.updateLocked(appId, options))
  }

  /**
   * {@link update} with the app's queue already held. `resolved` is the package
   * an `install` of an installed app already added, so it is not added twice.
   */
  private async updateLocked(
    appId: string,
    options: { src?: string; approve?: boolean },
    resolved?: ResolvedPackage,
  ): Promise<InstalledApp> {
    const previous = this.ctx.mmtDirectory.require(appId)
    const src = options.src ?? previous.source
    const { packageName, packageDir, manifest, version, manifestDigest } =
      resolved ?? (await this.resolvePackage(src))
    if (manifest.id !== appId) {
      throw new Error(`package at ${src} declares app id "${manifest.id}", not "${appId}"`)
    }
    this.ctx.mmtDirectory.assertSdk(appId, manifest.sdk)

    const built = await this.ctx.mmtBuilds.build(packageDir)
    const validated = await stageValidate(appId, built.artifact)
    // Both halves, same as `install`: the bundler's own warnings and the SDK's
    // authoring guidance. An update is where an author lands most often, so it
    // is the path that most needs to answer back.
    const warnings = [...built.warnings, ...validated.warnings]
    this.reportWarnings(appId, warnings)

    const migrationsDir = migrationsDirOf(packageDir)
    const dbSchemaHash = schemaHashOf(migrationsDir)

    const granted = options.approve
      ? [...manifest.capabilities]
      : this.ctx.mmtDirectory.grants(appId)
    // A capability the new manifest dropped loses its grant here rather than
    // lingering as an unrequested permission the preset would still compose.
    const requested = new Set<string>(manifest.capabilities)
    const grants = granted.filter((cap) => requested.has(cap))
    // One the user has not granted parks the app in `staged`: the row keeps
    // running on the grants it had, and nothing new is exposed until `approve()`.
    const state = manifest.capabilities.some((cap) => !granted.includes(cap)) ? 'staged' : 'active'

    const record: AppInstall = {
      ...previous,
      packageName,
      packageDir,
      version,
      displayName: manifest.displayName,
      description: manifest.description,
      icon: manifest.icon,
      color: manifest.color,
      source: src,
      sourceKind: sourceKindOf(src),
      artifact: built.artifact,
      artifactHash: built.artifactHash,
      manifestDigest,
      dbSchemaHash,
      sdk: manifest.sdk,
      requestedCapabilities: [...manifest.capabilities],
      grantedCapabilities: grants,
      // Re-read from the NEW artifact: an update that drops a secret must not
      // leave the app permanently `needs-setup` for a name it no longer asks for.
      secrets: validated.secrets,
      settingsVersion: manifest.settingsVersion,
      state,
      updatedAt: Date.now(),
    }

    const next = rowConfigFor(record, manifest)
    const schemaChanged = dbSchemaHash !== previous.dbSchemaHash

    let final: AppInstall = record
    await this.ctx.mmtActivator.update(appId, next, async () => {
      if (schemaChanged && migrationsDir) {
        this.ctx.mmtDatabases.migrateCopyAndSwap(appId, migrationsDir)
      }
      await this.ctx.loader.update(this.rowPath(appId), { config: next })
      // What the host remembers about the app moves only once the new
      // generation is in, so a failed update leaves the previous grants, record
      // and preset. INSIDE the update, too, so a `moumantai/app/updated`
      // listener that reads the directory sees the new record, never the old.
      if (options.approve) await this.ctx.mmtDirectory.putGrants(appId, grants)
      if (this.config.presetRoot) {
        const written = await writePreset(
          this.config.presetRoot,
          appId,
          { displayName: manifest.displayName, description: manifest.description, grants },
          previous.presetCapabilities,
        )
        final = { ...record, presetCapabilities: written.capabilities }
      } else {
        final = { ...record, presetCapabilities: [...grants] }
      }
      await this.ctx.mmtDirectory.put(final)
    })
    return { ...final, warnings }
  }

  /**
   * Remove one app: its loader row, its preset, its record, and (unless kept) its data.
   *
   * @param appId - the app to remove.
   * @param options - `keepData` leaves the database and domains on disk.
   * @returns whether an install record existed.
   */
  async uninstall(appId: string, options: UninstallOptions = {}): Promise<boolean> {
    return await this.serialized(appId, () => this.uninstallLocked(appId, options))
  }

  /** {@link uninstall} with the app's queue already held. */
  private async uninstallLocked(appId: string, options: UninstallOptions): Promise<boolean> {
    const rowId = appRowId(appId)
    const parent = this.includeEntryId()
    const include = this.includeTree()
    if (include.store[rowId]) {
      await this.ctx.loader.remove(`${parent}:${rowId}`)
    }
    await include.flush?.()

    if (this.config.presetRoot) removePreset(this.config.presetRoot, appId)
    await this.ctx.mmtDatabases.close(appId)
    if (!options.keepData) {
      fs.rmSync(this.ctx.mmtDatabases.appDir(appId), { recursive: true, force: true })
    }
    const had = await this.ctx.mmtDirectory.remove(appId)
    this.ctx.emit('moumantai/app/removed', { appId })
    return had
  }

  /**
   * Grant every capability a staged app requested and make it active,
   * regenerating the preset when the capability set moved.
   *
   * Serialized with install/update/uninstall of the same app: it reads the
   * record and rewrites the preset and the row, so interleaved with an update
   * it would write grants against a record the update is about to replace.
   *
   * @param appId - the app to approve.
   * @returns the capabilities now granted.
   */
  async approve(appId: string): Promise<string[]> {
    return await this.serialized(appId, () => this.approveLocked(appId))
  }

  /** {@link approve}'s body; the caller holds the app's queue. */
  private async approveLocked(appId: string): Promise<string[]> {
    const before = this.ctx.mmtDirectory.require(appId)
    const granted = await this.ctx.mmtDirectory.approve(appId)
    const capabilitiesChanged =
      before.presetCapabilities === undefined ||
      before.presetCapabilities.length !== granted.length ||
      before.presetCapabilities.some((cap) => !granted.includes(cap))
    if (this.config.presetRoot) {
      await writePreset(
        this.config.presetRoot,
        appId,
        { displayName: before.displayName, description: before.description, grants: granted },
        before.presetCapabilities,
      )
    }
    const after = this.ctx.mmtDirectory.require(appId)
    await this.ctx.mmtDirectory.put({ ...after, presetCapabilities: [...granted] })
    if (capabilitiesChanged) {
      // The row carries `grants`, and both the app's preset registration and
      // the agent binding's allow-list derive from them — `fiber.update` with a
      // deep-equal config is a no-op, so an unchanged set changes nothing (P11).
      await this.ctx.loader.update(this.rowPath(appId), { config: rowConfigFor(after, after) })
    }
    return granted
  }

  /** The full loader path of one app's row, e.g. `include:mmt-apps-include:mmt-app-notes`. */
  rowPath(appId: string): string {
    return `${this.includeEntryId()}:${appRowId(appId)}`
  }

  /** Absolute path of the composition file app rows live in. */
  appsFile(): string {
    return path.resolve(this.profileDir(), APPS_INCLUDE_PATH)
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private profileDir(): string {
    const dir = profileDirOf(this.ctx)
    if (!dir) throw new NoProfileError()
    return dir
  }

  private profile(): string {
    const name = this.config.profile ?? profileNameOf(this.ctx)
    if (!name) throw new NoProfileError()
    return name
  }

  /** The full loader id of the apps include row, resolved from the root loader (P3). */
  private includeEntryId(): string {
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.id === this.config.includeRow) return entry.id
    }
    throw new MissingIncludeError(this.config.includeRow)
  }

  private includeTree(): IncludeTree {
    const entry = this.ctx.loader.resolve(this.includeEntryId())
    const subtree = entry.subtree as IncludeTree | undefined
    if (!subtree) throw new MissingIncludeError(this.config.includeRow)
    return subtree
  }

  /** Create one app row through the ROOT loader; `subtree.create` throws (P3). */
  private async createRow(config: AppRowConfig): Promise<void> {
    const parent = this.includeEntryId()
    const include = this.includeTree()
    const rowId = appRowId(config.appId)
    if (include.store[rowId]) {
      await this.ctx.loader.update(`${parent}:${rowId}`, { config })
    } else {
      // `EntryTree.create` types its options as `Omit<EntryOptions, 'id'>`, but
      // `ensureId()` honours a supplied `id` and only invents one when it is
      // absent. A STABLE id is the whole point here — it is what `update` and
      // `remove` address later (P3) — so the cast records that the published
      // type is narrower than the behaviour, rather than accepting a random id.
      const options = { id: rowId, name: '@moumantai/runtime/app', config } as unknown as Omit<
        EntryOptions,
        'id'
      >
      // `create` answers with the id it actually assigned, which is the only
      // evidence the cast above is still true. Checking it costs a comparison
      // and converts a silent, permanent drift into one loud install failure.
      const assigned = await this.ctx.loader.create(options, parent)
      // `create` answers with the id it actually assigned, QUALIFIED by the
      // tree it landed in (`<include>:<rowId>`) — bare only at the root. The
      // last segment is the id we asked for, and that is the claim being
      // checked: comparing the whole string fires on every healthy install.
      if (assigned.slice(assigned.lastIndexOf(':') + 1) !== rowId) {
        throw new RowIdNotHonouredError(rowId, assigned)
      }
    }
    // `EntryTree.create`/`update` already commit to the Include journal; flush
    // awaits persistence to disk.
    await include.flush?.()
  }

  /** Add `src` to the profile, then read the manifest of what it installed. */
  private async resolvePackage(src: string): Promise<ResolvedPackage> {
    const { packageName, packageDir } = await this.addPackage(src)
    return { ...readManifest(packageDir), packageName, packageDir }
  }

  /**
   * Run `dsh plugin add` and find the package it installed.
   *
   * The name comes from the source, never from a diff of the profile manifest
   * across the call: a re-add of the same spec changes nothing there, and a
   * concurrent add of another app changes it under this one (see
   * {@link installedName}). One add runs at a time per profile, because pnpm
   * rewrites the profile manifest and lockfile whole.
   */
  private addPackage(src: string): Promise<{ packageName: string; packageDir: string }> {
    return this.serialized(PROFILE_QUEUE, () => this.addPackageLocked(src))
  }

  /** {@link addPackage} with the profile's queue held. */
  private async addPackageLocked(
    src: string,
  ): Promise<{ packageName: string; packageDir: string }> {
    const dir = this.profileDir()
    ensureBuiltDependencies(dir)
    try {
      await runDsh(['plugin', '--profile', this.profile(), 'add', src], {
        dshBin: this.config.dshBin,
        cwd: dir,
        timeoutMs: this.config.installTimeoutMs,
      })
    } catch (error) {
      // A failed `dsh plugin add` is a pnpm resolution failure nine times out
      // of ten, and the launcher's output is the only thing that says which.
      // It is mapped rather than rethrown so a caller sees ONE code for "this
      // source could not be installed" and still has the transcript attached.
      // A build pnpm refused — an app bringing a new build-script dependency —
      // is named up front, with where to approve it.
      const hint =
        error instanceof DshCommandError ? ignoredBuildsHint(error.output, dir) : undefined
      throw new PackageInstallFailedError(
        src,
        hint === undefined || !(error instanceof Error)
          ? error
          : new Error(`${hint}\n${error.message}`, { cause: error }),
      )
    }
    const packageName = installedName(src, readProfileDependencies(dir))
    if (!packageName) {
      throw new PackageInstallFailedError(
        src,
        new Error(
          `could not determine which package "${src}" installed into profile ${this.profile()}`,
        ),
      )
    }
    const installed = path.join(dir, 'node_modules', ...packageName.split('/'))
    if (!fs.existsSync(installed)) {
      throw new PackageInstallFailedError(
        src,
        new Error(`"${packageName}" is not present at ${installed} after \`dsh plugin add\``),
      )
    }
    return { packageName, packageDir: fs.realpathSync(installed) }
  }
}

/**
 * A package's Drizzle migrations directory, or `undefined` for a db-less app.
 *
 * @param packageDir - the package (or draft) directory.
 * @returns `<packageDir>/drizzle` when it carries a journal.
 */
export function migrationsDirOf(packageDir: string): string | undefined {
  const dir = path.join(packageDir, 'drizzle')
  return fs.existsSync(path.join(dir, 'meta', '_journal.json')) ? dir : undefined
}

/** A package added to the profile, with its manifest read. */
type ResolvedPackage = { packageName: string; packageDir: string } & ReturnType<typeof readManifest>

/** The display fields a row config takes from a manifest — or from a record, which has them. */
type RowDisplay = Pick<
  MoumantaiManifest,
  'displayName' | 'description' | 'icon' | 'color' | 'settingsVersion' | 'sdk'
>

/** The build facts a row config is made of, beside the manifest. */
export interface RowBuild {
  appId: string
  packageName: string
  packageDir: string
  artifact: string
  artifactHash: string
  dbSchemaHash: string
  grantedCapabilities: readonly string[]
  /** A draft preview's instance key; the installer never sets it. */
  instance?: string
}

/**
 * The row config one build of one app produces.
 *
 * The installer writes it into `apps.cordis.yml`, and the drafts plane mounts a
 * preview with it (plus `instance`) — one builder, so a preview can never drift
 * from the row its app would get.
 *
 * @param build - the install record, or a draft build's equivalent facts.
 * @param manifest - where the display fields come from: the build's manifest,
 *   or an install record.
 * @returns the parsed row config.
 */
export function rowConfigFor(build: RowBuild, manifest: RowDisplay): AppRowConfig {
  return AppRowConfig.parse({
    appId: build.appId,
    package: build.packageName,
    packageDir: build.packageDir,
    artifact: build.artifact,
    artifactHash: build.artifactHash,
    dbSchemaHash: build.dbSchemaHash,
    displayName: manifest.displayName,
    description: manifest.description,
    icon: manifest.icon,
    color: manifest.color,
    grants: [...build.grantedCapabilities],
    settingsVersion: manifest.settingsVersion,
    sdk: manifest.sdk,
    ...(build.instance === undefined ? {} : { instance: build.instance }),
  })
}

function readProfileDependencies(profileDir: string): Record<string, string> {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    return pkg.dependencies ?? {}
  } catch {
    return {}
  }
}

/**
 * The name of the package `dsh plugin add <src>` installed, read off the
 * source rather than off the change the add made:
 *
 *  - a local path names itself, in its own `package.json`;
 *  - pnpm saves a git, tarball or alias spec VERBATIM as the dependency's value
 *    (measured on pnpm 11.3), so the dependency holding exactly `src` is it;
 *  - a registry spec starts with the name (`name`, `name@range`,
 *    `@scope/name@range`).
 *
 * @param src - the spec handed to `dsh plugin add`.
 * @param dependencies - the profile manifest's `dependencies` after the add.
 * @returns the package name, or `undefined` when none of the three applies.
 */
export function installedName(
  src: string,
  dependencies: Readonly<Record<string, string>>,
): string | undefined {
  if (sourceKindOf(src) === 'local') {
    try {
      const dir = src.replace(/^(file|link):/, '')
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        name?: string
      }
      return pkg.name
    } catch {
      return undefined
    }
  }
  const saved = Object.keys(dependencies).find((name) => dependencies[name] === src)
  if (saved !== undefined) return saved
  const named = /^(@[^/@:]+\/[^/@:]+|[^/@:]+)(?:@|$)/.exec(src)?.[1]
  return named !== undefined && Object.hasOwn(dependencies, named) ? named : undefined
}

function sourceKindOf(src: string): 'local' | 'git' | 'registry' {
  if (/^(git\+|github:|https?:\/\/.*\.git)/.test(src) || /\.git(#|$)/.test(src)) return 'git'
  if (
    path.isAbsolute(src) ||
    src.startsWith('.') ||
    src.startsWith('file:') ||
    src.startsWith('link:')
  )
    return 'local'
  return 'registry'
}

export default MmtInstaller
