/**
 * Profile bootstrap for the in-process test host.
 *
 * Deliberately a local copy of what `@moumantai/cli`'s `profile.ts` /
 * `checkout.ts` do rather than an import of them: the CLI depends on the
 * mini-app plane (`@moumantai/runtime`) and on the installer, so importing it
 * would make every test package's build wait on those. The list below is the
 * test host's own contract: it also links the two test-only packages, which a
 * shipped profile must never see.
 */
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { initProfile } from '@deepseek-ai/dsh-app-boot'

/** This package's root — `packages/test-support`, from `src/` or `lib/`. */
const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/** The checkout root. */
export const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..')

/** Bundle layers the `moumantai-test` profile composes, in order. */
const BUNDLES = ['@moumantai/dsh-kernel', '@moumantai/dsh-plugin'] as const

/** Packages linked into `$DSH_HOME/profiles/node_modules` for a test boot. */
const PACKAGES: Array<[name: string, rel: string]> = [
  ['@moumantai/dsh-kernel', 'packages/dsh-kernel'],
  ['@moumantai/dsh-plugin', 'packages/dsh-plugin'],
  ['@moumantai/runtime', 'packages/runtime'],
  ['@moumantai/dsh', 'packages/dsh'],
  ['@moumantai/device-server', 'packages/device-server'],
  ['@moumantai/drafts', 'packages/drafts'],
  ['@moumantai/app', 'packages/app-sdk'],
  ['@moumantai/app-tools', 'packages/app-tools'],
  ['@moumantai/cli', 'packages/cli'],
  ['@moumantai/protocol', 'shared/protocol'],
  // Test-only rows, never part of a shipped profile.
  ['@moumantai/dsh-test-llm', 'packages/dsh-test-llm'],
  ['@moumantai/test-support', 'packages/test-support'],
]

/**
 * Point `$DSH_HOME/profiles/node_modules/@moumantai/*` at this checkout.
 * dump-config and the Loader resolve bundles from the profile tree, then this
 * fallback. Windows gets junctions, which need no privilege.
 * @param home - the harness home whose profile tree is linked.
 * @param repoRoot - the checkout to point at.
 */
export function linkWorkspace(home: string, repoRoot = REPO_ROOT): void {
  const nm = path.join(home, 'profiles', 'node_modules')
  mkdirSync(path.join(nm, '@moumantai'), { recursive: true })
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  for (const [name, rel] of PACKAGES) {
    const dest = path.join(nm, ...name.split('/'))
    if (existsSync(dest)) continue
    mkdirSync(path.dirname(dest), { recursive: true })
    symlinkSync(path.join(repoRoot, rel), dest, type)
  }
}

/**
 * Create (or reuse) a Moumantai profile directory and link the workspace.
 * `initProfile` never overwrites existing files, so re-running on the same home
 * is a no-op — which is what a restart test needs.
 * @param profileDir - `<home>/profiles/<name>`.
 * @param repoRoot - the checkout the profile resolves packages from.
 */
export function initTestProfile(profileDir: string, repoRoot = REPO_ROOT): void {
  mkdirSync(profileDir, { recursive: true })
  initProfile(profileDir, BUNDLES)
  const home = path.resolve(profileDir, '..', '..')
  linkWorkspace(home, repoRoot)
}
