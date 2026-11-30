/**
 * Where "the profile" is, from inside a mounted row.
 *
 * Every Moumantai row is an entry of the profile's root `cordis.yml` include,
 * and that include sets its context's `baseUrl` to its own file's directory —
 * i.e. `$DSH_HOME/profiles/<name>/` (P3 measured this for bundle-patch,
 * profile-patch and `--patch` rows alike). Reading it beats threading an
 * absolute path through YAML: `!!js` is not interpolated inside `cordis:include`
 * config at this pin, and a bare Windows path is rejected by `new URL()` anyway.
 *
 * @module @moumantai/runtime/app/profile
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'

/**
 * The profile directory a row is mounted from.
 *
 * @param ctx - the row's context.
 * @returns the absolute profile directory, or `undefined` outside a loader boot
 * (a bare `new Context()` in a unit test has no `baseUrl`).
 */
export function profileDir(ctx: Context): string | undefined {
  const base = ctx.baseUrl
  if (!base || !base.startsWith('file:')) return undefined
  return path.resolve(fileURLToPath(base))
}

/**
 * The profile NAME — what `dsh --profile <name>` and `dsh plugin --profile <name>`
 * take. It is the profile directory's basename.
 *
 * @param ctx - the row's context.
 * @returns the profile name, or `undefined` outside a loader boot.
 */
export function profileName(ctx: Context): string | undefined {
  const dir = profileDir(ctx)
  return dir ? path.basename(dir) : undefined
}

/**
 * Resolve a configured path that may be profile-relative.
 *
 * @param ctx - the row's context.
 * @param configured - an absolute path, or one relative to the profile directory.
 * @param fallbackBase - base used when the context carries no `baseUrl`.
 * @returns the absolute path.
 */
export function resolveFromProfile(
  ctx: Context,
  configured: string,
  fallbackBase = process.cwd(),
): string {
  if (path.isAbsolute(configured)) return path.resolve(configured)
  return path.resolve(profileDir(ctx) ?? fallbackBase, configured)
}
