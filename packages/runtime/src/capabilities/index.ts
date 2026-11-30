/**
 * Capability facades — the app's entire I/O surface.
 *
 * An app declares capabilities in `package.json#moumantai.capabilities`; the
 * directory records which of them were GRANTED. `buildFacades` turns the
 * grant set into the object bundle the data plane hands to tools, refresh
 * tasks and face resolvers. An ungranted facade is present but REFUSES, with a
 * typed `CapabilityDeniedError` (`code: 'CAPABILITY_DENIED'`) naming the
 * capability — never silently doing nothing, and never simply absent.
 */
import { MoumantaiRuntimeError } from '../errors.ts'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { AppCapability, AppKv, HttpClient } from '@moumantai/app'
import type { appKvDomain } from '../domains/index.ts'
import { createHttpClient } from './http-client.ts'
import { createAssetCache } from './asset-cache.ts'

export { BreakerOpenError, BudgetExceededError, createHttpClient } from './http-client.ts'
export { assetLocation, createAssetCache } from './asset-cache.ts'

/** An app reached for a capability it was not granted. */
export class CapabilityDeniedError extends MoumantaiRuntimeError {
  readonly code = 'CAPABILITY_DENIED'
  constructor(readonly capability: string) {
    super(`CAPABILITY_DENIED: ${capability}`)
    this.name = 'CapabilityDeniedError'
  }
}

/** A granted `credentials` app named a secret with no configured value. */
export class CredentialNotConfiguredError extends MoumantaiRuntimeError {
  readonly code = 'CREDENTIAL_NOT_CONFIGURED'
  constructor(readonly envName: string) {
    super(`CREDENTIAL_NOT_CONFIGURED: ${envName}`)
    this.name = 'CredentialNotConfiguredError'
  }
}

/** Synchronous secret access, backed by values resolved at activation. */
export interface AppSecrets {
  get(name: string): string
  /** Secret names the app declared and the host resolved. */
  readonly names: readonly string[]
}

/**
 * Everything an app may touch outside its own database.
 *
 * Every facade is always PRESENT and refuses when ungranted, rather than being
 * absent: a missing property gives `undefined is not a function` at the far end
 * of a resolver, while a `CapabilityDeniedError` names the capability and the
 * app. Callers that want the optional shape ask {@link AppCapabilities.has}.
 */
export interface AppCapabilities {
  kv: AppKv
  /** Denies with `CAPABILITY_DENIED: http` without the grant. */
  http: HttpClient
  secrets: AppSecrets
  /** Denies with `CAPABILITY_DENIED: assets` without the grant. */
  cacheAsset: (url: string) => Promise<string>
  grants: ReadonlySet<string>
  has(capability: AppCapability): boolean
  /** Stops background timers held by the facades. Idempotent. */
  dispose(): void
}

/** Environment-variable name a secret resolves through. */
export function credentialName(appId: string, secret: string): string {
  const prefix = `MOUMANTAI_${appId.toUpperCase().replace(/-/g, '_')}`
  return `${prefix}_${secret}`
}

export interface BuildFacadesOptions {
  appId: string
  grants: readonly string[]
  /** Absent for an app mounted without the shared KV domain (Home). */
  kvDomain: Domain<typeof appKvDomain> | undefined
  /** `spec.kv`; an app that declares no KV schema gets `KV_NOT_DECLARED`. */
  kvSchema: unknown
  upstream?: { maxRequestsPerMinute: number }
  /** `$DSH_HOME/moumantai/apps/<appId>/assets`. */
  assetsRoot: string
  /** Pre-resolved by {@link resolveSecrets} at activation. */
  secrets?: ReadonlyMap<string, string>
  /**
   * The app the secrets were resolved for, when it is not `appId` — a draft
   * preview borrows its live app's, and a missing one is named by that app's
   * variable.
   */
  secretsAppId?: string
  /** Injected by tests. */
  fetchImpl?: typeof fetch
}

export function buildFacades(opts: BuildFacadesOptions): AppCapabilities {
  const granted = new Set<string>(opts.grants)
  const disposers: Array<() => void> = []

  const kv: AppKv = {
    get(key) {
      requireKv(opts.kvSchema)
      return opts.kvDomain?.table('records').get(`${opts.appId}:${key}`)?.data
    },
    async put(key, value) {
      requireKv(opts.kvSchema)
      await requireKvDomain(opts.kvDomain)
        .table('records')
        .put(`${opts.appId}:${key}`, { data: value })
    },
    async update(key, fn) {
      requireKv(opts.kvSchema)
      await kv.put(key, fn(kv.get(key)))
    },
    async delete(key) {
      requireKv(opts.kvSchema)
      await requireKvDomain(opts.kvDomain).table('records').delete(`${opts.appId}:${key}`)
    },
  }

  const resolved = opts.secrets ?? new Map<string, string>()
  const secrets: AppSecrets = {
    get(name) {
      if (!granted.has('credentials')) throw new CapabilityDeniedError('credentials')
      const value = resolved.get(name)
      if (value === undefined)
        throw new CredentialNotConfiguredError(
          credentialName(opts.secretsAppId ?? opts.appId, name),
        )
      return value
    },
    names: [...resolved.keys()],
  }

  let http: HttpClient = {
    fetch() {
      throw new CapabilityDeniedError('http')
    },
  }
  if (granted.has('http')) {
    const handle = createHttpClient({
      appId: opts.appId,
      maxRequestsPerMinute: opts.upstream?.maxRequestsPerMinute ?? 60,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    })
    http = handle.client
    disposers.push(() => handle.dispose())
  }

  // `assets` is a strict extension of `http`: the cache fetches through the
  // same budget and breaker, so a grant without `http` cannot work.
  const cacheAsset =
    granted.has('assets') && granted.has('http')
      ? createAssetCache({ appId: opts.appId, assetsRoot: opts.assetsRoot, http })
      : () => Promise.reject(new CapabilityDeniedError(granted.has('assets') ? 'http' : 'assets'))

  let disposed = false
  return {
    kv,
    http,
    secrets,
    cacheAsset,
    grants: granted,
    has(capability) {
      return granted.has(capability)
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const d of disposers) d()
    },
  }
}

/**
 * Resolve every secret an app declares, once, at activation.
 *
 * DSH's own guidance is to re-resolve a `CredentialRef` per operation, but the
 * author-facing `secrets.get(name)` is synchronous by contract (plan §3 Stage
 * 4), so the values are pinned to the generation: rotating a secret takes
 * effect on the app's next activation, not mid-turn.
 *
 * Throws `CapabilityDeniedError` when the app declares secrets without the
 * `credentials` grant, and `CredentialNotConfiguredError` for a declared
 * secret with no value behind it.
 */
export async function resolveSecrets(
  ctx: Context,
  appId: string,
  names: readonly string[],
  grants: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (names.length === 0) return out
  if (!grants.includes('credentials')) throw new CapabilityDeniedError('credentials')
  for (const name of names) {
    out.set(name, await resolveSecret(ctx, appId, name))
  }
  return out
}

/** Resolve one declared secret through `ctx.credentials`. */
export async function resolveSecret(ctx: Context, appId: string, name: string): Promise<string> {
  const envName = credentialName(appId, name)
  const record = await ctx.credentials.resolve(credentialRef(envName))
  if (!record) throw new CredentialNotConfiguredError(envName)
  return record.value
}

function requireKv(kvSchema: unknown): void {
  if (!kvSchema) throw new Error('KV_NOT_DECLARED')
}

function requireKvDomain(
  domain: Domain<typeof appKvDomain> | undefined,
): Domain<typeof appKvDomain> {
  if (!domain) throw new Error('KV_NOT_AVAILABLE')
  return domain
}
