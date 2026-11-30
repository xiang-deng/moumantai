/**
 * `moumantai registry add <name> <url|path>|list|remove <name>` — the configured
 * app registries (T7.10 / D5).
 *
 * v1's three verbs, minus `update`: v2 caches nothing, so there is nothing to
 * refresh — a catalog is read when it is used. The list itself lives in the
 * `moumantai-registry` settings namespace, so these verbs and an operator
 * editing `$DSH_HOME/settings.yaml` are two doors onto one list, and the host is
 * the only writer.
 *
 * A relative path resolves against the invoking directory, not the host's:
 * `registry add local ./catalog` typed in a checkout must mean that checkout,
 * and the host's cwd is its profile directory.
 *
 * @module @moumantai/cli/commands/registry
 */
import path from 'node:path'
import {
  EXIT_ERROR,
  EXIT_OK,
  GLOBAL_OPTIONS,
  UsageError,
  flag,
  optionalString,
  parse,
  requirePositional,
  subcommandOf,
} from '../args.ts'
import { openAdmin, type AdminCommandOptions } from '../admin-command.ts'
import {
  addRegistry,
  listRegistries,
  removeRegistry,
  type ConfiguredRegistry,
} from '../admin-client-registry.ts'
import type { Io } from '../io.ts'

const SUBCOMMANDS = ['list', 'add', 'remove', 'update'] as const

const OPTIONS = { ...GLOBAL_OPTIONS, ref: { type: 'string' } } as const

/**
 * Dispatch one `registry` subcommand.
 *
 * @param io - the terminal.
 * @param argv - arguments after `registry`.
 * @param options - admin transport overrides.
 * @returns the exit code.
 */
export async function runRegistry(
  io: Io,
  argv: string[],
  options: AdminCommandOptions = {},
): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === undefined) {
    throw new UsageError(
      'usage: moumantai registry add <name> <url|path> [--ref <ref>]|list|remove <name>',
    )
  }
  const verb = subcommandOf('registry', sub, SUBCOMMANDS)
  const parsed = parse(rest, OPTIONS)
  const json = flag(parsed, 'json')
  const client = await openAdmin(io, parsed, options)

  switch (verb) {
    case 'list': {
      const registries = await listRegistries(client)
      if (json) {
        io.out(JSON.stringify({ registries }, undefined, 2))
      } else if (registries.length === 0) {
        io.out('No registries configured.')
        io.out('  Add one: moumantai registry add <name> <url|path>')
      } else {
        io.out(`${'NAME'.padEnd(20)} ${'REF'.padEnd(12)} URL`)
        for (const registry of registries) {
          io.out(`${registry.name.padEnd(20)} ${(registry.ref ?? '').padEnd(12)} ${registry.url}`)
        }
      }
      return EXIT_OK
    }

    case 'add': {
      const name = requirePositional(parsed, 0, 'name')
      const target = requirePositional(parsed, 1, 'url|path')
      const ref = optionalString(parsed, 'ref')
      const entry: ConfiguredRegistry = {
        name,
        // A path is resolved HERE. The host's cwd is its profile directory, so
        // a relative path sent verbatim would name a directory the user never
        // meant.
        url: isLocalPath(target) ? path.resolve(io.cwd, target) : target,
        ...(ref === undefined ? {} : { ref }),
      }
      const registries = await addRegistry(client, entry)
      if (json) io.out(JSON.stringify({ registries }, undefined, 2))
      else {
        io.out(`Added registry "${name}" → ${entry.url}${ref === undefined ? '' : ` (${ref})`}.`)
        io.out(`  Browse it: moumantai app list --from ${name}`)
      }
      return EXIT_OK
    }

    case 'remove': {
      const name = requirePositional(parsed, 0, 'name')
      const { removed, registries } = await removeRegistry(client, name)
      if (json) io.out(JSON.stringify({ removed, registries }, undefined, 2))
      else if (removed) io.out(`Removed registry "${name}".`)
      else io.out(`No registry named "${name}".`)
      // "There was nothing to remove" is not the outcome the caller asked
      // for, so a script can tell the two apart.
      return removed ? EXIT_OK : EXIT_ERROR
    }

    case 'update':
      // v1 had this verb because it kept a git clone per registry. v2 keeps
      // none, so a refresh would refresh nothing — saying so is kinder than a
      // no-op that pretends to have worked.
      throw new UsageError(
        'registry update is gone: v2 caches no registry, so a catalog is re-read every time it is used',
      )
  }
}

/**
 * Whether a target names a directory rather than a URL or a `github:` shortcut.
 *
 * Deliberately more permissive than `commands/app.ts`'s predicate of the same
 * shape: a registry target is only ever a URL or a directory, so anything
 * without a scheme is a path and a bare relative one needs no disk check. An
 * install target may equally be a registry id or a package name, which is why
 * that one has to be stricter.
 */
function isLocalPath(target: string): boolean {
  return (
    target.startsWith('.') ||
    target.startsWith('/') ||
    target.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(target) ||
    !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)
  )
}
