/**
 * The installer, end to end against a REAL loader tree.
 *
 * What is real here: the Cordis Loader, the `cordis:include` subtree the app rows
 * live in, the built `@moumantai/runtime/app` row module, esbuild, better-sqlite3
 * and Drizzle migrations, the directory's staging and grant rules, and the preset
 * writer. What is stood in for: `dsh plugin add` (`writeFakeDsh`, which leaves
 * the profile the way pnpm would — pnpm itself is a network install, not a unit)
 * and the activator (lane I's, reduced to `registerRow` plus the
 * `update` that a re-install of an already-installed app delegates to).
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader, { Group, type EntryOptions, type EntryTree } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Database from 'better-sqlite3'
import { writeFakeDsh } from '@moumantai/test-support'
import { AppDirectory } from '../src/directory/index.ts'
import { AppBuilds } from '../src/builds/index.ts'
import { AppDatabases } from '../src/databases/index.ts'
import {
  MmtInstaller,
  Config as InstallerConfig,
  MissingIncludeError,
  PresetRootNotScannedError,
  assertPresetRootScanned,
  installedName,
} from '../src/install/index.ts'
import { directoryDomain } from '../src/domains/index.ts'
import { memoryDomain } from './support/memory-domain.ts'
import { FIXTURE_APP_DIR, makeProfile, pathToDirUrl, type TestProfile } from './support/profile.ts'
import type { AppRowConfig } from '../src/app/config.ts'

const INCLUDE_ROW = 'mmt-apps-include'

type IncludeTree = EntryTree & { filename: string; flushWrite?: () => Promise<unknown> }

interface Harness {
  ctx: Context
  installer: MmtInstaller
  directory: AppDirectory
  databases: AppDatabases
  include: IncludeTree
  profile: TestProfile
  presetRoot: string
  registeredRows: string[]
  updates: string[]
  removed: string[]
  dispose(): Promise<void>
}

async function harness(includeRow = INCLUDE_ROW): Promise<Harness> {
  const profile = makeProfile()
  // The launcher child resolves `profiles/<name>` under `DSH_HOME`, which a real
  // host already carries in its environment and passes down.
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = profile.home
  const ctx = new Context()
  // What `dsh-app-boot`'s `boot()` sets before mounting: rows of the profile's
  // root include resolve relative paths against the profile directory (P3).
  ctx.baseUrl = pathToDirUrl(profile.dir)
  await ctx.plugin(Loader, { baseUrl: pathToDirUrl(profile.dir) })
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.group = Group
  await ctx.loader.create({
    id: INCLUDE_ROW,
    name: 'cordis:include',
    config: { path: './moumantai/apps.cordis.yml', initial: [] },
  } as unknown as Omit<EntryOptions, 'id'>)
  await ctx.loader.await()

  const directory = new AppDirectory(ctx, memoryDomain(directoryDomain))
  new AppBuilds(ctx, { buildsRoot: './.moumantai/builds' })
  const databases = new AppDatabases(ctx, {
    appsRoot: path.join(profile.home, 'moumantai', 'apps'),
  })

  // The activator is lane I's. The app row plugin registers with it, and
  // `update` is reachable from `install` too: re-installing an app that is
  // already in the directory IS an update, and has to take the update path
  // rather than migrating the live database file underneath a warm generation.
  // The stub runs `apply` the way the real one does — inside the update, after
  // the drain — so the row and directory writes still happen.
  const registeredRows: string[] = []
  const updates: string[] = []
  ctx.provide('mmtActivator', {
    registerRow(appId: string, handle: { config: AppRowConfig }) {
      registeredRows.push(`${appId}@${handle.config.artifactHash.slice(0, 8)}`)
      return () => {}
    },
    async update(appId: string, _next: AppRowConfig, apply: () => Promise<void>) {
      updates.push(appId)
      await apply()
    },
    peek() {
      return undefined
    },
  } as never)

  const presetRoot = path.join(profile.home, 'moumantai', 'presets')
  // DSH 0.2.2 in-process preset registry stand-in: tracks per-app presets
  // registered and unregistered by mounted `AppRow` fibers.
  const registeredPresets = new Map<string, unknown>()
  ctx.provide('agentPresets', {
    roots: [{ path: presetRoot, trust: 'user' }],
    async register(definition: { id: string }) {
      if (registeredPresets.has(definition.id)) {
        throw new Error(`Duplicate agent preset: ${definition.id}`)
      }
      registeredPresets.set(definition.id, definition)
      return async () => {
        registeredPresets.delete(definition.id)
      }
    },
  } as never)
  const installer = new MmtInstaller(
    ctx,
    InstallerConfig.parse({
      presetRoot,
      includeRow,
      profile: profile.name,
      dshBin: writeFakeDsh(profile.home),
      installTimeoutMs: 60_000,
    }),
  )

  const removed: string[] = []
  ctx.on('moumantai/app/removed', (payload) => void removed.push(payload.appId))

  return {
    ctx,
    installer,
    directory,
    databases,
    include: ctx.loader.resolve(INCLUDE_ROW).subtree as IncludeTree,
    profile,
    presetRoot,
    registeredRows,
    updates,
    removed,
    async dispose() {
      await ctx.fiber.dispose()
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      profile.dispose()
    },
  }
}

/** A copy of the fixture package with a different id / capability set. */
function forkFixture(home: string, id: string, capabilities: string[]): string {
  const dir = path.join(home, 'src', id)
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  fs.cpSync(FIXTURE_APP_DIR, dir, { recursive: true })
  const file = path.join(dir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    name: string
    moumantai: Record<string, unknown>
  }
  pkg.name = `@moumantai-apps/${id}`
  pkg.moumantai = { ...pkg.moumantai, id, capabilities }
  fs.writeFileSync(file, JSON.stringify(pkg, undefined, 2), 'utf8')
  return dir
}

/**
 * Make a forked fixture declare secrets, by editing its entry the way an author
 * would. The shipped fixture stays untouched: every test that leans on it
 * expects an app with no credential requirement at all.
 */
function declareSecrets(dir: string, names: readonly string[]): void {
  const file = path.join(dir, 'index.ts')
  const source = fs.readFileSync(file, 'utf8')
  const edited = source.replace(
    'export default defineApp({',
    `export default defineApp({
  secrets: ${JSON.stringify(names)},`,
  )
  if (edited === source) throw new Error('fixture edit did not apply; index.ts changed shape')
  fs.writeFileSync(file, edited, 'utf8')
}

/** The specs the stand-in launcher was asked to add, in order. */
function dshCalls(harness: Harness): string[] {
  const log = path.join(harness.profile.home, 'fake-dsh.log')
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/) : []
}

let h: Harness | undefined

afterEach(async () => {
  await h?.dispose()
  h = undefined
})

describe('MmtInstaller.install', () => {
  it('installs the fixture: package, artifact, database, record, preset, loader row', async () => {
    h = await harness()
    const record = await h.installer.install(FIXTURE_APP_DIR, { approve: true })

    expect(record.appId).toBe('test-app')
    expect(record.state).toBe('active')
    expect(record.sdk).toBe('^0.2.0')
    expect(record.packageName).toBe('@moumantai-apps/test-app')
    expect(record.dbSchemaHash).toMatch(/^[a-f0-9]{64}$/)

    // (a) the package landed in the profile the way `dsh plugin add` leaves it
    const profileManifest = JSON.parse(
      fs.readFileSync(path.join(h.profile.dir, 'package.json'), 'utf8'),
    ) as {
      dependencies: Record<string, string>
    }
    expect(profileManifest.dependencies['@moumantai-apps/test-app']).toContain('link:')
    expect(fs.existsSync(path.join(h.profile.nodeModules, '@moumantai-apps', 'test-app'))).toBe(
      true,
    )

    // (b) the build policy was merged in BEFORE the add, so pnpm runs the native builds
    const workspace = fs.readFileSync(path.join(h.profile.dir, 'pnpm-workspace.yaml'), 'utf8')
    expect(workspace).toContain('allowBuilds:\n  better-sqlite3: true\n  esbuild: true\n')
    expect(workspace).toContain('onlyBuiltDependencies:\n  - better-sqlite3\n  - esbuild\n')

    // (c) a content-hashed artifact inside the profile
    expect(record.artifact).toBe(`${pathToDirUrl(h.profile.buildsRoot)}${record.artifactHash}.js`)
    expect(fs.existsSync(path.join(h.profile.buildsRoot, `${record.artifactHash}.js`))).toBe(true)

    // (d) the database was created and migrated, and left closed
    const dbPath = h.databases.dbPath('test-app')
    expect(fs.existsSync(dbPath)).toBe(true)
    expect(h.databases.isOpen('test-app')).toBe(false)
    const raw = new Database(dbPath, { readonly: true })
    try {
      const tables = (
        raw.prepare("select name from sqlite_master where type='table'").all() as Array<{
          name: string
        }>
      ).map((r) => r.name)
      expect(tables).toContain('notes')
    } finally {
      raw.close()
    }

    // (e) a preset directory `dsh-agent-presets` can discover; no capabilities → empty composition
    const presetDir = path.join(h.presetRoot, 'mmt-test-app')
    expect(fs.readFileSync(path.join(presetDir, 'agent.cordis.yml'), 'utf8')).toBe('[]\n')
    expect(fs.readFileSync(path.join(presetDir, 'preset.yml'), 'utf8')).toContain(
      "name: 'Test App'",
    )

    // (f) the loader row is on disk and its fiber registered with both services
    const apps = fs.readFileSync(h.include.filename, 'utf8')
    expect(apps).toContain('id: mmt-app-test-app')
    expect(apps).toContain('@moumantai/runtime/app')
    expect(apps).toContain(record.artifactHash)
    expect(h.directory.isInstalled('test-app')).toBe(true)
    expect(h.directory.row('test-app')?.packageDir).toBe(record.packageDir)
    expect(h.registeredRows).toEqual([`test-app@${record.artifactHash.slice(0, 8)}`])
    expect(h.installer.rowPath('test-app')).toBe('mmt-apps-include:mmt-app-test-app')
  }, 60_000)

  it('parks an app that asks for an ungranted capability in staged, and approve() promotes it', async () => {
    h = await harness()
    const src = forkFixture(h.profile.home, 'needs-web', ['http'])
    const record = await h.installer.install(src)

    expect(record.state).toBe('staged')
    expect(record.requestedCapabilities).toEqual(['http'])
    expect(record.grantedCapabilities).toEqual([])
    expect(h.directory.listActive()).toEqual([])
    expect(h.directory.ungranted('needs-web')).toEqual(['http'])
    // Nothing the app has not been granted reaches the agent world yet.
    const composition = path.join(h.presetRoot, 'mmt-needs-web', 'agent.cordis.yml')
    expect(fs.readFileSync(composition, 'utf8')).toBe('[]\n')

    const granted = await h.installer.approve('needs-web')
    expect(granted).toEqual(['http'])
    expect(h.directory.get('needs-web')?.state).toBe('active')
    expect(h.directory.listActive().map((r) => r.appId)).toEqual(['needs-web'])
    const after = fs.readFileSync(composition, 'utf8')
    expect(after).toContain('@deepseek-ai/dsh-tool-web')
    expect(h.directory.get('needs-web')?.presetCapabilities).toEqual(['http'])
    // The row now carries the grant, so the agent binding derives the right allow-list.
    expect(h.directory.row('needs-web')?.grants).toEqual(['http'])
  }, 60_000)

  it('records the secret NAMES the spec declares, and only the names', async () => {
    h = await harness()
    const src = forkFixture(h.profile.home, 'needs-key', ['credentials'])
    declareSecrets(src, ['API_KEY'])

    const record = await h.installer.install(src, { approve: true })

    expect(record.secrets).toEqual(['API_KEY'])
    expect(h.directory.secrets('needs-key')).toEqual(['API_KEY'])
    expect(h.directory.secretRef('needs-key', 'API_KEY')).toBe('MOUMANTAI_NEEDS_KEY_API_KEY')
    // The record is a catalog entry, not a vault: it names the reference and
    // stops there. Nothing about a VALUE is written by the installer.
    expect(Object.keys(record)).not.toContain('secretValues')
  }, 60_000)

  it('an app that declares no secret records an empty list rather than nothing', async () => {
    h = await harness()
    const record = await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    expect(record.secrets).toEqual([])
  }, 60_000)

  it('refuses an app whose sdk range excludes this host before anything is built', async () => {
    h = await harness()
    const src = forkFixture(h.profile.home, 'from-the-future', [])
    const pkgFile = path.join(src, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as {
      moumantai: Record<string, unknown>
    }
    pkg.moumantai.sdk = '^99.0.0'
    fs.writeFileSync(pkgFile, JSON.stringify(pkg), 'utf8')

    await expect(h.installer.install(src)).rejects.toThrow(/SDK_RANGE|requires/)
    expect(fs.readdirSync(h.profile.buildsRoot)).toEqual([])
    expect(h.directory.get('from-the-future')).toBeUndefined()
    expect(fs.readFileSync(h.include.filename, 'utf8').trim()).toBe('[]')
  }, 60_000)

  it('is idempotent: re-installing the same source updates the row in place', async () => {
    h = await harness()
    const first = await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    const second = await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    expect(second.artifactHash).toBe(first.artifactHash)
    const apps = fs.readFileSync(h.include.filename, 'utf8')
    expect(apps.match(/id: mmt-app-test-app/g)).toHaveLength(1)
  }, 60_000)

  it('hands the build warnings back without persisting them', async () => {
    // The author's copy of an authoring warning rides on the install RESULT so
    // the CLI can print it under the line that says the app installed. It must
    // not reach the directory record: that is what `app list` reads back
    // forever, and a warning describes one build of one source tree, not the
    // app.
    h = await harness()
    const record = await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    expect(Array.isArray(record.warnings)).toBe(true)

    const persisted = h.directory.get('test-app')
    expect(persisted).toBeDefined()
    expect(persisted).not.toHaveProperty('warnings')
  }, 60_000)

  it('refuses an install whose loader row was filed under another id', async () => {
    // The installer passes a stable row id through a cast, because
    // `EntryTree.create` publishes `Omit<EntryOptions, 'id'>` while `ensureId()`
    // honours a supplied id. If a DSH bump ever stopped honouring it the cast
    // would keep compiling, every app would get a random id, and the next
    // `app update` or `app uninstall` would quietly find nothing. Faking that
    // future here proves the install fails loudly instead.
    h = await harness()
    const loader = h.ctx.loader
    const realCreate = loader.create.bind(loader)
    loader.create = (async (options: unknown, parent?: string) => {
      await realCreate(options as never, parent as never)
      return 'mmt-apps-include:some-id-nobody-asked-for'
    }) as typeof loader.create

    await expect(h.installer.install(FIXTURE_APP_DIR, { approve: true })).rejects.toThrow(
      /ROW_ID_NOT_HONOURED|some-id-nobody-asked-for|no longer honours/,
    )
    loader.create = realCreate
  }, 60_000)

  it('re-installing an installed app takes the UPDATE path, not the live file', async () => {
    // `install` used to fall through to `mmtDatabases.create`, whose first act
    // is to close the open handle and run `migrate()` against the live database
    // — the handle a warm generation opened at activation and still holds.
    // Every tool and face for that app then threw until eviction or a restart.
    // `update` drains the generation, migrates a COPY and swaps it.
    h = await harness()
    await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    expect(h.updates).toEqual([])

    await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    expect(h.updates).toEqual(['test-app'])
    // …and adds the package once, not once more for the update it becomes.
    expect(dshCalls(h)).toEqual([FIXTURE_APP_DIR, FIXTURE_APP_DIR])
  }, 60_000)

  it('leaves no record when a step after the record would have been written fails', async () => {
    // A record is what `app list`, the launcher and `update` believe; one for an
    // app with no loader row is an app nothing can run or update.
    h = await harness()
    const loader = h.ctx.loader
    const realCreate = loader.create.bind(loader)
    loader.create = (async () => {
      throw new Error('the loader refused the row')
    }) as typeof loader.create

    await expect(h.installer.install(FIXTURE_APP_DIR, { approve: true })).rejects.toThrow(
      'the loader refused the row',
    )
    loader.create = realCreate
    expect(h.directory.get('test-app')).toBeUndefined()
    expect(h.directory.grants('test-app')).toEqual([])
  }, 60_000)
})

describe('MmtInstaller identifies the package it added', () => {
  it('re-adds a git spec, which leaves the profile manifest unchanged', async () => {
    // pnpm saves a git spec verbatim and a re-add changes nothing in the
    // profile manifest, so a before/after diff found no package at all.
    h = await harness()
    const src = forkFixture(h.profile.home, 'from-git', [])
    const spec = `git+${pathToFileURL(src).href}`
    const first = await h.installer.install(spec, { approve: true })
    const again = await h.installer.install(spec, { approve: true })
    expect(first.packageName).toBe('@moumantai-apps/from-git')
    expect(again.packageName).toBe('@moumantai-apps/from-git')
    expect(again.sourceKind).toBe('git')
    expect((await h.installer.update('from-git')).packageName).toBe('@moumantai-apps/from-git')
  }, 120_000)

  it('keeps two concurrent installs of different apps apart', async () => {
    h = await harness()
    const one = forkFixture(h.profile.home, 'app-one', [])
    const two = forkFixture(h.profile.home, 'app-two', [])
    const [a, b] = await Promise.all([
      h.installer.install(`git+${pathToFileURL(one).href}`, { approve: true }),
      h.installer.install(`git+${pathToFileURL(two).href}`, { approve: true }),
    ])
    expect([a.appId, a.packageName]).toEqual(['app-one', '@moumantai-apps/app-one'])
    expect([b.appId, b.packageName]).toEqual(['app-two', '@moumantai-apps/app-two'])
    const manifest = JSON.parse(
      fs.readFileSync(path.join(h.profile.dir, 'package.json'), 'utf8'),
    ) as { dependencies: Record<string, string> }
    expect(Object.keys(manifest.dependencies).sort()).toEqual([
      '@moumantai-apps/app-one',
      '@moumantai-apps/app-two',
    ])
  }, 120_000)

  it('reads the name off the spec, never off what else is in the profile', () => {
    const deps = {
      '@moumantai-apps/notes': 'git+https://example.test/notes.git',
      'spend-tracker': '^1.2.0',
      '@scope/cards': '2.0.0',
    }
    expect(installedName('git+https://example.test/notes.git', deps)).toBe('@moumantai-apps/notes')
    expect(installedName('spend-tracker', deps)).toBe('spend-tracker')
    expect(installedName('spend-tracker@^1', deps)).toBe('spend-tracker')
    expect(installedName('@scope/cards@2.0.0', deps)).toBe('@scope/cards')
    expect(installedName('github:someone/other', deps)).toBeUndefined()
    expect(installedName('not-added', deps)).toBeUndefined()
  })
})

describe('MmtInstaller serializes per app', () => {
  it('runs two concurrent updates of one app one after the other, and never blocks another app', async () => {
    // The dev watcher's rebuild and a manual update (or a draft promote) reach
    // `update` for one app independently. Interleaved, they ran two `dsh plugin
    // add`s at once and each built its record from a `previous` the other was
    // about to replace.
    h = await harness()
    await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    await h.installer.install(forkFixture(h.profile.home, 'other-app', []), { approve: true })

    // Every update body starts, synchronously, by reading the app's record.
    const started: string[] = []
    const require = h.directory.require.bind(h.directory)
    h.directory.require = ((appId: string) => {
      started.push(appId)
      return require(appId)
    }) as typeof h.directory.require

    // The first `test-app` swap parks inside the activator until released,
    // then fails — a failed update must not wedge the ones queued behind it.
    const log: string[] = []
    let entered!: () => void
    const parked = new Promise<void>((resolve) => (entered = resolve))
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const activator = h.ctx.mmtActivator as unknown as {
      update(appId: string, next: AppRowConfig, apply: () => Promise<void>): Promise<void>
    }
    let calls = 0
    activator.update = async (appId, _next, apply) => {
      const n = appId === 'test-app' ? (calls += 1) : 0
      log.push(`enter ${appId} ${String(n)}`)
      if (n === 1) {
        entered()
        await gate
        log.push(`exit ${appId} ${String(n)}`)
        throw new Error('first swap failed')
      }
      await apply()
      log.push(`exit ${appId} ${String(n)}`)
    }

    const first = h.installer.update('test-app')
    const second = h.installer.update('test-app')
    await parked
    // The second call has not even read its record: it waits on the first.
    expect(started).toEqual(['test-app'])

    // Another app is not held up by it.
    await h.installer.update('other-app')

    release()
    await expect(first).rejects.toThrow('first swap failed')
    await second
    expect(log).toEqual([
      'enter test-app 1',
      'enter other-app 0',
      'exit other-app 0',
      'exit test-app 1',
      'enter test-app 2',
      'exit test-app 2',
    ])
    expect(started).toEqual(['test-app', 'other-app', 'test-app'])
  }, 120_000)
})

describe('MmtInstaller.approve is serialized with the app', () => {
  it('waits for an update of the same app in flight rather than interleaving with it', async () => {
    // `approve` reads the record, then writes grants, preset and row. Run
    // beside an update, it wrote them against a record the update replaced.
    h = await harness()
    const src = forkFixture(h.profile.home, 'wants-web', ['http'])
    await h.installer.install(src)
    expect(h.directory.get('wants-web')?.state).toBe('staged')

    const log: string[] = []
    const approve = h.directory.approve.bind(h.directory)
    h.directory.approve = (async (appId: string) => {
      log.push('approve')
      return await approve(appId)
    }) as typeof h.directory.approve
    let entered!: () => void
    const parked = new Promise<void>((resolve) => (entered = resolve))
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const activator = h.ctx.mmtActivator as unknown as {
      update(appId: string, next: AppRowConfig, apply: () => Promise<void>): Promise<void>
    }
    activator.update = async (_appId, _next, apply) => {
      log.push('update enter')
      entered()
      await gate
      await apply()
      log.push('update exit')
    }

    const updating = h.installer.update('wants-web')
    await parked
    const approving = h.installer.approve('wants-web')
    // Give an unserialized approve every chance to run into the parked update.
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    expect(log).toEqual(['update enter'])

    release()
    await updating
    expect(await approving).toEqual(['http'])
    expect(log).toEqual(['update enter', 'update exit', 'approve'])
    expect(h.directory.get('wants-web')?.state).toBe('active')
  }, 120_000)
})

describe('MmtInstaller.update capabilities', () => {
  it('stages an update that asks for a new capability; dropping one does not', async () => {
    h = await harness()
    const src = forkFixture(h.profile.home, 'grows', ['http'])
    await h.installer.install(src, { approve: true })
    const pkgFile = path.join(src, 'package.json')
    const ask = (capabilities: string[]): void => {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as {
        moumantai: Record<string, unknown>
      }
      pkg.moumantai.capabilities = capabilities
      fs.writeFileSync(pkgFile, JSON.stringify(pkg), 'utf8')
    }

    ask(['http', 'assets'])
    const staged = await h.installer.update('grows')
    expect(staged.state).toBe('staged')
    expect(staged.requestedCapabilities).toEqual(['http', 'assets'])
    expect(staged.grantedCapabilities).toEqual(['http'])
    expect(h.directory.ungranted('grows')).toEqual(['assets'])

    ask([])
    const dropped = await h.installer.update('grows')
    expect(dropped.state).toBe('active')
    expect(dropped.grantedCapabilities).toEqual([])
  }, 120_000)

  it('a failed update leaves the previous grants, requested set, state and preset', async () => {
    // They used to be written before the swap: a migration or row update that
    // failed after them left a record describing a generation that never ran.
    h = await harness()
    const src = forkFixture(h.profile.home, 'wants-web', [])
    await h.installer.install(src, { approve: true })
    const pkgFile = path.join(src, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as {
      moumantai: Record<string, unknown>
    }
    pkg.moumantai.capabilities = ['http']
    fs.writeFileSync(pkgFile, JSON.stringify(pkg), 'utf8')
    const loader = h.ctx.loader
    const realUpdate = loader.update.bind(loader)
    loader.update = (async () => {
      throw new Error('the row did not restart')
    }) as typeof loader.update

    await expect(h.installer.update('wants-web', { approve: true })).rejects.toThrow(
      'the row did not restart',
    )
    loader.update = realUpdate
    const record = h.directory.get('wants-web')
    expect(record?.requestedCapabilities).toEqual([])
    expect(record?.grantedCapabilities).toEqual([])
    expect(record?.state).toBe('active')
    expect(h.directory.grants('wants-web')).toEqual([])
    const composition = path.join(h.presetRoot, 'mmt-wants-web', 'agent.cordis.yml')
    expect(fs.readFileSync(composition, 'utf8')).toBe('[]\n')
  }, 60_000)
})

describe('canonical layout after install (rewritten v1 `workspace`)', () => {
  it('every artefact lands at the path the plan names, and nowhere else', async () => {
    h = await harness()
    const record = await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    const { home, dir } = h.profile

    // Per-profile: the installed package and its hash-addressed artifact.
    expect(path.join(dir, 'node_modules', '@moumantai-apps', 'test-app')).toSatisfy(fs.existsSync)
    expect(path.join(dir, '.moumantai', 'builds', `${record.artifactHash}.js`)).toSatisfy(
      fs.existsSync,
    )
    expect(path.join(dir, 'moumantai', 'apps.cordis.yml')).toSatisfy(fs.existsSync)

    // Per-home: app data and the agent preset roster, shared across profiles.
    expect(path.join(home, 'moumantai', 'apps', 'test-app', 'db.sqlite')).toSatisfy(fs.existsSync)
    expect(path.join(home, 'moumantai', 'presets', 'mmt-test-app', 'agent.cordis.yml')).toSatisfy(
      fs.existsSync,
    )

    // v1 wrote a per-home `apps-src/` copy of every app and a `platform.db`;
    // v2 has neither — the package lives in the profile and state lives in domains.
    expect(fs.existsSync(path.join(home, 'apps-src'))).toBe(false)
    expect(fs.existsSync(path.join(home, 'platform.db'))).toBe(false)
  }, 60_000)
})

describe('MmtInstaller.uninstall', () => {
  it('removes the row, the preset, the data and the record, and announces it', async () => {
    h = await harness()
    const record = await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    const appDir = h.databases.appDir('test-app')
    expect(fs.existsSync(appDir)).toBe(true)

    expect(await h.installer.uninstall('test-app')).toBe(true)

    expect(fs.readFileSync(h.include.filename, 'utf8').trim()).toBe('[]')
    expect(h.directory.isInstalled('test-app')).toBe(false)
    expect(h.directory.get('test-app')).toBeUndefined()
    expect(fs.existsSync(path.join(h.presetRoot, 'mmt-test-app'))).toBe(false)
    expect(fs.existsSync(appDir)).toBe(false)
    expect(h.removed).toEqual(['test-app'])
    // The artifact is content-addressed and shared; removal does not touch it.
    expect(fs.existsSync(path.join(h.profile.buildsRoot, `${record.artifactHash}.js`))).toBe(true)
  }, 60_000)

  it('keepData leaves the database in place', async () => {
    h = await harness()
    await h.installer.install(FIXTURE_APP_DIR, { approve: true })
    await h.installer.uninstall('test-app', { keepData: true })
    expect(fs.existsSync(h.databases.dbPath('test-app'))).toBe(true)
  }, 60_000)
})

describe('MmtInstaller wiring', () => {
  it('names the include row it could not find rather than failing deep in the loader', async () => {
    h = await harness('not-mounted')
    expect(() => h!.installer.rowPath('x')).toThrow(MissingIncludeError)
  })

  it('resolves the apps composition inside the profile', async () => {
    h = await harness()
    expect(h.installer.appsFile()).toBe(path.join(h.profile.dir, 'moumantai', 'apps.cordis.yml'))
  })
})

describe('presetRoot must be a root dsh-agent-presets scans', () => {
  it('accepts the same directory, however it is spelled', () => {
    const root = path.join('C:', 'home', 'moumantai', 'presets')
    expect(() =>
      assertPresetRootScanned(root, [{ path: path.join(root, '..', 'presets') }]),
    ).not.toThrow()
  })

  it('refuses a directory the roster does not scan, naming both sides', () => {
    let thrown: unknown
    try {
      assertPresetRootScanned('/home/.moumantai/presets', [{ path: '/home/moumantai/presets' }])
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(PresetRootNotScannedError)
    const err = thrown as PresetRootNotScannedError
    expect(err.code).toBe('PRESET_ROOT_NOT_SCANNED')
    expect(err.message).toContain('/home/.moumantai/presets')
    expect(err.message).toContain('/home/moumantai/presets')
  })

  it('refuses a roster with no roots at all', () => {
    expect(() => assertPresetRootScanned('/x/presets', [])).toThrow(PresetRootNotScannedError)
  })

  it('allows MmtInstaller construction with optional presetRoot (DSH 0.2.2 registers presets in-process)', async () => {
    h = await harness()
    expect(
      () =>
        new MmtInstaller(
          h!.ctx.isolate('mmtInstaller'),
          InstallerConfig.parse({
            includeRow: INCLUDE_ROW,
            profile: h!.profile.name,
          }),
        ),
    ).not.toThrow()
  })
})
