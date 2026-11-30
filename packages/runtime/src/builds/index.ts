/**
 * Hash-addressed mini-app artifacts.
 *
 * One esbuild bundle per app build, written as
 * `<profileDir>/.moumantai/builds/<sha256-of-code>.js`. Two properties make the
 * whole update path work, and neither is an optimisation:
 *
 *  - **Inside the profile directory** so the artifact's bare imports
 *    (`@moumantai/app`, `drizzle-orm`, `zod`) resolve through the profile's own
 *    `node_modules`, which is where `dsh plugin add` installs an app's
 *    dependencies. The same bytes outside that tree fail to load (P4).
 *  - **Content-hashed filename** so a rebuild is a NEW module URL. Cordis has no
 *    module-cache bust: re-importing a rewritten file at the same URL replays the
 *    previous build with no error anywhere (P11).
 *
 * Writes are idempotent AND atomic — identical code hashes to the same name, and
 * the replacement goes through `writeFileAtomic`, so a killed install leaves the
 * previous complete file rather than a truncated one at a hash that will never
 * be rewritten.
 *
 * @module @moumantai/runtime/app-builds
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { mkdir } from 'node:fs/promises'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { buildApp, validateApp, stageApp, type StagedApp } from '@moumantai/app-tools'
import { resolveFromProfile } from '../install/profile.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtBuilds: AppBuilds
  }
}

/** The profile-relative directory artifacts are written into. */
const BUILDS_SUBDIR = './.moumantai/builds'

export const Config = z.object({
  /**
   * Where artifacts are written. A relative value resolves against the PROFILE
   * directory (the row's `ctx.baseUrl`), which is where it must stay so bare
   * imports resolve (P4); an absolute value is taken as given.
   */
  buildsRoot: z.string().default(BUILDS_SUBDIR),
})

type AppBuildsConfig = z.infer<typeof Config>

/** One built artifact on disk. */
interface BuiltArtifact {
  /** Absolute path of the written `.js` file. */
  artifactPath: string
  /** `file://` URL — what an `AppRowConfig.artifact` carries and `import()` accepts. */
  artifact: string
  /** sha256 of the emitted code; the filename stem. */
  artifactHash: string
  /** Identity and manifest digest read from the package, without importing it. */
  staged: StagedApp
  /** esbuild's warnings for this build, formatted; the installer logs them. */
  warnings: readonly string[]
}

export class AppBuilds extends Service {
  static Config = Config

  private readonly buildsRoot: string

  constructor(ctx: Context, config?: Partial<AppBuildsConfig>) {
    super(ctx, 'mmtBuilds')
    this.buildsRoot = resolveFromProfile(ctx, config?.buildsRoot ?? BUILDS_SUBDIR)
  }

  /** The absolute directory artifacts are written into. */
  get root(): string {
    return this.buildsRoot
  }

  /**
   * Bundle one app package and write the artifact under {@link root}.
   *
   * @param sourceDir - the installed package directory.
   * @returns the artifact's path, `file://` URL, hash, and the staged identity.
   */
  async build(sourceDir: string): Promise<BuiltArtifact> {
    const built = await buildApp(sourceDir)
    const staged = stageApp(validateApp(built))
    await mkdir(this.buildsRoot, { recursive: true })
    const artifactPath = this.pathFor(staged.artifactHash)
    // Unconditional and atomic, in that order, both for the same reason: the
    // path is content-addressed, so an existing file at it is either identical
    // or a TRUNCATED write from a killed install. `existsSync` treated the
    // truncated one as valid and left a permanently broken generation on disk
    // that no reinstall could repair (the hash matched, so the write was
    // skipped again). `writeFileAtomic` also means a concurrent import of this
    // URL sees the whole file or none of it, never a prefix.
    await writeFileAtomic(artifactPath, built.code, { mode: 0o644 })
    return {
      artifactPath,
      artifact: pathToFileURL(artifactPath).href,
      artifactHash: staged.artifactHash,
      staged,
      warnings: staged.warnings,
    }
  }

  /** Where the artifact with this hash lives, whether or not it exists. */
  pathFor(hash: string): string {
    return path.join(this.buildsRoot, `${hash}.js`)
  }

  /**
   * The import specifier for one hash.
   *
   * Always built with `pathToFileURL`: a bare `D:\…` string is not a valid ESM
   * specifier on Windows (P11).
   */
  urlFor(hash: string): string {
    return pathToFileURL(this.pathFor(hash)).href
  }

  /** Whether the artifact for this hash is already on disk. */
  has(hash: string): boolean {
    return existsSync(this.pathFor(hash))
  }

  /**
   * Delete the artifact for this hash; nothing when it is absent. The caller
   * decides that nothing mounts it — a hash names bytes, not an owner, so two
   * builds of identical code share one file. A module already imported from it
   * stays in the ESM cache until restart.
   */
  remove(hash: string): void {
    rmSync(this.pathFor(hash), { force: true })
  }
}

export default AppBuilds
