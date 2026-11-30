/**
 * The installed-app catalog: durable install metadata plus the live set of
 * mounted `mmt-app-*` rows.
 *
 * Two halves that answer different questions:
 *
 *  - the **record** (`directoryDomain.app_installs`) is what the installer wrote
 *    and survives a restart — capabilities requested and granted, hashes, state,
 *    the `sdk` range;
 *  - the **row** (`registerRow`) is what the loader currently has mounted, and
 *    exists only while that row's fiber does.
 *
 * Nothing here imports an artifact or mounts a fiber: listing 100 apps must cost
 * 100 record reads, which is what keeps boot O(catalog) rather than O(code).
 *
 * On top of both sits `readiness()`, which is neither: it answers "could this
 * app run right now" by asking `ctx.credentials` for each secret the record
 * says the app declares. That answer is computed on every call and never
 * stored, so a credential edited outside the process is reflected immediately
 * — see {@link AppReadiness}.
 *
 * @module @moumantai/runtime/app-directory
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { directoryDomain, type AppInstall, type AppInstallState } from '../domains/index.ts'
import type { AppRowConfig } from '../app/config.ts'
import { credentialName } from '../capabilities/index.ts'
import { installedSdkVersion, sdkRangeAdmits } from '../app/sdk-range.ts'
import { AppNotInstalledError, MoumantaiRuntimeError, SdkRangeError } from '../errors.ts'
import type {} from '../events.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtDirectory: AppDirectory
  }
}

/**
 * One declared secret an app is still missing.
 *
 * `ref` is the environment-variable name the value lives behind — never the
 * value: this whole shape crosses the admin API and reaches a terminal.
 */
export interface MissingSecret {
  /** The name the app's spec declared, e.g. `API_KEY`. */
  secret: string
  /** The credential reference it resolves through, e.g. `MOUMANTAI_NOTES_API_KEY`. */
  ref: string
}

/**
 * Whether an app can be activated right now, and what is standing in the way.
 *
 * Computed on every call, never stored: `AppInstallState` is the durable
 * lifecycle (the installer's staging, a disable, a repair), while readiness is
 * a question about the world outside the record — has the user granted the
 * capabilities, and is there a value behind each declared secret. Storing it
 * would mean a credential set in `.credentials.yaml` by hand left a stale
 * `needs-setup` behind forever.
 *
 * Readiness never OVERRULES the record. A stored state that already says the
 * app cannot run — `disabled`, `needs-repair` — passes straight through, so a
 * disabled app with every secret set can never read `active` and invite a
 * launcher to lease it. Only a stored `active` is worth asking the credential
 * store about; the two answers that are not stored states at all
 * (`needs-approval`, `needs-setup`) are derived from `staged` and from the
 * secrets.
 */
export interface AppReadiness {
  /**
   * `needs-approval` for a `staged` record; `needs-setup` when a stored-`active`
   * app has a declared secret that resolves to nothing; `active` when it has
   * none left. `disabled` and `needs-repair` are the stored state, verbatim.
   */
  state: 'needs-approval' | 'needs-setup' | 'active' | Exclude<AppInstallState, 'staged' | 'active'>
  /** Empty unless `state` is `needs-setup`. */
  missing: MissingSecret[]
}

/** A secret was offered for an app that never declared it. */
export class SecretNotDeclaredError extends MoumantaiRuntimeError {
  readonly code = 'SECRET_NOT_DECLARED'
  constructor(
    readonly appId: string,
    readonly secret: string,
    readonly declared: readonly string[],
  ) {
    super(
      `SECRET_NOT_DECLARED: app "${appId}" declares no secret "${secret}" ` +
        `(it declares ${declared.map((s) => JSON.stringify(s)).join(', ') || 'none'})`,
    )
    this.name = 'SecretNotDeclaredError'
  }
}

/**
 * A declared secret whose `MOUMANTAI_<APP>_<NAME>` is not a credential
 * reference (a POSIX identifier). `stageValidate` refuses such an app, so this
 * only surfaces for a record written before that check, or by hand.
 */
export class SecretRefInvalidError extends MoumantaiRuntimeError {
  readonly code = 'SECRET_REF_INVALID'
  constructor(
    readonly appId: string,
    readonly secret: string,
    readonly ref: string,
  ) {
    super(
      `SECRET_REF_INVALID: secret "${secret}" of app "${appId}" resolves through ` +
        `"${ref}", which is not a valid credential reference`,
    )
    this.name = 'SecretRefInvalidError'
  }
}

/** A secret was offered with an empty value; use the credential store's `unset`. */
export class EmptySecretError extends MoumantaiRuntimeError {
  readonly code = 'EMPTY_SECRET'
  constructor(readonly secret: string) {
    super(`EMPTY_SECRET: "${secret}" needs a non-empty value`)
    this.name = 'EmptySecretError'
  }
}

export const name = 'mmt-directory'
// `credentials` is here for readiness alone: the directory resolves each
// declared secret's reference to answer "can this app run", and commits one
// through `setSecret`. It never reads a value for any other purpose and never
// keeps one.
export const inject = ['storageDomain', 'credentials']
export const Config = z
  .object({
    /**
     * Override the installed `@moumantai/app` version the `sdk` gate compares
     * against. Absent (the shipped case) reads it from the SDK package itself.
     */
    sdkVersion: z.string().optional(),
  })
  .default({})

type AppDirectoryConfig = z.infer<typeof Config>

export class AppDirectory extends Service {
  /** Live `mmt-app-*` rows by app id — present only while the row's fiber is. */
  private readonly rows = new Map<string, AppRowConfig>()
  private readonly sdkVersion: string

  constructor(
    ctx: Context,
    private dir: Domain<typeof directoryDomain>,
    config: AppDirectoryConfig = {},
  ) {
    super(ctx, 'mmtDirectory')
    this.sdkVersion = config.sdkVersion ?? installedSdkVersion()
  }

  // -------------------------------------------------------------------------
  // Records
  // -------------------------------------------------------------------------

  /** Every install record, in insertion order. */
  list(): AppInstall[] {
    return [...this.dir.table('app_installs').entries()].map(([, rec]) => rec)
  }

  /** Only the records a launcher may show and a lease may activate. */
  listActive(): AppInstall[] {
    return this.list().filter((rec) => rec.state === 'active')
  }

  get(appId: string): AppInstall | undefined {
    return this.dir.table('app_installs').get(appId)
  }

  /** The record, or a typed refusal — the shape every caller that needs one wants. */
  require(appId: string): AppInstall {
    const rec = this.get(appId)
    if (!rec) throw new AppNotInstalledError(appId)
    return rec
  }

  async put(install: AppInstall): Promise<void> {
    const existed = this.dir.table('app_installs').get(install.appId) !== undefined
    await this.dir.table('app_installs').put(install.appId, install)
    this.ctx.emit('moumantai/catalog/changed', { reason: existed ? 'updated' : 'installed' })
  }

  /**
   * Forget one app's record and grants.
   *
   * @param appId - the app to forget.
   * @returns whether a record existed.
   */
  async remove(appId: string): Promise<boolean> {
    const had = await this.dir.table('app_installs').delete(appId)
    await this.dir.table('capability_grants').delete(appId)
    if (had) this.ctx.emit('moumantai/catalog/changed', { reason: 'removed' })
    return had
  }

  /**
   * Move an app between lifecycle states.
   *
   * @param appId - the app whose state to set.
   * @param state - the new state.
   */
  async setState(appId: string, state: AppInstallState): Promise<void> {
    const rec = this.require(appId)
    if (rec.state === state) return
    await this.dir.table('app_installs').put(appId, { ...rec, state, updatedAt: Date.now() })
    this.ctx.emit('moumantai/catalog/changed', { reason: 'state' })
  }

  // -------------------------------------------------------------------------
  // Capabilities
  // -------------------------------------------------------------------------

  /** Capabilities the app's manifest asks for. */
  requested(appId: string): string[] {
    return this.get(appId)?.requestedCapabilities ?? []
  }

  /** Capabilities the user has granted. */
  grants(appId: string): string[] {
    return (
      this.dir.table('capability_grants').get(appId)?.granted ??
      this.get(appId)?.grantedCapabilities ??
      []
    )
  }

  async putGrants(appId: string, granted: string[]): Promise<void> {
    await this.dir.table('capability_grants').put(appId, { granted, approvedAt: Date.now() })
    const rec = this.get(appId)
    if (rec) {
      await this.dir.table('app_installs').put(appId, {
        ...rec,
        grantedCapabilities: granted,
        updatedAt: Date.now(),
      })
    }
    this.ctx.emit('moumantai/catalog/changed', { reason: 'state' })
  }

  /** Requested capabilities that carry no grant yet. */
  ungranted(appId: string): string[] {
    const granted = new Set(this.grants(appId))
    return this.requested(appId).filter((cap) => !granted.has(cap))
  }

  /**
   * Approve every requested capability and make the app active.
   *
   * @param appId - the app to approve.
   * @returns the capabilities now granted.
   */
  async approve(appId: string): Promise<string[]> {
    const rec = this.require(appId)
    await this.putGrants(appId, [...rec.requestedCapabilities])
    await this.setState(appId, 'active')
    return [...rec.requestedCapabilities]
  }

  // -------------------------------------------------------------------------
  // Readiness (capabilities granted + secrets configured)
  // -------------------------------------------------------------------------

  /** Secret names the app's spec declared at its last install or update. */
  secrets(appId: string): string[] {
    return [...(this.get(appId)?.secrets ?? [])]
  }

  /**
   * The credential reference one declared secret resolves through.
   *
   * @param appId - the app.
   * @param secret - the name from `defineApp({ secrets })`.
   * @returns the environment-variable name, e.g. `MOUMANTAI_SPEND_TRACKER_API_KEY`.
   */
  secretRef(appId: string, secret: string): string {
    return credentialName(appId, secret)
  }

  /**
   * Whether this app could be activated right now.
   *
   * Each reference is re-resolved on EVERY call rather than cached: DSH's
   * credential seam resolves per operation on purpose, so a value written into
   * `.credentials.yaml` (by `app setup`, by an editor, by another process)
   * reaches the next answer without restarting anything.
   *
   * A declared secret whose reference is outside the reference grammar reads as
   * "not set" rather than throwing — the seam's own guidance for names that
   * came from elsewhere. `stageValidate` refuses such a name at install, so this
   * only covers a hand-edited record.
   *
   * @param appId - the installed app.
   * @returns the readiness state and the references still unset.
   * @throws {AppNotInstalledError} when there is no record.
   */
  async readiness(appId: string): Promise<AppReadiness> {
    const record = this.require(appId)
    // Capability approval comes first: an app parked in `staged` is not waiting
    // on a secret, and prompting for one would be answering the wrong question.
    if (record.state === 'staged') return { state: 'needs-approval', missing: [] }
    // Anything else the record already says is not runnable passes through
    // untouched — `disabled` and `needs-repair` are answers, not questions, and
    // a fully configured disabled app must never read `active`. No credential
    // is resolved for one: there is nothing a value could change.
    if (record.state !== 'active') return { state: record.state, missing: [] }

    const missing: MissingSecret[] = []
    for (const secret of record.secrets ?? []) {
      const ref = credentialName(appId, secret)
      const resolved = isCredentialRefName(ref)
        ? await this.ctx.credentials.resolve(credentialRef(ref))
        : undefined
      if (!resolved) missing.push({ secret, ref })
    }
    return missing.length > 0 ? { state: 'needs-setup', missing } : { state: 'active', missing: [] }
  }

  /**
   * Store one declared secret's value in the credential provider's writable
   * source (`$DSH_HOME/.credentials.yaml`, 0600) and re-read the readiness.
   *
   * The value is passed straight to `ctx.credentials.set` and never written
   * into the install record, a log line, or an event payload — the directory
   * holds the NAMES an app declares, and nothing else.
   *
   * @param appId - the installed app.
   * @param secret - one of the names `secrets(appId)` returns.
   * @param value - the non-empty secret value.
   * @returns the readiness after the write.
   * @throws {AppNotInstalledError} when there is no record.
   * @throws {SecretNotDeclaredError} when the app declares no such secret.
   * @throws {EmptySecretError} when the value is empty.
   * @throws {SecretRefInvalidError} when the declared name cannot be a reference.
   */
  async setSecret(appId: string, secret: string, value: string): Promise<AppReadiness> {
    this.require(appId)
    const declared = this.secrets(appId)
    if (!declared.includes(secret)) throw new SecretNotDeclaredError(appId, secret, declared)
    if (value === '') throw new EmptySecretError(secret)
    // `credentialRef` throws a bare TypeError on a malformed name; a declared
    // secret that cannot become a reference is the app's mistake, so it gets a
    // typed refusal a caller can map to a 400.
    const ref = credentialName(appId, secret)
    if (!isCredentialRefName(ref)) throw new SecretRefInvalidError(appId, secret, ref)
    await this.ctx.credentials.set(credentialRef(ref), value)
    return await this.readiness(appId)
  }

  // -------------------------------------------------------------------------
  // SDK gate
  // -------------------------------------------------------------------------

  /** The `@moumantai/app` version this host runs. */
  get sdk(): string {
    return this.sdkVersion
  }

  /**
   * Whether a declared `sdk` range admits this host's SDK. One matcher for the
   * whole plane: `sdkRangeAdmits` in `app/sdk-range.ts`, which the data plane
   * re-checks with at activation.
   *
   * @param range - the app manifest's `moumantai.sdk`.
   * @returns `true` when the installed SDK satisfies it.
   */
  sdkSatisfied(range: string): boolean {
    return sdkRangeAdmits(range, this.sdkVersion)
  }

  /**
   * Refuse an app whose `sdk` range excludes this host, before anything is built
   * or mounted. This is THE gate; the data plane's check is a cheap re-assert
   * against a hand-edited row.
   *
   * @param appId - the app being checked, for the message.
   * @param range - the declared range.
   * @throws {SdkRangeError} when the installed SDK is outside the range.
   */
  assertSdk(appId: string, range: string): void {
    if (!this.sdkSatisfied(range)) throw new SdkRangeError(appId, range, this.sdkVersion)
  }

  // -------------------------------------------------------------------------
  // Live rows
  // -------------------------------------------------------------------------

  /**
   * Record one mounted app row's identity. Called by the row plugin's `apply`
   * with the row's own config; the returned disposer runs when the row restarts
   * or is removed.
   *
   * The row's `sdk` range is re-checked here: a host whose `@moumantai/app` moved
   * under an already-written row must refuse to publish it rather than mount an
   * artifact built against a different SDK.
   *
   * @param config - the row's config.
   * @returns a disposer that forgets the row.
   */
  registerRow(config: AppRowConfig): () => void {
    this.assertSdk(config.appId, config.sdk)
    this.rows.set(config.appId, config)
    this.ctx.emit('moumantai/catalog/changed', { reason: 'state' })
    return () => {
      if (this.rows.get(config.appId) === config) this.rows.delete(config.appId)
      this.ctx.emit('moumantai/catalog/changed', { reason: 'state' })
    }
  }

  /** The config of one currently mounted row. */
  row(appId: string): AppRowConfig | undefined {
    return this.rows.get(appId)
  }

  /** Every currently mounted row. */
  listRows(): AppRowConfig[] {
    return [...this.rows.values()]
  }

  /** Whether a row for this app is mounted right now. */
  isInstalled(appId: string): boolean {
    return this.rows.has(appId)
  }
}

export async function apply(ctx: Context, config: AppDirectoryConfig = {}) {
  const dir = await ctx.storageDomain.open(directoryDomain)
  new AppDirectory(ctx, dir, config)
  // Awaited, for the same reason the control store's is: an unawaited
  // `close()` reports the row unloaded with the backend's file still open.
  return async () => {
    await dir.close()
  }
}
