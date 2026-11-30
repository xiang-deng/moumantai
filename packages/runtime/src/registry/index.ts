/**
 * `mmtRegistry` — app registries: what is catalogued, and where pnpm should
 * fetch it from.
 *
 * v1 shipped a registry with a git cache under `<home>/cache/git/`. v2 keeps
 * v1's *design* — one `registry.json` at the root of a repository or a
 * directory, `registry add|list|remove`, `app search`, `app install <id>
 * [--from]`, `app list --from` — and drops the cache (decision D5): an entry
 * resolves to a **pnpm git specifier**, and `dsh plugin add` forwards it
 * unchanged. That is why there is no `registry update` verb: nothing is stored,
 * so there is nothing to refresh.
 *
 * The configured list is not this row's private state either. It lives in the
 * `moumantai-registry` settings namespace (decision D1), so the row's `config`
 * is the composition `base` and `$DSH_HOME/settings.yaml` is the user layer —
 * `registry add` and an editor are two doors onto one list.
 *
 * Nothing here reaches the network except {@link fetchRegistry}, and nothing is
 * cached. Resolution is pure: a catalog entry plus its registry's URL produce a
 * specifier string. The shape of that string is the fact everything else rests
 * on, and it is documented in `./source.ts`.
 *
 * @module @moumantai/runtime/registry
 */
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { z } from 'zod'
import s from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type { SettingsForms } from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-settings'
import {
  AmbiguousAppIdError,
  AppNotInRegistryError,
  RegistryExistsError,
  RegistryUnknownError,
  SdkRangeUnsatisfiedError,
  UnsupportedRegistryUrlError,
} from './errors.ts'
import {
  fetchRegistry,
  type FetchedRegistry,
  type RegistryFetch,
  type RegistryTarget,
} from './fetch.ts'
import type { RegistryEntry } from './schema.ts'
import { gitSpecFor, isGitUrl, isLocalTarget, parseGithubRepo } from './source.ts'

export {
  AmbiguousAppIdError,
  AppNotInRegistryError,
  RegistryExistsError,
  RegistryInvalidError,
  RegistryUnknownError,
  RegistryUnreachableError,
  SdkRangeUnsatisfiedError,
  UnsupportedRegistryUrlError,
} from './errors.ts'
export {
  fetchRegistry,
  rawGithubUrl,
  REGISTRY_FILE,
  REGISTRY_TIMEOUT_MS,
  type FetchedRegistry,
  type FetchRegistryOptions,
  type RegistryFetch,
  type RegistryTarget,
} from './fetch.ts'
export {
  registryDocumentSchema,
  registryEntrySchema,
  registryIssues,
  type RegistryDocument,
  type RegistryEntry,
} from './schema.ts'
export {
  gitFileUrl,
  gitSpecFor,
  isGitUrl,
  isLocalTarget,
  localDirOf,
  normalizeGitUrl,
  parseGithubRepo,
  pnpmFragment,
  PNPM_PARAM_SEPARATOR,
  type GithubRepo,
  type SourceSpecInput,
} from './source.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtRegistry: MmtRegistry
  }
}

/** The settings namespace (entry id) this row owns (decision D1). */
export const REGISTRY_SETTINGS_NAMESPACE = 'mmt-registry'

/** One configured registry. */
export interface ConfiguredRegistry {
  /** The short name `--from` and `registry remove` take. */
  name: string
  /** GitHub URL, `github:` shortcut, or a local directory. */
  url: string
  /** Branch or tag the catalog lives on. */
  ref?: string
}

/**
 * The catalog that ships configured out of the box.
 */
export const DEFAULT_REGISTRIES: readonly ConfiguredRegistry[] = [
  {
    name: 'moumantai-apps',
    url: 'https://github.com/xiang-deng/moumantai-apps',
    ref: 'main',
  },
]

/** The user-writable slice of this row, as the settings service reads it. */
export interface RegistrySettings {
  registries: ConfiguredRegistry[]
}

const RegistryEntrySchema = s.object({
  name: s.string().required(),
  url: s.string().required(),
  ref: s.string(),
})

const DEFAULT_REGISTRIES_SCHEMASTERY = [...DEFAULT_REGISTRIES] as unknown as {
  name: string
  url: string
  ref: string
}[]

/**
 * Schemastery schema for plain validation of `mmt-registry`.
 */
export const RegistrySettingsSchema: s<RegistrySettings> = s.object({
  registries: s
    .array(RegistryEntrySchema)
    .default(DEFAULT_REGISTRIES_SCHEMASTERY)
    .description('App catalogs `app search` and `app install <id>` resolve against.'),
})

/**
 * Cordis row Config schema projected into `ctx.settings` by `@deepseek-ai/dsh-settings`.
 */
export const RegistryRowConfigSchema = s.object({
  registries: s
    .array(RegistryEntrySchema)
    .default(DEFAULT_REGISTRIES_SCHEMASTERY)
    .volatile()
    .description('App catalogs `app search` and `app install <id>` resolve against.'),
})

/** Zod helper kept for callers/tests validating plain registry configs. */
export const RegistryRowConfig = z
  .object({
    registries: z
      .array(
        z.object({
          name: z.string().min(1),
          url: z.string().min(1),
          ref: z.string().min(1).optional(),
        }),
      )
      .optional(),
  })
  .prefault({})

/** Parsed row config. */
export type RegistryRowConfigValue = ReturnType<typeof RegistryRowConfigSchema>

/** One catalog, read. */
export interface RegistryCatalog extends FetchedRegistry {
  /** The configured name, or the `--from` value when the target was ad hoc. */
  name: string
}

/** One `app search` hit. */
export interface RegistrySearchHit {
  /** Which catalog it came from. */
  registry: string
  /** The catalogued entry. */
  entry: RegistryEntry
}

/** A registry that could not be read while another one answered. */
export interface RegistryFailure {
  registry: string
  url: string
  code: string
  message: string
}

/** What `app search` returns. */
export interface RegistrySearchResult {
  results: RegistrySearchHit[]
  /** Catalogs that did not answer; never silently dropped. */
  failures: RegistryFailure[]
}

/** One resolved app id. */
export interface ResolvedRegistryApp {
  /** The specifier to hand `mmtInstaller.install()`. */
  source: string
  /** The catalogued entry it came from. */
  entry: RegistryEntry
  /** Which catalog answered. */
  registry: string
}

/** Options for {@link MmtRegistry.resolve} and {@link MmtRegistry.search}. */
export interface RegistryScopeOptions {
  /** A configured registry NAME, or an ad-hoc URL / local path. */
  from?: string | undefined
}

export class MmtRegistry extends Service {
  // `mmtDirectory` for one reason: the SDK gate. A catalogued entry declares the
  // `@moumantai/app` range it was written against, and refusing it here is
  // cheaper than refusing it after pnpm has fetched a repository.
  static inject = ['mmtDirectory']
  static Config = RegistryRowConfigSchema

  private readonly config: RegistryRowConfigValue
  /** This row's own profile entry id, captured from the owner context at construction. */
  private readonly entryId: string
  /** Optional `ctx.settings` handle, present inside a profile boot. */
  private settings?: SettingsForms
  /** Local fallback when mounted on a bare Context without a profile. */
  private localRegistries?: ConfiguredRegistry[]

  /** `fetch` this service reads catalogs with; replaceable in a test. */
  private fetchImpl: RegistryFetch | undefined

  constructor(ctx: Context, config?: RegistryRowConfigValue) {
    super(ctx, 'mmtRegistry')
    this.config = config ?? RegistryRowConfigSchema({})
    this.entryId = ctx.fiber.entry?.options.id ?? REGISTRY_SETTINGS_NAMESPACE
    ctx.inject(['settings'], (settingsCtx) => {
      this.settings = settingsCtx.settings
      settingsCtx.effect(
        () => () => {
          this.settings = undefined
        },
        'mmtRegistry.settings',
      )
    })
    ctx.on('loader/volatile-update', () => {
      this.localRegistries = undefined
    })
  }

  // -------------------------------------------------------------------------
  // The configured list
  // -------------------------------------------------------------------------

  /** Every configured registry, in settings order. */
  registries(): ConfiguredRegistry[] {
    const raw = this.localRegistries ?? (this.config.registries.get() as ConfiguredRegistry[])
    return (raw ?? []).map(normalize)
  }

  private async persistRegistries(next: ConfiguredRegistry[]): Promise<void> {
    if (this.settings !== undefined && this.settings.writable) {
      await this.settings.update(this.entryId, { registries: next })
      this.localRegistries = undefined
      return
    }
    this.localRegistries = next
  }

  /**
   * Add one registry to the user layer of `mmt-registry`.
   *
   * @param entry - name, URL and optional ref.
   * @returns the list as it now stands.
   * @throws {RegistryExistsError} when the name is taken.
   * @throws {UnsupportedRegistryUrlError} when the URL is one this MVP cannot read.
   */
  async add(entry: ConfiguredRegistry): Promise<ConfiguredRegistry[]> {
    const name = entry.name.trim()
    const url = entry.url.trim()
    if (name === '') throw new RegistryUnknownError('', this.names())
    assertSupported(url)
    const current = this.registries()
    if (current.some((r) => r.name === name)) throw new RegistryExistsError(name)
    const ref = entry.ref?.trim()
    const next = [...current, normalize({ name, url, ...(ref ? { ref } : {}) })]
    await this.persistRegistries(next)
    return this.registries()
  }

  /**
   * Remove one configured registry by name.
   *
   * @param name - the registry name.
   * @returns whether a row was removed.
   */
  async remove(name: string): Promise<boolean> {
    const current = this.registries()
    const next = current.filter((r) => r.name !== name)
    if (next.length === current.length) return false
    await this.persistRegistries(next)
    return true
  }

  // -------------------------------------------------------------------------
  // Reading catalogs
  // -------------------------------------------------------------------------

  /**
   * Read one catalog: a configured name, or an ad-hoc URL / local path.
   *
   * @param from - the registry to browse; the single configured one when absent.
   * @returns the catalog with its provenance.
   * @throws {RegistryUnknownError} when `from` is absent and none is configured.
   */
  async catalog(from?: string): Promise<RegistryCatalog> {
    const targets = this.scope(from)
    if (targets.length === 0) throw new RegistryUnknownError(from ?? '', this.names())
    if (targets.length > 1 && from === undefined) {
      // Browsing is a one-catalog verb; with several configured, say which.
      throw new RegistryUnknownError(
        '(no --from given)',
        targets.map((t) => t.name),
      )
    }
    return await this.read(targets[0]!)
  }

  /**
   * Substring search over `id` and `description`, case-insensitively.
   *
   * @param query - the substring; an empty query lists everything.
   * @param options - `from` narrows to one registry.
   * @returns hits carrying the registry each came from, plus unreachable catalogs.
   */
  async search(query: string, options: RegistryScopeOptions = {}): Promise<RegistrySearchResult> {
    const needle = query.trim().toLowerCase()
    const results: RegistrySearchHit[] = []
    const failures: RegistryFailure[] = []
    for (const target of this.scope(options.from)) {
      let catalog: RegistryCatalog
      try {
        catalog = await this.read(target)
      } catch (error) {
        failures.push(asFailure(target, error))
        continue
      }
      for (const entry of catalog.document.apps) {
        const haystack = `${entry.id} ${entry.description ?? ''}`.toLowerCase()
        if (needle === '' || haystack.includes(needle)) {
          results.push({ registry: catalog.name, entry })
        }
      }
    }
    return { results, failures }
  }

  /**
   * Resolve an app id to the specifier the installer takes.
   *
   * With no `from`, every configured registry is searched, and an id present in
   * more than one is an error listing the candidates — v1's behaviour, because
   * silently picking the first is how a user installs the wrong app.
   *
   * @param appId - the catalogued id.
   * @param options - `from` narrows to one registry.
   * @returns the source, the entry, and which registry answered.
   * @throws {AppNotInRegistryError} when nothing carries the id.
   * @throws {AmbiguousAppIdError} when more than one does.
   * @throws {SdkRangeUnsatisfiedError} when the entry's `sdk` excludes this host.
   */
  async resolve(appId: string, options: RegistryScopeOptions = {}): Promise<ResolvedRegistryApp> {
    const targets = this.scope(options.from)
    if (targets.length === 0) throw new AppNotInRegistryError(appId, [])
    const candidates: ResolvedRegistryApp[] = []
    const failures: RegistryFailure[] = []
    for (const target of targets) {
      let catalog: RegistryCatalog
      try {
        catalog = await this.read(target)
      } catch (error) {
        failures.push(asFailure(target, error))
        continue
      }
      const entry = catalog.document.apps.find((app) => app.id === appId)
      if (entry === undefined) continue
      candidates.push({ source: sourceFor(catalog, entry), entry, registry: catalog.name })
    }
    if (candidates.length > 1) {
      throw new AmbiguousAppIdError(
        appId,
        candidates.map((c) => ({ registry: c.registry, source: c.source })),
      )
    }
    if (candidates.length === 0) {
      // A registry that did not answer is not the same as one that answered
      // "no". Reporting NOT_FOUND here would let `app install <token>` fall
      // through to npm on a network blip and install something else entirely.
      const failure = failures[0]
      if (failure !== undefined) throw asError(failure)
      throw new AppNotInRegistryError(
        appId,
        targets.map((t) => t.name),
      )
    }
    const only = candidates[0]!
    const range = only.entry.sdk
    if (range !== undefined && !this.ctx.mmtDirectory.sdkSatisfied(range)) {
      throw new SdkRangeUnsatisfiedError(appId, range, this.ctx.mmtDirectory.sdk)
    }
    return only
  }

  /**
   * Replace the `fetch` catalogs are read with.
   *
   * @param impl - the replacement, or `undefined` to restore `globalThis.fetch`.
   * @remarks For tests and for a future proxy-aware client; production reads
   * `globalThis.fetch`.
   */
  useFetch(impl: RegistryFetch | undefined): void {
    this.fetchImpl = impl
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Configured names, for a message. */
  private names(): string[] {
    return this.registries().map((r) => r.name)
  }

  /**
   * The registries one call runs against.
   *
   * `from` is matched against configured NAMES first, and only then taken as a
   * URL or path — so `--from moumantai-apps` and `--from ./catalog` are the same
   * flag, which is what v1's users expect from `registry add <name> <url>`.
   */
  private scope(from?: string): ConfiguredRegistry[] {
    if (from === undefined || from.trim() === '') return this.registries()
    const wanted = from.trim()
    const named = this.registries().find((r) => r.name === wanted)
    if (named !== undefined) return [named]
    assertSupported(wanted)
    return [{ name: wanted, url: wanted }]
  }

  /** Read one configured registry's catalog. */
  private async read(target: ConfiguredRegistry): Promise<RegistryCatalog> {
    const fetched = await fetchRegistry(asTarget(target), {
      ...(this.fetchImpl === undefined ? {} : { fetch: this.fetchImpl }),
    })
    return { ...fetched, name: target.name }
  }
}

/** Trim a configured row and drop an empty `ref`. */
function normalize(entry: ConfiguredRegistry): ConfiguredRegistry {
  const ref = entry.ref?.trim()
  return { name: entry.name.trim(), url: entry.url.trim(), ...(ref ? { ref } : {}) }
}

/** The fetch target for a configured registry. */
function asTarget(entry: ConfiguredRegistry): RegistryTarget {
  return { url: entry.url, ...(entry.ref === undefined ? {} : { ref: entry.ref }) }
}

/** Refuse a URL this MVP cannot read before it is stored or fetched. */
function assertSupported(url: string): void {
  if (isLocalTarget(url)) return
  if (parseGithubRepo(url) !== undefined) return
  throw new UnsupportedRegistryUrlError(url)
}

/** One unreachable catalog, as data. */
function asFailure(target: ConfiguredRegistry, error: unknown): RegistryFailure {
  const code = (error as { code?: unknown } | null)?.code
  return {
    registry: target.name,
    url: target.url,
    code: typeof code === 'string' ? code : 'REGISTRY_UNREACHABLE',
    message: error instanceof Error ? error.message : String(error),
  }
}

/** Re-raise a recorded failure with its code intact. */
function asError(failure: RegistryFailure): Error {
  const error = new Error(failure.message)
  Object.defineProperty(error, 'code', { value: failure.code, enumerable: true })
  return error
}

/**
 * The install source for one catalogued entry.
 *
 * Three rules, and the middle one is the whole point of `repo:`:
 *
 *  - a catalog read off the filesystem whose entry does NOT override `repo`
 *    resolves to the directory on disk (`<dir>/<subdir>`), which is what makes
 *    `--from ./my-catalog` work with no git at all;
 *  - an entry's `repo` overrides the registry's URL, so one catalog may curate
 *    apps from many repositories;
 *  - the registry's own `ref` is inherited ONLY when the entry uses the
 *    registry's own repository. A `ref` meant for the catalog's branch would be
 *    nonsense against somebody else's repo.
 *
 * @param catalog - the registry that carried the entry.
 * @param entry - the catalogued app.
 * @returns the pnpm specifier or absolute path to install.
 */
export function sourceFor(catalog: RegistryCatalog, entry: RegistryEntry): string {
  const subdir = entry.subdir?.trim().replace(/^\/+/, '').replace(/\/+$/, '')
  if (entry.repo === undefined && catalog.dir !== undefined) {
    return subdir ? path.join(catalog.dir, ...subdir.split('/')) : catalog.dir
  }
  const repo = entry.repo ?? catalog.url
  const ref = entry.ref ?? (entry.repo === undefined ? catalog.ref : undefined)
  return gitSpecFor({ repo, ...(ref === undefined ? {} : { ref }), ...(subdir ? { subdir } : {}) })
}

/**
 * Whether an install target is a bare registry id rather than something pnpm
 * already understands.
 *
 * The CLI asks this before spending a round trip on the host: a path, a git
 * spec, a `@scope/name` and a `name@version` are all pnpm's business, and only
 * what is left can be a catalogued id.
 *
 * @param token - the positional the user typed.
 * @returns `true` when the host should try to resolve it as an app id.
 */
export function looksLikeRegistryId(token: string): boolean {
  const value = token.trim()
  if (value === '') return false
  if (value.startsWith('@') || value.includes('@', 1)) return false
  if (value.startsWith('.') || value.startsWith('/') || value.startsWith('\\')) return false
  if (/^[A-Za-z]:[\\/]/.test(value)) return false
  if (isGitUrl(value) || /^(?:https?|file|link|npm|github|gitlab|bitbucket):/i.test(value))
    return false
  if (value.includes('/') || value.includes('\\')) return false
  return /^[a-z0-9][a-z0-9-]*$/.test(value)
}

export default MmtRegistry
