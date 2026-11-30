/**
 * Making Moumantai's own DSH profile.
 *
 * DSH runs one profile per product in ONE shared `$DSH_HOME`, one process each:
 * its `web`, `acp`, `headless` and `sdk` templates are `dsh-base` plus an app
 * bundle, and `sdk-minimal` is a standalone tree. `@moumantai/dsh-kernel` is
 * standalone like `sdk-minimal` — a complete Cordis tree with its own timer,
 * model, session and storage rows — so it cannot be composed with `dsh-base`
 * or any other full bundle: the row ids collide and the boot fails
 * (`duplicate loader entry id: timer`). A Moumantai profile therefore names the
 * two Moumantai bundles and nothing else, and `init` refuses, untouched, a
 * profile that names anything more.
 *
 * Nothing is lost by that. Everything a user configures for DSH lives in the
 * home, not the profile — `.credentials.yaml` (API keys and logins),
 * `settings.yaml` (provider routes and the saved `agent-default-model`), `.env`
 * and `$DSH_HOME/cordis.patch.yml` — so the Moumantai profile sees all of it.
 * What stays per profile is what must: plugins, skills, hooks and agent
 * instructions, which Moumantai's agents must not inherit from a coding harness.
 *
 * `initProfile` from `@deepseek-ai/dsh-app-boot` writes a manifest, an empty
 * user patch layer and `pnpm-workspace.yaml`, and **never overwrites an existing
 * file**. On top of it this module adds what the Moumantai composition needs and
 * `initProfile` does not know about:
 *
 *  - `"type": "module"` in the manifest: app artifacts are ESM `.js` files under
 *    `<profile>/.moumantai/builds/`, and the profile manifest is the nearest
 *    `package.json` Node consults for them.
 *  - the build-script answers in `pnpm-workspace.yaml` (`BUILD_POLICY`, as
 *    `allowBuilds` and `onlyBuiltDependencies`): pnpm 11 fails an install on
 *    any build script nobody approved and pnpm 10 skips it silently, so
 *    `better-sqlite3` would never get its native binding (P15/P5).
 *  - `<profile>/moumantai/`: the `mmt-apps-include` row writes
 *    `apps.cordis.yml` through an atomic `.tmp` rename, and `Include` does not
 *    create its parent directory.
 *  - `$DSH_HOME/moumantai/presets/mmt-home/`: `dsh-agent-presets` is configured
 *    with `default: mmt-home`, and a missing default preset is a mount-time
 *    failure for every agent (P1). The edit agent's `mmt-edit` is not written
 *    here: it ships inside `@moumantai/drafts`, as a root the kernel lists first.
 *
 * @module @moumantai/cli/profile
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { initProfile } from '@deepseek-ai/dsh-app-boot'
import { ensureBuiltDependencies } from '@moumantai/runtime'
import { linkMoumantaiWorkspace, repoCheckout } from './checkout.ts'

/** The two bundle layers a standalone Moumantai profile composes, in order. */
export const BUNDLES = ['@moumantai/dsh-kernel', '@moumantai/dsh-plugin'] as const

/** The two additive bundle layers composed onto a DSH Web / Desktop profile. */
export const COMPANION_BUNDLES = ['@moumantai/dsh-plugin', '@moumantai/dsh-companion'] as const

/** Default base bundles seeded when `--companion` creates a brand-new `web` profile. */
export const DSH_WEB_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] as const

/** The default agent preset id the kernel's `agent-presets` row names. */
export const DEFAULT_PRESET_ID = 'mmt-home'

/** What {@link initMoumantaiProfile} did, so `init` can print it and a test can assert it. */
export interface ProfileInitResult {
  /** The profile directory. */
  dir: string
  /** Whether the profile manifest was created by this call. */
  created: boolean
  /** Bundles this call added to `dsh.profile.bundles` (empty when they were there). */
  addedBundles: string[]
  /** Whether the build-script answers (`allowBuilds` / `onlyBuiltDependencies`) had to be merged in. */
  wroteBuiltDependencies: boolean
  /** Whether this call set `"type": "module"` on the profile manifest. */
  wroteModuleType: boolean
  /** The checkout the profile was junction-linked at, or `undefined` when installed. */
  linkedCheckout?: string
  /** Package names linked by this call. */
  linked: string[]
  /** The default preset directory, created when absent. */
  presetDir: string
}

/**
 * Create or update one Moumantai profile.
 *
 * Idempotent: running it twice adds nothing the second time.
 *
 * @param profileDir - `$DSH_HOME/profiles/<name>`.
 * @param options - override the checkout detection (tests, and the composition gate).
 * @returns what changed.
 * @throws when the profile already composes a bundle other than {@link BUNDLES};
 *   nothing is written in that case.
 */
export function initMoumantaiProfile(
  profileDir: string,
  options: { repoRoot?: string | undefined; link?: boolean } = {},
): ProfileInitResult {
  const manifestPath = path.join(profileDir, 'package.json')
  const created = !existsSync(manifestPath)
  // Before anything is written, so a refused profile is left byte-identical.
  if (!created) assertMoumantaiOnly(profileDir, manifestPath)

  mkdirSync(profileDir, { recursive: true })
  initProfile(profileDir, BUNDLES)

  const manifest = composeManifest(manifestPath)
  const wroteBuiltDependencies = ensureBuiltDependencies(profileDir)

  // `cordis:include` writes `apps.cordis.yml` into this directory but does not
  // create it.
  mkdirSync(path.join(profileDir, 'moumantai'), { recursive: true })

  const home = path.resolve(profileDir, '..', '..')
  const presetDir = writeDefaultPreset(home)

  const checkout = options.repoRoot ?? repoCheckout()
  const shouldLink = options.link ?? checkout !== undefined
  const linked = shouldLink && checkout !== undefined ? linkMoumantaiWorkspace(home, checkout) : []

  return {
    dir: profileDir,
    created,
    addedBundles: manifest.added,
    wroteBuiltDependencies,
    wroteModuleType: manifest.wroteModuleType,
    ...(shouldLink && checkout !== undefined ? { linkedCheckout: checkout } : {}),
    linked,
    presetDir,
  }
}

/**
 * Attach Moumantai as an additive companion onto a DSH `web` or `desktop`
 * profile (preserving existing DSH bundles such as `dsh-base` and
 * `dsh-web-app`, and appending `@moumantai/dsh-plugin` +
 * `@moumantai/dsh-companion`).
 *
 * Idempotent: running it twice adds nothing the second time. Refuses a profile
 * that composes `@moumantai/dsh-kernel` (use standalone `moumantai init` for
 * those).
 */
export function initCompanionProfile(
  profileDir: string,
  options: { repoRoot?: string | undefined; link?: boolean } = {},
): ProfileInitResult {
  const manifestPath = path.join(profileDir, 'package.json')
  const created = !existsSync(manifestPath)

  if (!created) {
    const existing = JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifest
    if (bundlesOf(existing).includes('@moumantai/dsh-kernel')) {
      throw new Error(
        `The profile at ${profileDir} is a standalone Moumantai profile (@moumantai/dsh-kernel). ` +
          'Run `moumantai init --companion --profile web` (or `--profile desktop`) to attach the ' +
          'companion to a DSH Web or Desktop profile instead.',
      )
    }
  }

  mkdirSync(profileDir, { recursive: true })
  if (created) {
    initProfile(profileDir, [...DSH_WEB_BUNDLES, ...COMPANION_BUNDLES])
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifest
  const current = bundlesOf(manifest)
  const added = COMPANION_BUNDLES.filter((b) => !current.includes(b))
  const wroteModuleType = manifest.type !== 'module'
  if (added.length > 0 || wroteModuleType) {
    const next = {
      ...manifest,
      type: 'module',
      dsh: {
        ...manifest.dsh,
        profile: {
          ...manifest.dsh?.profile,
          bundles: [...current, ...added],
        },
      },
    }
    writeFileSync(manifestPath, `${JSON.stringify(next, undefined, 2)}\n`, 'utf8')
  }

  const wroteBuiltDependencies = ensureBuiltDependencies(profileDir)
  mkdirSync(path.join(profileDir, 'moumantai'), { recursive: true })

  const home = path.resolve(profileDir, '..', '..')
  const presetDir = writeDefaultPreset(home)

  const checkout = options.repoRoot ?? repoCheckout()
  const shouldLink = options.link ?? checkout !== undefined
  const linked = shouldLink && checkout !== undefined ? linkMoumantaiWorkspace(home, checkout) : []

  return {
    dir: profileDir,
    created,
    addedBundles: created ? [...DSH_WEB_BUNDLES, ...COMPANION_BUNDLES] : [...added],
    wroteBuiltDependencies,
    wroteModuleType,
    ...(shouldLink && checkout !== undefined ? { linkedCheckout: checkout } : {}),
    linked,
    presetDir,
  }
}

/** A manifest's `dsh.profile.bundles`, as written (non-strings included, so they are refused too). */
function bundlesOf(manifest: ProfileManifest): unknown[] {
  const bundles = manifest.dsh?.profile?.bundles
  return Array.isArray(bundles) ? (bundles as unknown[]) : []
}

interface ProfileManifest {
  type?: unknown
  dsh?: { profile?: { bundles?: unknown; patchReload?: unknown } }
}

/**
 * Refuse a profile that already composes another product.
 *
 * @param profileDir - the profile directory, named in the message.
 * @param manifestPath - its `package.json`.
 * @throws naming the foreign bundles and what to do instead.
 */
function assertMoumantaiOnly(profileDir: string, manifestPath: string): void {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifest
  const foreign = bundlesOf(manifest)
    .filter((bundle) => !(BUNDLES as readonly unknown[]).includes(bundle))
    .map((bundle) => (typeof bundle === 'string' ? bundle : JSON.stringify(bundle)))
  if (foreign.length === 0) return
  throw new Error(
    `The profile at ${profileDir} composes ${foreign.join(', ')}. Moumantai needs its own ` +
      'profile: its kernel is a complete tree and cannot be combined with another DSH ' +
      'product. Nothing is lost by that — it reads the same $DSH_HOME, so your API keys, ' +
      'logins, settings and chosen model are shared with your DSH automatically. Run ' +
      '`moumantai init` for the default "moumantai" profile, or pass --profile with another ' +
      'fresh name. Nothing was changed.',
  )
}

/**
 * Bring a Moumantai profile manifest to exactly the two bundles, in order, and
 * `"type": "module"`, leaving every other key alone. A manifest already in
 * that shape is not rewritten.
 *
 * @param manifestPath - the profile's `package.json`.
 * @returns the bundles added and whether `type` was set.
 */
function composeManifest(manifestPath: string): { added: string[]; wroteModuleType: boolean } {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifest
  const current = bundlesOf(manifest)
  const added = BUNDLES.filter((bundle) => !current.includes(bundle))
  const inOrder = current.length === BUNDLES.length && BUNDLES.every((b, i) => current[i] === b)
  const wroteModuleType = manifest.type !== 'module'
  if (inOrder && !wroteModuleType) return { added: [], wroteModuleType: false }

  const next = {
    ...manifest,
    type: 'module',
    dsh: { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: [...BUNDLES] } },
  }
  writeFileSync(manifestPath, `${JSON.stringify(next, undefined, 2)}\n`, 'utf8')
  return { added: [...added], wroteModuleType }
}

/**
 * Write the default agent preset the kernel's `agent-presets` row names: an
 * empty composition. An existing file is never overwritten.
 *
 * @param home - the harness home whose `moumantai/presets` root is seeded.
 * @returns the default preset's directory.
 */
export function writeDefaultPreset(home: string): string {
  const dir = path.join(home, 'moumantai', 'presets', DEFAULT_PRESET_ID)
  mkdirSync(dir, { recursive: true })
  const composition = path.join(dir, 'agent.cordis.yml')
  if (!existsSync(composition)) writeFileSync(composition, '[]\n', 'utf8')
  const meta = path.join(dir, 'preset.yml')
  if (!existsSync(meta)) {
    writeFileSync(meta, 'name: Moumantai Home\ndescription: Moumantai home agent preset\n', 'utf8')
  }
  return dir
}
