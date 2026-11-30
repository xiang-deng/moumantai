/**
 * Opening the admin API for a command, with one guard the raw client cannot
 * have.
 *
 * `--profile` is a real flag on `init`, `start` and `auth`: those pick which
 * profile directory to act on. On an admin-backed command it is a **lie** — the
 * command talks to whichever host published `$DSH_HOME/moumantai/admin.json`,
 * and that host is running exactly one profile. So `moumantai app list
 * --profile something-else` used to print the running profile's apps under a
 * heading the user did not ask for, and `device approve --profile staging`
 * would have approved a device on production.
 *
 * There is no way to make the flag work (a second profile is a second process
 * with its own home), so the only honest behaviour is to refuse it when it
 * disagrees with the host. The check costs one `GET /admin/config`, and only
 * when the flag was actually typed.
 *
 * @module @moumantai/cli/admin-command
 */
import { UsageError, optionalString, type Parsed } from './args.ts'
import { adminClient, type AdminClient, type FetchLike } from './admin-client.ts'
import type { Io } from './io.ts'

/** Options every admin-backed command takes, so tests can point at a fake server. */
export interface AdminCommandOptions {
  /** Replaces `globalThis.fetch`. */
  fetchImpl?: FetchLike
  /** Replaces the whole client (a test that stubs the transport). */
  client?: AdminClient
}

/**
 * Build the admin client for one command, refusing a `--profile` the running
 * host is not on.
 *
 * @param io - the terminal (for `env`).
 * @param parsed - the parsed command line.
 * @param options - transport overrides.
 * @returns the client.
 * @throws {UsageError} when `--profile` names a profile the host is not running.
 * @throws {HostNotRunningError} when no host published an endpoint.
 */
export async function openAdmin(
  io: Io,
  parsed: Parsed,
  options: AdminCommandOptions = {},
): Promise<AdminClient> {
  const client = options.client ?? adminClient(io.env, options.fetchImpl ?? fetch)
  const asked = optionalString(parsed, 'profile')
  if (asked === undefined) return client
  const running = (await client.config()).profile
  if (running !== asked) {
    throw new UsageError(
      `--profile ${asked} does not match the running host, which is on "${running}". ` +
        'An admin command talks to the host that published $DSH_HOME/moumantai/admin.json; ' +
        'point DSH_HOME at the other home, or drop --profile.',
    )
  }
  return client
}
