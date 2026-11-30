/**
 * The CLI's half of `/admin/apps/:id/setup` (T7.10 / D2).
 *
 * Two calls, one rule: a secret value travels in a POST **body** and nowhere
 * else. Not in the path, not in a query string, not in `process.argv` — a
 * command line is visible to every process on the machine and lands in the
 * shell's history file, and a URL lands in whatever logs the transport keeps.
 *
 * These live outside `admin-client.ts` because that file is the shared
 * transport: one feature per `admin-client-<feature>.ts`, all built on the
 * client's public `request<T>()`.
 *
 * @module @moumantai/cli/admin-client-setup
 */
import type { AdminClient } from './admin-client.ts'

/** One declared secret the host has no value for. */
export interface MissingSecret {
  /** The name the app declared, e.g. `API_KEY`. */
  secret: string
  /** The environment-variable name it resolves through, e.g. `MOUMANTAI_NOTES_API_KEY`. */
  ref: string
}

/** Whether an app can run right now, as the host computes it. */
export interface AppReadiness {
  /** `needs-approval` | `needs-setup` | `active` (widened: the host owns the vocabulary). */
  state: string
  /** Empty unless `state` is `needs-setup`. */
  missing: MissingSecret[]
}

/** `{ readiness }` — what both setup routes answer with. */
interface ReadinessResponse {
  readiness: AppReadiness
}

/** The route for one app, with the id escaped exactly once. */
function setupPath(appId: string): string {
  return `/admin/apps/${encodeURIComponent(appId)}/setup`
}

/**
 * Read one app's readiness.
 *
 * @param client - the admin client for the running host.
 * @param appId - the installed app.
 * @returns its readiness, missing references named.
 */
export async function fetchReadiness(client: AdminClient, appId: string): Promise<AppReadiness> {
  const answer = await client.request<ReadinessResponse>('GET', setupPath(appId))
  return normalize(answer.readiness)
}

/**
 * Store one declared secret and read the readiness back.
 *
 * @param client - the admin client for the running host.
 * @param appId - the installed app.
 * @param secret - one of the names the app declares.
 * @param value - the non-empty secret value; sent in the request body only.
 * @returns the readiness after the write.
 */
export async function setAppSecret(
  client: AdminClient,
  appId: string,
  secret: string,
  value: string,
): Promise<AppReadiness> {
  const answer = await client.request<ReadinessResponse>('POST', setupPath(appId), {
    secret,
    value,
  })
  return normalize(answer.readiness)
}

/**
 * A readiness that is safe to print.
 *
 * A host older than this CLI answers `{}` on a route it does not have, and a
 * `.missing.map()` on `undefined` would crash the command with a TypeError
 * instead of saying anything useful.
 */
function normalize(readiness: AppReadiness | undefined): AppReadiness {
  return {
    state: readiness?.state ?? 'active',
    missing: readiness?.missing ?? [],
  }
}
