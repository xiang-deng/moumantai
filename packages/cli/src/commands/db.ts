/**
 * `moumantai db prune --older-than-days <N> [--yes]` — drop old receipts and database backups (T7.10 / D6).
 *
 * The two things the host accumulates and never cleans up on its own: a
 * `db.<epochMs>.bak` per app update (nothing in the composition prunes one) and
 * `command_receipts` rows (swept at a 24 h TTL by the agent plane, so this verb
 * only matters for a host whose agents never ran). Destructive, so it previews
 * with a dry run and asks before the real pass.
 *
 * `--json` does NOT stand in for that answer. A machine invocation has nobody to
 * prompt, so without `--yes` it prints the dry-run preview with
 * `"confirmed": false` and deletes nothing: the destructive choice has to be
 * asked for, the same rule `DELETE /admin/apps/:id?purge=` follows. `--yes`
 * carries the authorisation, with or without `--json`.
 *
 * @module @moumantai/cli/commands/db
 */
import {
  EXIT_OK,
  GLOBAL_OPTIONS,
  UsageError,
  flag,
  optionalInt,
  parse,
  type OptionSpec,
} from '../args.ts'
import { formatBytes, pruneDatabases } from '../admin-client-maintenance.ts'
import { openAdmin, type AdminCommandOptions } from '../admin-command.ts'
import type { Io } from '../io.ts'

const OPTIONS: OptionSpec = {
  ...GLOBAL_OPTIONS,
  'older-than-days': { type: 'string' },
  yes: { type: 'boolean' },
}

/**
 * Dispatch one `db` subcommand.
 *
 * @param io - the terminal.
 * @param argv - arguments after `db`.
 * @param options - admin transport overrides.
 * @returns the exit code.
 */
export async function runDb(
  io: Io,
  argv: string[],
  options: AdminCommandOptions = {},
): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === undefined) {
    throw new UsageError('usage: moumantai db prune --older-than-days <N> [--yes]')
  }
  if (sub !== 'prune') throw new UsageError(`unknown db subcommand "${sub}"`)

  const parsed = parse(rest, OPTIONS)
  const json = flag(parsed, 'json')
  const olderThanDays = optionalInt(parsed, 'older-than-days')
  if (olderThanDays === undefined) {
    throw new UsageError(
      'db prune needs --older-than-days <N>: receipts and .bak files at least N days old go. ' +
        'Add --yes to skip the confirmation.',
    )
  }
  if (olderThanDays < 1) throw new UsageError('--older-than-days must be at least 1')

  const confirmed = flag(parsed, 'yes')
  const client = await openAdmin(io, parsed, options)
  const preview = await pruneDatabases(client, { olderThanDays, dryRun: true })
  if (preview.receipts === 0 && preview.backups === 0) {
    if (json) io.out(JSON.stringify({ ...preview, olderThanDays, confirmed }, undefined, 2))
    else io.out(`Nothing older than ${String(olderThanDays)} day(s).`)
    return EXIT_OK
  }

  if (!confirmed) {
    // A scripted run cannot be prompted, so it is told what WOULD go and asked
    // to come back with `--yes`. `confirmed: false` is the signal; stdout stays
    // pure JSON so the caller can read the counts either way.
    if (json) {
      io.out(JSON.stringify({ ...preview, olderThanDays, confirmed: false }, undefined, 2))
      return EXIT_OK
    }
    io.out(`Delete everything older than ${String(olderThanDays)} day(s):`)
    io.out(`  ${String(preview.receipts)} command receipt(s)`)
    io.out(`  ${String(preview.backups)} database backup(s) (${formatBytes(preview.bytes)})`)
    io.out('  A .bak is the pre-update copy of an app database; deleting one ends that rollback.')
    const answer = (await io.readLine({ prompt: 'Continue? [y/N] ' })).trim().toLowerCase()
    if (answer !== 'y' && answer !== 'yes') {
      io.out('Aborted.')
      return EXIT_OK
    }
  }

  const result = await pruneDatabases(client, { olderThanDays })
  if (json) io.out(JSON.stringify({ ...result, olderThanDays, confirmed: true }, undefined, 2))
  else {
    io.out(
      `Pruned ${String(result.receipts)} receipt(s) and ${String(result.backups)} backup(s) ` +
        `(${formatBytes(result.bytes)}).`,
    )
  }
  return EXIT_OK
}
