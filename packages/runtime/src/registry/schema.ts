/**
 * The registry document, as a zod schema.
 *
 * A registry is one `registry.json` at the root of a git repository or a local
 * directory. The catalog in `moumantai-apps` is
 * already at `version: "2"`, which added `package`, `capabilities` and the
 * `sdk` range; `"1"` is still parsed (v1's `moumantaiMinVersion` is accepted and
 * ignored) so a v1 catalog is not a hard error.
 *
 * Unknown top-level keys are tolerated on purpose: the shipped catalog carries a
 * `note`, and a document that grows a field must not stop resolving on a host
 * that predates it.
 *
 * @module @moumantai/runtime/registry/schema
 */
import { z } from 'zod'

/**
 * `kebab-case`, and deliberately the SAME pattern the installer enforces
 * (`app-tools`'s `readManifest`, `app/config.ts`).
 *
 * It used to be the laxer `^[a-z0-9][a-z0-9-]*$`, which accepts `foo-`,
 * `foo--bar` and `-`-runs the installer rejects — so a catalog could advertise
 * an id that `moumantai app install <id>` then refused with a message about a
 * manifest the user never wrote. A catalog entry is a PROMISE that the install
 * will work; the entry gate has to be at least as strict as the install gate.
 *
 * Not imported from `readManifest`'s module on purpose: that module reads the
 * filesystem and throws `ManifestError`, and this schema is parsed by
 * `app search` against a remote document with neither of those in scope. If a
 * third copy ever appears, the constant belongs in `@moumantai/app-tools`
 * (already a dependency of both) rather than in either consumer.
 */
const APP_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** `1.2.3`, `1.2.3-rc.1`, `1.2.3+build` — v1's matcher, verbatim. */
const SemVer = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/, 'must be a semantic version')

/** One catalogued app. */
export const registryEntrySchema = z.looseObject({
  /** App id, and the token `moumantai app install <id>` takes. */
  id: z.string().regex(APP_ID, 'id must be lowercase kebab-case'),
  /** The version the catalog advertises (informational: the ref is what installs). */
  version: SemVer,
  /** Path inside the repository where the app package lives; default = repo root. */
  subdir: z.string().optional(),
  /** npm package name, for display and for `app list` cross-referencing. */
  package: z.string().optional(),
  /** One line for `app search`. */
  description: z.string().optional(),
  /** Repository URL, when this catalog curates apps from elsewhere. */
  repo: z.string().optional(),
  /** Git ref for this entry; overrides the registry's own ref. */
  ref: z.string().optional(),
  /** The `@moumantai/app` range the app was written against. */
  sdk: z.string().optional(),
  /** Capabilities the app will ask for, so a browser can warn before installing. */
  capabilities: z.array(z.string()).optional(),
  /** v1 only. Parsed so a v1 catalog still loads; never acted on. */
  moumantaiMinVersion: SemVer.optional(),
})

/** One catalogued app. */
export type RegistryEntry = z.infer<typeof registryEntrySchema>

/** The whole document. */
export const registryDocumentSchema = z.looseObject({
  /** Display name of the catalog. */
  name: z.string().min(1),
  /** `"2"` today; `"1"` is v1's and still parses. */
  version: z.union([z.literal('2'), z.literal('1')]).default('2'),
  apps: z.array(registryEntrySchema).default([]),
})

/** A parsed `registry.json`. */
export type RegistryDocument = z.infer<typeof registryDocumentSchema>

/**
 * Flatten a zod failure into one line per issue.
 *
 * @param error - the zod error.
 * @returns `path: message` lines, in issue order.
 */
export function registryIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const at = issue.path.length ? issue.path.join('.') : '<root>'
    return `${at}: ${issue.message}`
  })
}
