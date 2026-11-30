/**
 * Typed failures of the registry plane.
 *
 * Every one carries a stable `code` the admin envelope forwards verbatim, which
 * is what lets `moumantai app install <token>` branch on
 * `APP_NOT_IN_REGISTRY` — "this is not a catalogued app, hand it to pnpm as a
 * package name" — without matching on prose.
 *
 * @module @moumantai/runtime/registry/errors
 */
import { MoumantaiRuntimeError } from '../errors.ts'

/** A registry target this MVP cannot fetch (not a local directory, not GitHub). */
export class UnsupportedRegistryUrlError extends MoumantaiRuntimeError {
  readonly code = 'UNSUPPORTED_REGISTRY_URL'
  constructor(readonly url: string) {
    super(
      `UNSUPPORTED_REGISTRY_URL: ${url}. Supported: a local directory holding registry.json, ` +
        'or a GitHub repository (https://github.com/<owner>/<repo>[.git] or github:<owner>/<repo>).',
    )
    this.name = 'UnsupportedRegistryUrlError'
  }
}

/** The registry document could not be read (network, 404, timeout, missing file). */
export class RegistryUnreachableError extends MoumantaiRuntimeError {
  readonly code = 'REGISTRY_UNREACHABLE'
  constructor(
    readonly url: string,
    detail: string,
  ) {
    super(`REGISTRY_UNREACHABLE: ${url}: ${detail}`)
    this.name = 'RegistryUnreachableError'
  }
}

/** The document was read but is not a registry (bad JSON, or the schema refused it). */
export class RegistryInvalidError extends MoumantaiRuntimeError {
  readonly code = 'REGISTRY_INVALID'
  constructor(
    readonly url: string,
    /** One line per zod issue, `path: message`. */
    readonly issues: readonly string[],
  ) {
    super(`REGISTRY_INVALID: ${url}: ${issues.join('; ')}`)
    this.name = 'RegistryInvalidError'
  }
}

/** No configured registry (or the one named) carries this app id. */
export class AppNotInRegistryError extends MoumantaiRuntimeError {
  readonly code = 'APP_NOT_IN_REGISTRY'
  constructor(
    readonly appId: string,
    readonly searched: readonly string[],
  ) {
    super(
      `APP_NOT_IN_REGISTRY: "${appId}" is not in ` +
        (searched.length === 0
          ? 'any registry (none are configured; add one with `moumantai registry add`)'
          : `${searched.join(', ')}`),
    )
    this.name = 'AppNotInRegistryError'
  }
}

/**
 * The id is in more than one configured registry, so the host will not guess.
 *
 * v1's behaviour, kept verbatim: the message lists every candidate as
 * `<registry>: <source>` and names the `--from` flag that disambiguates.
 */
export class AmbiguousAppIdError extends MoumantaiRuntimeError {
  readonly code = 'AMBIGUOUS_APP_ID'
  constructor(
    readonly appId: string,
    readonly candidates: readonly { registry: string; source: string }[],
  ) {
    super(
      `AMBIGUOUS_APP_ID: "${appId}" is in ${String(candidates.length)} registries:\n` +
        candidates.map((c) => `  ${c.registry}: ${c.source}`).join('\n') +
        `\nPick one with: --from <registry name|url|path>`,
    )
    this.name = 'AmbiguousAppIdError'
  }
}

/** The catalogued entry declares an `sdk` range this host's `@moumantai/app` is outside. */
export class SdkRangeUnsatisfiedError extends MoumantaiRuntimeError {
  readonly code = 'SDK_RANGE_UNSATISFIED'
  constructor(
    readonly appId: string,
    readonly range: string,
    readonly installed: string,
  ) {
    super(
      `SDK_RANGE_UNSATISFIED: "${appId}" needs @moumantai/app ${range}; this host ships ${installed}`,
    )
    this.name = 'SdkRangeUnsatisfiedError'
  }
}

/** `registry add` was given a name that is already configured. */
export class RegistryExistsError extends MoumantaiRuntimeError {
  readonly code = 'REGISTRY_EXISTS'
  constructor(readonly registryName: string) {
    super(`REGISTRY_EXISTS: a registry named "${registryName}" is already configured`)
    this.name = 'RegistryExistsError'
  }
}

/** `--from <name>` (or `registry remove <name>`) named no configured registry. */
export class RegistryUnknownError extends MoumantaiRuntimeError {
  readonly code = 'REGISTRY_UNKNOWN'
  constructor(
    readonly registryName: string,
    readonly known: readonly string[],
  ) {
    super(
      `REGISTRY_UNKNOWN: no registry named "${registryName}"` +
        (known.length ? ` (configured: ${known.join(', ')})` : ' (none are configured)'),
    )
    this.name = 'RegistryUnknownError'
  }
}
