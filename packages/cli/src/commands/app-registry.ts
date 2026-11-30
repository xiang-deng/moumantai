/**
 * The registry side of `moumantai app …` (T7.10 / D5): `app search`,
 * `app list --from`, and resolving `app install <id>` against the configured
 * registries.
 *
 * @module @moumantai/cli/commands/app-registry
 */
import path from 'node:path'
import { looksLikeRegistryId } from '@moumantai/runtime/registry'
import { EXIT_OK, UsageError, flag, optionalString, type Parsed } from '../args.ts'
import { AdminApiError, type AdminClient } from '../admin-client.ts'
import {
  browseRegistry,
  resolveRegistryApp,
  searchRegistries,
  type RegistryEntry,
} from '../admin-client-registry.ts'
import type { Io } from '../io.ts'

/** Width of the id column in the two tables. */
const ID_WIDTH = 22
/** Width of the version column. */
const VERSION_WIDTH = 10

/**
 * Host answers that mean "no catalog claims this token", so pnpm may have it.
 *
 * All three are settled facts about what is catalogued, which is why they may
 * fall through. `APP_NOT_IN_REGISTRY`: every configured catalog was read and
 * none carries the id. `REGISTRY_UNAVAILABLE`: the host composes no registry
 * plane, so there is nothing to be in. `NOT_FOUND`: the host predates these
 * routes entirely — an older host with a newer CLI, which had no registries
 * either.
 *
 * `REGISTRY_UNREACHABLE` is deliberately NOT here. "The catalog did not answer"
 * is not knowledge, and treating it as one is how a network blip turns
 * `moumantai app install notes` into an npm install of something else called
 * `notes`.
 */
const FALL_THROUGH_CODES: ReadonlySet<string> = new Set([
  'APP_NOT_IN_REGISTRY',
  'REGISTRY_UNAVAILABLE',
  'NOT_FOUND',
])

/**
 * Turn an `app install` target into what the installer takes.
 *
 * Three cases, and the middle one is the whole point:
 *
 *  - `--from <registry>` was given: the token MUST be a catalogued id there, and
 *    a failure is the user's answer. Nothing falls through.
 *  - a bare token that pnpm would not already understand (not a path, not a git
 *    spec, not `@scope/name` or `name@version`): the host is asked to resolve
 *    it. Only a {@link FALL_THROUGH_CODES} answer hands the token on to pnpm as
 *    a package name, with a line on stderr saying so; a catalog that did not
 *    answer stops the install.
 *  - anything else passes through untouched.
 *
 * @param io - the terminal; the fall-through notice goes to stderr so `--json`
 * output on stdout stays machine-readable.
 * @param client - the admin client.
 * @param target - the positional the user typed.
 * @param from - `--from <name|url|path>`, a registry to resolve against.
 * @returns the source to install.
 * @throws {AdminApiError} when `--from` was given and the id is not there, or
 * when a catalog could not be read.
 */
export async function resolveInstallTarget(
  io: Io,
  client: AdminClient,
  target: string,
  from: string | undefined,
): Promise<string> {
  if (from !== undefined) {
    const resolved = await resolveRegistryApp(client, target, from)
    io.err(`Resolved "${target}" in registry ${resolved.registry} → ${resolved.source}`)
    return resolved.source
  }
  if (!looksLikeRegistryId(target)) return target
  try {
    const resolved = await resolveRegistryApp(client, target)
    io.err(`Resolved "${target}" in registry ${resolved.registry} → ${resolved.source}`)
    return resolved.source
  } catch (error) {
    if (error instanceof AdminApiError && FALL_THROUGH_CODES.has(error.code)) {
      io.err(`"${target}" is in no configured registry; installing it as a package name.`)
      return target
    }
    throw error
  }
}

/**
 * `moumantai app search <query> [--from <name|url|path>]`.
 *
 * @param io - the terminal.
 * @param parsed - the parsed arguments after `search`.
 * @param client - the admin client.
 * @returns the exit code.
 */
export async function runAppSearch(io: Io, parsed: Parsed, client: AdminClient): Promise<number> {
  const query = parsed.positionals[0]
  if (query === undefined)
    throw new UsageError('usage: moumantai app search <query> [--from <url|path>]')
  const json = flag(parsed, 'json')
  const from = fromOf(io, parsed)
  const { results, failures } = await searchRegistries(client, query, from)

  if (json) {
    io.out(JSON.stringify({ query, results, failures }, undefined, 2))
    return EXIT_OK
  }
  if (results.length === 0) {
    io.out(`Nothing matching "${query}"${from === undefined ? '' : ` in ${from}`}.`)
  } else {
    io.out(
      `${'APP'.padEnd(ID_WIDTH)} ${'VERSION'.padEnd(VERSION_WIDTH)} ${'REGISTRY'.padEnd(16)} DESCRIPTION`,
    )
    for (const hit of results) {
      io.out(
        `${hit.entry.id.padEnd(ID_WIDTH)} ${hit.entry.version.padEnd(VERSION_WIDTH)} ` +
          `${hit.registry.padEnd(16)} ${hit.entry.description ?? ''}`,
      )
    }
    io.out('')
    io.out(
      `  Install one: moumantai app install <app>${from === undefined ? '' : ` --from ${from}`}`,
    )
  }
  // Never silently: a catalog that did not answer changes what "nothing
  // matching" means.
  for (const failure of failures) io.err(`${failure.registry}: ${failure.code}: ${failure.message}`)
  return EXIT_OK
}

/**
 * `moumantai app list --from <name|url|path>` — browse a catalog.
 *
 * @param io - the terminal.
 * @param parsed - the parsed arguments after `list`.
 * @param client - the admin client.
 * @param from - the registry name, URL or path.
 * @returns the exit code.
 */
export async function runAppListFrom(
  io: Io,
  parsed: Parsed,
  client: AdminClient,
  from: string,
): Promise<number> {
  const json = flag(parsed, 'json')
  const catalog = await browseRegistry(client, resolveFrom(io, from))

  if (json) {
    io.out(JSON.stringify(catalog, undefined, 2))
    return EXIT_OK
  }
  io.out(`${catalog.name} (${catalog.url}${catalog.ref === null ? '' : `#${catalog.ref}`})`)
  if (catalog.apps.length === 0) {
    io.out('  The catalog lists no apps.')
    return EXIT_OK
  }
  io.out(`${'APP'.padEnd(ID_WIDTH)} ${'VERSION'.padEnd(VERSION_WIDTH)} DESCRIPTION`)
  for (const entry of catalog.apps) {
    io.out(`${entry.id.padEnd(ID_WIDTH)} ${entry.version.padEnd(VERSION_WIDTH)} ${describe(entry)}`)
  }
  io.out('')
  io.out(`  Install one: moumantai app install <app> --from ${from}`)
  return EXIT_OK
}

/** One entry's description, with the capabilities it will ask for. */
function describe(entry: RegistryEntry): string {
  const capabilities = entry.capabilities ?? []
  const asks = capabilities.length === 0 ? '' : `  [asks for ${capabilities.join(', ')}]`
  return `${entry.description ?? ''}${asks}`
}

/** `--from`, with a relative path resolved against the invoking directory. */
function fromOf(io: Io, parsed: Parsed): string | undefined {
  const from = optionalString(parsed, 'from')
  return from === undefined ? undefined : resolveFrom(io, from)
}

/**
 * A `--from` value the host can act on.
 *
 * A relative path is resolved HERE, for the same reason `registry add` does it:
 * the host's cwd is its profile directory, so `--from ./catalog` sent verbatim
 * would name a directory the user never meant. A configured name, a URL and a
 * `github:` shortcut all pass through.
 */
function resolveFrom(io: Io, from: string): string {
  const isPath =
    from.startsWith('.') ||
    from.startsWith('/') ||
    from.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(from)
  return isPath ? path.resolve(io.cwd, from) : from
}
