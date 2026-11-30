/**
 * `moumantai app cache-clear <id> [--yes]` — wipe an app's cached assets (T7.10 / D6).
 *
 * The cache is URL-keyed and never evicts, so an image that changed behind its
 * URL serves stale until this runs. Destructive, so it asks first — and the
 * question carries the real count, taken from a dry run of the same route the
 * confirmation then re-runs for real.
 *
 * `--json` does NOT stand in for that answer. A machine invocation has nobody to
 * prompt, so without `--yes` it prints the dry-run preview with
 * `"confirmed": false` and deletes nothing: the destructive choice has to be
 * asked for, the same rule `DELETE /admin/apps/:id?purge=` follows. `--yes`
 * carries the authorisation, with or without `--json`.
 *
 * @module @moumantai/cli/commands/app-cache-clear
 */
import { EXIT_OK, flag, requirePositional, type Parsed } from '../args.ts'
import type { AdminClient } from '../admin-client.ts'
import { clearAppCache, formatBytes } from '../admin-client-maintenance.ts'
import type { Io } from '../io.ts'

/**
 * `moumantai app cache-clear <id>`.
 *
 * @param io - the terminal.
 * @param parsed - the parsed arguments after the subcommand.
 * @param client - the admin client for the running host.
 * @returns the exit code.
 */
export async function runAppCacheClear(
  io: Io,
  parsed: Parsed,
  client: AdminClient,
): Promise<number> {
  const appId = requirePositional(parsed, 0, 'app-id')
  const json = flag(parsed, 'json')
  const confirmed = flag(parsed, 'yes')

  const preview = await clearAppCache(client, appId, { dryRun: true })
  if (preview.files === 0) {
    if (json) io.out(JSON.stringify({ ...preview, confirmed }, undefined, 2))
    else io.out(`Nothing cached for "${appId}".`)
    return EXIT_OK
  }

  if (!confirmed) {
    // A scripted run cannot be prompted, so it is told what WOULD go and asked
    // to come back with `--yes`. `confirmed: false` is the signal; stdout stays
    // pure JSON so the caller can read the counts either way.
    if (json) {
      io.out(JSON.stringify({ ...preview, confirmed: false }, undefined, 2))
      return EXIT_OK
    }
    io.out(
      `Delete ${String(preview.files)} cached file(s) (${formatBytes(preview.bytes)}) for "${appId}".`,
    )
    io.out('  They are refetched on demand; nothing the app stored in its database is touched.')
    const answer = (await io.readLine({ prompt: 'Continue? [y/N] ' })).trim().toLowerCase()
    if (answer !== 'y' && answer !== 'yes') {
      io.out('Aborted.')
      return EXIT_OK
    }
  }

  const result = await clearAppCache(client, appId)
  if (json) io.out(JSON.stringify({ ...result, confirmed: true }, undefined, 2))
  else
    io.out(
      `Cleared ${String(result.files)} cached file(s) (${formatBytes(result.bytes)}) for "${appId}".`,
    )
  return EXIT_OK
}
