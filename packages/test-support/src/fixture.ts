import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildApp, type BuiltApp } from '@moumantai/app-tools'
import { REPO_ROOT } from './profile.ts'

/** The one fixture app package every host test builds against. */
export const fixtureAppDir = path.join(
  REPO_ROOT,
  'packages',
  'runtime',
  'tests',
  'fixtures',
  'test-app',
)

/** Where a profile keeps its built artifacts (plan §1.2). */
export function buildsDir(home: string, profile = 'moumantai-test'): string {
  return path.join(home, 'profiles', profile, '.moumantai', 'builds')
}

/** A built artifact on disk, addressed by content hash (P11). */
export interface FixtureArtifact extends BuiltApp {
  /** Absolute path of the written artifact. */
  file: string
  /** `file://` URL of the artifact, built with `pathToFileURL`. */
  url: string
}

/**
 * Build the fixture app and write it into the profile's builds directory under
 * its content hash, exactly as the installer will.
 * @param home - the harness home whose profile receives the artifact.
 * @param sourceDir - the app package to build; defaults to the fixture app.
 * @param profile - the profile name; defaults to `moumantai-test`.
 * @returns the build result plus the artifact path and URL.
 */
export async function buildFixtureArtifact(
  home: string,
  sourceDir: string = fixtureAppDir,
  profile = 'moumantai-test',
): Promise<FixtureArtifact> {
  const built = await buildApp(sourceDir)
  const dir = buildsDir(home, profile)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${built.artifactHash}.js`)
  writeFileSync(file, built.code, 'utf8')
  return { ...built, file, url: pathToFileURL(file).href }
}
