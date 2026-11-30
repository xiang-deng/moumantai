/**
 * Installing by registry id, end to end, on the REAL composed profile.
 *
 * This is the one test in the lane that is not about intent. Everything else
 * asserts what `gitSpecFor` produces; this asserts that what it produces is
 * what pnpm accepts — through the actual path a user's `moumantai app install
 * <id> --from <catalog>` takes:
 *
 *   `mmtRegistry.resolve(id, { from })`  → a pnpm git specifier
 *   `mmtInstaller.install(source)`       → the REAL `dsh plugin --profile … add`
 *   `dsh plugin`                         → the REAL pnpm (`spawnSync`, `shell` on Windows)
 *   pnpm                                 → `git ls-remote` + a git fetch of a local repo
 *   then build, stage-validate, migrate, directory record, preset, loader row
 *
 * Nothing is faked but the LLM. The catalog is a git repository this test
 * creates in a temp directory, with the fixture app committed under a
 * subdirectory, so the fetch is real git over `git+file://` and never touches a
 * network.
 *
 * Why it matters that this is real: a wrong specifier shape does NOT fail. With
 * a literal `&` (the shape the decision note spells) `dsh plugin add` on Windows
 * exits 0 having installed the repository ROOT under the package name
 * `repo#main`, because Node's `shell: true` spawn hands `cmd.exe` an unescaped
 * command separator. `%26` is what survives, and this test is what says so.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bootTestHost, fixtureAppDir, tempHome, type TestHost } from '@moumantai/test-support'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type {} from '@deepseek-ai/dsh-settings'
import { gitFileUrl } from '@moumantai/runtime/registry'
import type {} from '@moumantai/runtime'

const APP_ID = 'test-app'
/** Where the app package sits inside the catalog repository. */
const APP_SUBDIR = 'packages/test-app'
/** The branch the catalog repository is committed on. */
const CATALOG_REF = 'main'

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* git keeps a handle a beat longer on Windows; temp dirs are disposable */
    }
  }
})

/**
 * Set the shipped `mmt-registry` row's config — the namespace's composition
 * `base` layer.
 *
 * An id-match patch layer UPDATES the row `packages/dsh-plugin/cordis.patch.yml`
 * already carries, the way `bootTestHost`'s own overlay does for
 * `mmt-device-server`. Inserting it a second time is a `duplicate loader entry
 * id`.
 */
function registryBase(
  registries: Array<{ name: string; url: string; ref?: string }>,
): PatchOptions {
  return { id: 'mmt-registry', config: { registries } }
}

/**
 * A git repository holding one catalog and the fixture app under a subdirectory.
 *
 * `registry.json` points `repo:` at the repository itself as a `git+file://`
 * URL, which is exactly how a catalog on GitHub points at its own repository —
 * only the host differs.
 *
 * @returns the repository working directory.
 */
function buildCatalogRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-catalog-'))
  temps.push(dir)
  const appDir = path.join(dir, ...APP_SUBDIR.split('/'))
  fs.mkdirSync(path.dirname(appDir), { recursive: true })
  fs.cpSync(fixtureAppDir, appDir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'registry.json'),
    JSON.stringify(
      {
        name: 'local-catalog',
        version: '2',
        apps: [
          {
            id: APP_ID,
            package: '@moumantai-apps/test-app',
            version: '0.1.0',
            subdir: APP_SUBDIR,
            description: 'The framework fixture app, catalogued',
            repo: gitFileUrl(dir),
            ref: CATALOG_REF,
            capabilities: [],
            sdk: '^0.2.0',
          },
        ],
      },
      undefined,
      2,
    ),
    'utf8',
  )
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  }
  git('init', '-q', '-b', CATALOG_REF)
  git('-c', 'user.email=test@moumantai.invalid', '-c', 'user.name=test', 'add', '-A')
  git(
    '-c',
    'user.email=test@moumantai.invalid',
    '-c',
    'user.name=test',
    'commit',
    '-q',
    '-m',
    'catalog',
  )
  return dir
}

describe('installing by registry id on the composed profile', () => {
  it('resolves an id from a local catalog and installs it through pnpm from a git repository', async () => {
    const catalog = buildCatalogRepo()
    // No patch at all: the SHIPPED `mmt-registry` row is what resolves here.
    // `--from <dir>` never consults the configured list, so the boot stays
    // hermetic even though the shipped default names a GitHub catalog.
    host = await bootTestHost({ home: tempHome() })
    const { ctx } = host

    // 1. Resolve. `--from <the catalog directory>` reads registry.json off
    //    disk; the entry's `repo:` is what makes the SOURCE a git spec.
    const resolved = await ctx.mmtRegistry.resolve(APP_ID, { from: catalog })
    expect(resolved.registry).toBe(catalog)
    expect(resolved.entry.package).toBe('@moumantai-apps/test-app')
    expect(resolved.source).toBe(`${gitFileUrl(catalog)}#${CATALOG_REF}%26path:/${APP_SUBDIR}`)
    // The shape, restated as the property that matters: no literal `&`.
    expect(resolved.source).not.toContain('&')

    // 2. Install. Real installer, real `dsh plugin add`, real pnpm, real git.
    const record = await ctx.mmtInstaller.install(resolved.source, { approve: true })

    // pnpm honoured `path:` — the wrong spec shape installs the repository
    // ROOT (which has no package.json) under the name `<repo>#<ref>`.
    expect(record.packageName).toBe('@moumantai-apps/test-app')
    expect(record.appId).toBe(APP_ID)
    expect(record.sourceKind).toBe('git')
    expect(record.source).toBe(resolved.source)
    expect(record.state).toBe('active')

    // The profile manifest carries the spec verbatim, which is what `app
    // update` re-resolves from later.
    const manifest = JSON.parse(
      fs.readFileSync(path.join(host.profileDir, 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> }
    expect(manifest.dependencies?.['@moumantai-apps/test-app']).toContain('%26path:/')

    // 3. It is a real app: the row is mounted and a lease activates it.
    const lease = await ctx.mmtActivator.lease(APP_ID, 'view')
    try {
      expect(lease.app.appId).toBe(APP_ID)
      expect(lease.app.spec.faces.length).toBeGreaterThan(0)
      expect(lease.app.spec.tools.length).toBeGreaterThan(0)
    } finally {
      lease.release()
    }
  }, 300_000)

  it('registers mmt-registry and ships the apps catalog with no row config at all', async () => {
    // The shipped row carries no `config:` block on purpose: seeding a `base`
    // there would pin the list and make the schema default unreachable. So the
    // out-of-the-box catalog has to come from the schema, and this is what says
    // it does.
    host = await bootTestHost()
    const { ctx } = host

    const described = ctx.settings
      .describe({ redactSecrets: true })
      .find((d) => String(d.ns) === 'mmt-registry')
    expect(described, 'mmt-registry is not a registered settings namespace').toBeDefined()
    expect(described?.applies).toBe('live')
    expect(ctx.mmtRegistry.registries()).toEqual([
      {
        name: 'moumantai-apps',
        url: 'https://github.com/xiang-deng/moumantai-apps',
        ref: 'main',
      },
    ])

    // A write goes through the settings service, so it lands in the profile's
    // own `cordis.patch.yml` rather than in private row state.
    await ctx.mmtRegistry.add({ name: 'extra', url: 'github:o/extra' })
    expect(ctx.mmtRegistry.registries().map((r) => r.name)).toEqual(['moumantai-apps', 'extra'])
    const yaml = fs.readFileSync(path.join(host.profileDir, 'cordis.patch.yml'), 'utf8')
    expect(yaml).toContain('mmt-registry')
    expect(yaml).toContain('extra')
  }, 120_000)

  // 120 s like every other test here that boots a real host. These two were
  // on vitest's 5 s default, which held only while the suite ran alone: under
  // the full run they share a machine with a hundred other files and a real
  // pnpm install, and the timeout fired as a flake rather than a failure.
  it('layers the row config under a user profile patch section (D1)', async () => {
    // The three layers the settings seam resolves in order — schema default,
    // the row's `config:` as the composition base, then the operator's own
    // profile patch — with the operator winning.
    host = await bootTestHost({
      patch: [
        registryBase([{ name: 'house', url: 'https://github.com/o/house-apps', ref: 'main' }]),
      ],
      settings: {
        'mmt-registry': { registries: [{ name: 'operator', url: 'github:o/operator' }] },
      },
    })
    const { ctx } = host

    const described = ctx.settings
      .describe({ redactSecrets: true })
      .find((d) => String(d.ns) === 'mmt-registry')
    expect(described?.user).toEqual({
      registries: [{ name: 'operator', url: 'github:o/operator' }],
    })
    // The user layer wins outright: replacing the array rather than
    // concatenating, so the operator's list is the whole list.
    expect(ctx.mmtRegistry.registries()).toEqual([{ name: 'operator', url: 'github:o/operator' }])
  }, 120_000)
})
