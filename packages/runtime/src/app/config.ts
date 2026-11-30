import { createHash } from 'node:crypto'
import { z } from 'zod'

/**
 * The row config for one installed app — the single shape the installer writes
 * into `profiles/<p>/moumantai/apps.cordis.yml` and the row plugin reads back.
 *
 * Everything here is identity and location: enough to show the app in the
 * catalog and to find its artifact, and NOTHING that requires importing it.
 * That is what keeps boot O(catalog) instead of O(installed code).
 */
export const AppRowConfig = z.object({
  /** Wire app id, kebab-case. The loader row id is `mmt-app-<appId>`. */
  appId: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'appId must be kebab-case'),
  /** Package name as installed in the profile (`dsh plugin add`). */
  package: z.string(),
  /** Absolute dir of the installed package — Drizzle migrations, assets. */
  packageDir: z.string(),
  /**
   * `file://` URL of the built artifact inside
   * `profiles/<p>/.moumantai/builds/`. Content-hashed filename: re-importing a
   * rewritten file at the same URL serves the ESM cache (P11), so a stable
   * name would silently keep running the previous build.
   */
  artifact: z.string(),
  /** sha256 of the artifact code. */
  artifactHash: z.string(),
  /** Hash of `packageDir/drizzle/meta/_journal.json`; `''` when the app has no db. */
  dbSchemaHash: z.string().default(''),
  displayName: z.string(),
  description: z.string().default(''),
  /** Material Symbols name — the wire contract for `AppInfo.icon`. */
  icon: z.string().default('apps'),
  color: z.string().default('#607D8B'),
  /** Granted capabilities; always a subset of what the manifest requested. */
  grants: z.array(z.string()).default([]),
  settingsVersion: z.number().int().default(1),
  /** The app's declared `@moumantai/app` semver range. */
  sdk: z.string().default('*'),
  /**
   * A draft preview's instance key, `draft.<draftId>` — set only by the drafts
   * plane, never by the installer. The data plane keys its database, kv, assets
   * and context writes on it instead of `appId`, while secrets and settings
   * stay the app's. `.` is illegal in an appId, so no instance can collide with
   * an app, and `buildOf` hashes it, so an instance always has its own build.
   */
  instance: z
    .string()
    .regex(/^draft\.[0-9a-f-]{36}$/)
    .optional(),
})

export type AppRowConfig = z.infer<typeof AppRowConfig>

/** Loader row id for an app. `:` is the loader's nested-id separator (P3). */
export function appRowId(appId: string): string {
  return `mmt-app-${appId}`.replace(/[^a-z0-9._-]/g, '-')
}

/**
 * Stable JSON for hashing: object keys sorted, at every depth.
 *
 * `JSON.stringify` preserves insertion order, so two configs that differ only
 * in the order zod happened to build them would hash differently and every
 * screen would be invalidated for nothing.
 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
}

/**
 * The app's BUILD — which version of its code a screen was rendered from.
 *
 * A content hash of the row config, which carries the artifact's own content
 * hash plus everything else that changes what the app IS (its grants, its
 * database schema hash, its display fields). So the value changes exactly when
 * the app changes and not when it is merely evicted and remounted — which was
 * always the intent, but used to be a per-process counter that reset to 1 on
 * restart and left two different apps both sitting at 1.
 *
 * 53 bits: the largest integer JavaScript represents exactly, so the value
 * survives `number`, `JSON.stringify` and a `uint64` wire field without a
 * BigInt at every call site. Equality is the only operation anyone performs on
 * it — nothing in the tree compares two builds for order — so a hash serves
 * where a counter did, and a 53-bit collision between two builds of one app is
 * not a risk worth a wider type.
 */
export function buildOf(config: AppRowConfig): number {
  return digest53(canonical(config))
}

/**
 * The build for an app that has no row: Home, and anything else pinned.
 *
 * Its code ships with the host rather than with an artifact, so there is no
 * config to hash — but it still needs a value that is stable across restarts
 * and distinct from every other app's.
 */
export function pinnedBuildOf(appId: string): number {
  return digest53(`pinned:${appId}`)
}

function digest53(input: string): number {
  const digest = createHash('sha256').update(input).digest()
  return Number(digest.readBigUInt64BE(0) & 0x1f_ffff_ffff_ffffn)
}

/**
 * How a build is shown to a person — the first 8 hex digits, read the way a
 * git short SHA is. Never parse this back; the wire carries the full value.
 */
export function shortBuild(build: number): string {
  return build.toString(16).padStart(14, '0').slice(0, 8)
}
