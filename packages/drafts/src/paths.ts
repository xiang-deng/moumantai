/**
 * Where drafts live, and the key a draft's preview runs under.
 *
 * @module @moumantai/drafts/paths
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { moumantaiHome } from '@moumantai/runtime'

/** A draft id: a lowercase UUID, as `crypto.randomUUID()` mints it. */
export const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The prefix of every preview instance key. */
const INSTANCE_PREFIX = 'draft.'

/**
 * `<dshHome>/moumantai/drafts` — where draft worktrees live.
 *
 * The home comes from `resolveDshHome`, the harness's own resolver, rather than
 * a bare `process.env.DSH_HOME ?? ''`: that default silently produced a
 * RELATIVE `moumantai/drafts` under whatever the process's working directory
 * happened to be, so a host started without the variable set created draft
 * directories inside the user's shell cwd and promoted from them.
 *
 * @param home - an explicit harness home; defaults to the resolved one.
 * @returns the absolute drafts root.
 */
export function draftsRoot(home?: string): string {
  return path.join(moumantaiHome(home ?? resolveDshHome()), 'drafts')
}

/**
 * `<dshHome>/moumantai/sources` — where a promoted NEW app's source is written
 * and installed from (`<sourcesRoot>/<appId>`). An edit promote writes back to
 * the live app's own checkout instead. Resolved the way {@link draftsRoot} is.
 *
 * @param home - an explicit harness home; defaults to the resolved one.
 * @returns the absolute sources root.
 */
export function sourcesRoot(home?: string): string {
  return path.join(moumantaiHome(home ?? resolveDshHome()), 'sources')
}

/**
 * The activator key a draft's preview is mounted under: `draft.<draftId>`.
 *
 * `.` is illegal in a kebab app id, so no instance collides with an app;
 * `parseScope` rejects `app:draft.x`, so no client can address one directly.
 * Its database, kv, assets and face state all key on this string.
 *
 * @param draftId - the draft.
 * @returns the instance key.
 */
export function instanceKey(draftId: string): string {
  return `${INSTANCE_PREFIX}${draftId}`
}

/**
 * The draft an instance key belongs to.
 *
 * @param key - an activator key.
 * @returns the draft id, or `undefined` when `key` is not a preview instance.
 */
export function draftIdOf(key: string): string | undefined {
  if (!key.startsWith(INSTANCE_PREFIX)) return undefined
  const id = key.slice(INSTANCE_PREFIX.length)
  return DRAFT_ID.test(id) ? id : undefined
}

/**
 * The `node_modules` this host's own `@moumantai/app` resolves from, found the
 * way Node's resolver finds it: the nearest `node_modules` above this module
 * that holds `@moumantai/app`. A new-app draft links its `node_modules` here,
 * so it is written against the host's SDK, and `typescript`, `drizzle-kit` and
 * `drizzle-orm` — dependencies of this package for exactly that reason —
 * resolve beside it.
 *
 * @param from - where the search starts; defaults to this module's directory.
 * @returns the directory, or `undefined` when no ancestor holds the SDK.
 */
export function hostModulesDir(
  from: string = path.dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const modules = path.join(dir, 'node_modules')
    if (fs.existsSync(path.join(modules, '@moumantai', 'app', 'package.json'))) return modules
    if (path.dirname(dir) === dir) return undefined
  }
}
