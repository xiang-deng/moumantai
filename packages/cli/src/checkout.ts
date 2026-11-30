/**
 * Telling a development checkout from an installed package, and the junction
 * links that only a checkout may have.
 *
 * `moumantai init` used to junction `$DSH_HOME/profiles/node_modules/@moumantai/*`
 * at this repository unconditionally. That is right when the CLI is being run
 * out of `packages/cli` — the profile has to resolve host packages that were
 * never published — and wrong the moment the CLI is installed from a registry,
 * where the junctions would point at a `node_modules` tree that has no
 * `packages/` in it at all and would silently shadow the packages pnpm just
 * installed into the profile.
 *
 * So the links are gated on {@link repoCheckout}, which answers a question
 * about *this* installation rather than about the machine: is the directory two
 * levels above `@moumantai/cli` a workspace root that still has the CLI's own
 * `src/`? A published tarball ships `lib/` only, and lands under a
 * `node_modules/@moumantai/` that is nobody's workspace root.
 *
 * @module @moumantai/cli/checkout
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** This package's root — `packages/cli`, whether running from `src/` or `lib/`. */
export const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

/**
 * The directory two levels above this package. In a checkout that is the
 * repository root; in an installation it is `node_modules`, which
 * {@link repoCheckout} then rejects.
 */
export const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..')

/** Workspace packages a checkout-run profile resolves through junctions. */
const PACKAGES: Array<[name: string, rel: string]> = [
  ['@moumantai/dsh-kernel', 'packages/dsh-kernel'],
  ['@moumantai/dsh-plugin', 'packages/dsh-plugin'],
  ['@moumantai/dsh-companion', 'packages/dsh-companion'],
  ['@moumantai/runtime', 'packages/runtime'],
  ['@moumantai/dsh', 'packages/dsh'],
  ['@moumantai/device-server', 'packages/device-server'],
  ['@moumantai/drafts', 'packages/drafts'],
  ['@moumantai/app', 'packages/app-sdk'],
  ['@moumantai/app-tools', 'packages/app-tools'],
  ['@moumantai/cli', 'packages/cli'],
  ['@moumantai/sdui-web', 'packages/sdui-web'],
  ['@moumantai/protocol', 'shared/protocol'],
]

/**
 * The checkout this CLI is running out of, if it is running out of one.
 *
 * @param root - the candidate root; defaults to {@link REPO_ROOT}.
 * @returns the absolute checkout root, or `undefined` for an installed package.
 */
export function repoCheckout(root: string = REPO_ROOT): string | undefined {
  const manifest = path.join(root, 'package.json')
  if (!existsSync(manifest)) return undefined
  let pkg: { workspaces?: unknown }
  try {
    pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { workspaces?: unknown }
  } catch {
    return undefined
  }
  const workspaces = Array.isArray(pkg.workspaces) ? (pkg.workspaces as unknown[]) : []
  if (!workspaces.some((glob) => typeof glob === 'string' && glob.startsWith('packages/')))
    return undefined
  // The member has to be THIS package, still in source form.
  const cliManifest = path.join(root, 'packages', 'cli', 'package.json')
  if (!existsSync(cliManifest) || !existsSync(path.join(root, 'packages', 'cli', 'src')))
    return undefined
  try {
    const cli = JSON.parse(readFileSync(cliManifest, 'utf8')) as { name?: string }
    return cli.name === '@moumantai/cli' ? root : undefined
  } catch {
    return undefined
  }
}

/**
 * Point `$DSH_HOME/profiles/node_modules/@moumantai/*` at a checkout.
 *
 * `--dump-config` and the Loader resolve bundles from the profile tree first and
 * this shared fallback second, so the links make unpublished host packages
 * resolvable without a registry. Windows gets junctions, which need no
 * privilege. An existing entry is left alone.
 *
 * This writes into a DSH-managed directory: `healProfilesModuleFallback`
 * (`@deepseek-ai/dsh-app-boot`) owns `$DSH_HOME/profiles/node_modules` for the
 * dsh installation's dependency closure, and these links rely on it leaving
 * names outside that closure alone.
 *
 * @param home - the harness home whose profile tree is linked.
 * @param repoRoot - the checkout to point at.
 * @returns the package names that were linked by this call.
 */
export function linkMoumantaiWorkspace(home: string, repoRoot: string = REPO_ROOT): string[] {
  const nm = path.join(home, 'profiles', 'node_modules')
  mkdirSync(path.join(nm, '@moumantai'), { recursive: true })
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  const linked: string[] = []
  for (const [name, rel] of PACKAGES) {
    const dest = path.join(nm, ...name.split('/'))
    if (existsSync(dest)) continue
    mkdirSync(path.dirname(dest), { recursive: true })
    symlinkSync(path.join(repoRoot, rel), dest, type)
    linked.push(name)
  }
  return linked
}
