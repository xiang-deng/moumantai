import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'
import { z } from 'zod'
import { APP_CAPABILITIES } from '@moumantai/app'

/** `kebab-case`, the wire form of an app id. Mirrors `AppRowConfig.appId`. */
const APP_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

/**
 * `package.json#moumantai` — the whole authored surface of an app package, and
 * the only thing read before anything is built or imported. The ONE parser of
 * it: the build, the installer and the drafts plane all read it here, so a
 * package that builds is a package that installs.
 *
 * Validated with zod rather than by hand so a malformed manifest fails with the
 * field name rather than with a downstream `undefined`.
 */
export const MoumantaiManifest = z.object({
  /** `kebab-case` wire app id. */
  id: z.string().regex(APP_ID_RE, 'moumantai.id must be kebab-case'),
  displayName: z.string().min(1),
  description: z.string(),
  /** A Material Symbols name — the wire contract — never a file path or emoji. */
  icon: z.string().min(1),
  color: z.string().min(1),
  /** Entry module, relative to the package root. */
  entry: z.string().min(1),
  capabilities: z.array(z.enum(APP_CAPABILITIES)).default([]),
  /** Required: the `@moumantai/app` range this app was written against. */
  sdk: z.string().min(1),
  /** Bumped by the author when persisted settings need re-reading. */
  settingsVersion: z.number().int().nonnegative().default(0),
})

export type MoumantaiManifest = z.infer<typeof MoumantaiManifest>

/** One package's manifest, with the npm identity beside it. */
export interface PackageManifest {
  manifest: MoumantaiManifest
  packageName: string
  version: string
  /** Digest of the canonicalized `moumantai` section — changes when authoring changes. */
  manifestDigest: string
}

/** A package that is not a Moumantai app, or whose manifest is malformed. */
export class ManifestError extends Error {
  readonly code = 'BAD_MANIFEST'
  constructor(
    readonly packageDir: string,
    detail: string,
  ) {
    super(`${packageDir}: ${detail}`)
    this.name = 'ManifestError'
  }
}

/**
 * Read and validate one package's manifest.
 *
 * @param packageDir - the package directory.
 * @returns the manifest, package name, version and digest.
 * @throws {ManifestError} when the file is missing, unparsable, carries no
 * `moumantai` section, or fails validation.
 */
export function readManifest(packageDir: string): PackageManifest {
  const file = path.join(packageDir, 'package.json')
  let raw: { name?: string; version?: string; moumantai?: unknown }
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as typeof raw
  } catch (err) {
    throw new ManifestError(packageDir, `package.json is missing or unreadable (${String(err)})`)
  }
  if (!raw.moumantai)
    throw new ManifestError(packageDir, 'package.json declares no "moumantai" section')
  const parsed = MoumantaiManifest.safeParse(raw.moumantai)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ')
    throw new ManifestError(packageDir, `invalid "moumantai" section — ${detail}`)
  }
  if (!raw.name) throw new ManifestError(packageDir, 'package.json declares no name')
  return {
    manifest: parsed.data,
    packageName: raw.name,
    version: raw.version ?? '0.0.0',
    manifestDigest: sha256(JSON.stringify(canonical(raw.moumantai))),
  }
}

export interface BuiltApp {
  sourceDir: string
  identity: MoumantaiManifest
  packageName: string
  version: string
  code: string
  artifactHash: string
  manifestDigest: string
  /**
   * esbuild's own warnings, formatted one per entry.
   *
   * The bundler runs `logLevel: 'silent'` because it must not write to the
   * host's stdout, and that silence used to swallow the warnings entirely — an
   * unresolvable import, a duplicate case, an ignored `sideEffects` field all
   * vanished, and the author's first sign of trouble was a face that rendered
   * blank. They travel with the build so the installer can log them.
   */
  warnings: string[]
}

export async function buildApp(sourceDir: string): Promise<BuiltApp> {
  const { manifest, packageName, version, manifestDigest } = readManifest(sourceDir)
  const entry = path.resolve(sourceDir, manifest.entry)
  if (!existsSync(entry)) throw new Error(`entry not found: ${entry}`)
  const result = await esbuild.build({
    absWorkingDir: sourceDir,
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    packages: 'external',
    // Silent because the host must not write to stdout; the warnings are
    // captured below instead of discarded.
    logLevel: 'silent',
  })
  const code = result.outputFiles?.[0]?.text ?? ''
  return {
    sourceDir,
    identity: manifest,
    packageName,
    version,
    code,
    artifactHash: sha256(code),
    manifestDigest,
    warnings: formatBuildWarnings(result.warnings),
  }
}

/**
 * esbuild messages as single-line strings.
 *
 * `formatMessagesSync` is esbuild's own renderer, so a warning reads exactly as
 * it would on a terminal (file, line, column, the offending source line);
 * colour is off because the destination is a log, not a TTY.
 *
 * @param messages - `result.warnings` from one build.
 * @returns one trimmed entry per warning.
 */
export function formatBuildWarnings(messages: readonly esbuild.Message[]): string[] {
  if (messages.length === 0) return []
  return esbuild
    .formatMessagesSync([...messages], { kind: 'warning', color: false })
    .map((text) => text.trimEnd())
}

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/**
 * A key-order-stable string for one JSON-ish value.
 *
 * The ONE stable-identity helper. Three places need it and each had grown its
 * own: the manifest digest (`canonical` + `JSON.stringify`), a face resolution's
 * cache key, and a face-bound refresh worker's id. The last two sorted only the
 * TOP-LEVEL keys, so `{ filter: { league: 'nba', day: 1 } }` and
 * `{ filter: { day: 1, league: 'nba' } }` were two different identities — two
 * cached resolutions and two upstream-fetching workers for the same view.
 *
 * @param value - any JSON-serializable value.
 * @returns a string equal for values with the same JSON data, in any key order.
 */
export function canonicalKey(value: unknown): string {
  return JSON.stringify(canonical(value)) ?? 'null'
}

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as object).sort()) {
      out[k] = canonical((value as Record<string, unknown>)[k])
    }
    return out
  }
  return value
}

/**
 * The ESM specifier for an artifact.
 *
 * Accepts either an absolute path or an already-built `file:` URL: a row config
 * carries a URL while a local build carries a path, and resolving a URL as if it
 * were a path produced a `file:///D:/repo/file:/C:/…` specifier that failed to
 * import. `pathToFileURL` rather than string surgery, because a bare `C:\…` is
 * not a valid ESM specifier on Windows (P11).
 *
 * @param p - an absolute path or a `file:` URL.
 * @returns the `file:` URL to import.
 */
export function artifactFileUrl(p: string): string {
  if (p.startsWith('file:')) return p
  return pathToFileURL(path.resolve(p)).href
}
