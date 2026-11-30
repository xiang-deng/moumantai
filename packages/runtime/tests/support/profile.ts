/**
 * A throwaway DSH profile directory for tests.
 *
 * A Moumantai artifact is bundled with `packages: 'external'`, so it keeps bare
 * imports (`@moumantai/app`, `drizzle-orm`, `zod`) and can only load from a tree
 * where Node's parent walk finds them — which in production is the profile's own
 * `node_modules` (P4). A temp directory has none, so these helpers link this
 * checkout's `node_modules` into the temp profile: the same resolution shape,
 * without a network install.
 *
 * TODO(lane-G): fold into `@moumantai/test-support` when it lands, so runtime
 * tests can boot the composed `moumantai-test` profile instead of a stand-in.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repo root, from `packages/runtime/tests/support/`. */
export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../..', import.meta.url)))

/** The fixture app package — a real workspace package, not a scratch directory. */
export const FIXTURE_APP_DIR = path.join(
  REPO_ROOT,
  'packages',
  'runtime',
  'tests',
  'fixtures',
  'test-app',
)

/** One temp profile: the directory a row's `ctx.baseUrl` would point at. */
export interface TestProfile {
  /** `<home>/profiles/<name>` — what `profileDir(ctx)` resolves to. */
  dir: string
  /** The `DSH_HOME` above it. */
  home: string
  /** Profile name (the directory basename). */
  name: string
  /** `<dir>/.moumantai/builds`. */
  buildsRoot: string
  /** `<dir>/node_modules` — writable, the way pnpm leaves it. */
  nodeModules: string
  /** `file://` URL of `dir`, with the trailing slash a `baseUrl` carries. */
  baseUrl: string
  dispose(): void
}

/**
 * Create a temp profile whose `node_modules` resolves like a real one.
 *
 * @param name - the profile name.
 * @returns the profile paths and a disposer.
 */
export function makeProfile(name = 'moumantai-test'): TestProfile {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-home-'))
  const dir = path.join(home, 'profiles', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      { name: `dsh-profile-${name}`, private: true, type: 'module', dependencies: {} },
      undefined,
      2,
    ),
    'utf8',
  )
  // `$DSH_HOME/profiles/node_modules` is the SHARED fallback DSH maintains
  // (`healProfilesModuleFallback`); the profile's own `node_modules` stays a real,
  // writable directory that a `dsh plugin add` populates and that resolves first.
  linkNodeModules(path.join(home, 'profiles'))
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
  const buildsRoot = path.join(dir, '.moumantai', 'builds')
  fs.mkdirSync(buildsRoot, { recursive: true })
  fs.mkdirSync(path.join(dir, 'moumantai'), { recursive: true })
  return {
    home,
    dir,
    name,
    buildsRoot,
    nodeModules: path.join(dir, 'node_modules'),
    baseUrl: `${pathToDirUrl(dir)}`,
    dispose() {
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        /* Windows keeps handles for a beat; temp dirs are disposable */
      }
    },
  }
}

/** Point `<dir>/node_modules` at this checkout's, the way pnpm would populate it. */
export function linkNodeModules(dir: string): void {
  const link = path.join(dir, 'node_modules')
  if (fs.existsSync(link)) return
  fs.symlinkSync(
    path.join(REPO_ROOT, 'node_modules'),
    link,
    process.platform === 'win32' ? 'junction' : 'dir',
  )
}

/** A directory's `file://` URL, trailing slash included — the shape `ctx.baseUrl` has. */
export function pathToDirUrl(dir: string): string {
  const abs = path.resolve(dir).replace(/\\/g, '/')
  return `file:///${abs.replace(/^\//, '')}/`
}
