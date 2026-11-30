/**
 * The dev loop, against the composed profile — the rewrite of v1's `hot-reload`.
 *
 * v1's version watched a source tree and re-imported a module into the same
 * process. There is no equivalent in v2 and there should not be: the thing that
 * has to change is a *loader row*, and the only correct way to change one is the
 * update path every other caller takes. So this test proves the whole chain
 * rather than the watcher in isolation:
 *
 *   edit a file in the linked checkout
 *     → the watcher debounces and calls `mmtInstaller.update(appId)`
 *     → a new artifact is built with a different content hash
 *     → `mmtActivator.update()` drains, disposes and remounts
 *     → `moumantai/app/updated` fires and the loader row carries the new hash
 *
 * The only stand-in is `dsh plugin add` (`writeFakeDsh` from `@moumantai/test-support`): pnpm is a
 * network install, not a unit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  bootTestHost,
  editFixtureFace,
  TEST_PROFILE,
  fixtureAppDir,
  tempHome,
  waitFor,
  writeFakeDsh,
  type TestHost,
} from '@moumantai/test-support'
import * as DevWatch from '../src/install/dev-watch.ts'
import { isIgnored, linkedApps } from '../src/install/dev-watch.ts'
import type { AppInstall } from '../src/domains/index.ts'
import type {} from '../src/events.ts'

const APP_ID = 'test-app'

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows releases the junction a beat later */
    }
  }
})

/** A writable copy of the fixture package — the author's checkout. */
function checkout(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-checkout-'))
  temps.push(dir)
  const pkg = path.join(dir, 'test-app')
  fs.cpSync(fixtureAppDir, pkg, { recursive: true })
  return pkg
}

function record(appId: string, overrides: Partial<AppInstall> = {}): AppInstall {
  return {
    appId,
    packageName: `@moumantai-apps/${appId}`,
    packageDir: `/src/${appId}`,
    version: '0.1.0',
    displayName: appId,
    description: '',
    icon: 'science',
    color: '#607D8B',
    sourceKind: 'local',
    source: `/src/${appId}`,
    artifact: 'file:///artifact.js',
    artifactHash: 'a'.repeat(64),
    manifestDigest: 'b'.repeat(64),
    dbSchemaHash: '',
    sdk: '^0.1.0',
    requestedCapabilities: [],
    grantedCapabilities: [],
    presetCapabilities: [],
    settingsVersion: 0,
    state: 'active',
    installedAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

describe('dev-watch selection rules', () => {
  it('watches only apps installed from a local checkout', () => {
    const records = [
      record('linked'),
      record('from-git', { sourceKind: 'git' }),
      record('from-registry', { sourceKind: 'registry' }),
      record('no-dir', { packageDir: '' }),
      record('as-link', { source: 'link:/src/as-link' }),
      // pnpm COPIES a `file:` source into its store, so the package directory
      // is not the author's checkout; a relative one names no checkout at all.
      record('as-file', { source: 'file:/src/as-file' }),
      record('relative', { source: './relative' }),
    ]
    expect(linkedApps(records).map((r) => r.appId)).toEqual(['linked', 'as-link'])
  })

  it('ignores the directories a save never means', () => {
    const ignore = ['node_modules', 'drizzle', 'lib', 'dist', '.git']
    expect(isIgnored('node_modules/zod/index.js', ignore)).toBe(true)
    expect(isIgnored(path.join('drizzle', '0001_x.sql'), ignore)).toBe(true)
    expect(isIgnored('.git/index', ignore)).toBe(true)
    expect(isIgnored('lib/index.js', ignore)).toBe(true)
    expect(isIgnored('', ignore)).toBe(true)
    expect(isIgnored(path.join('faces', 'notes-list.ts'), ignore)).toBe(false)
    expect(isIgnored('index.ts', ignore)).toBe(false)
  })
})

describe('the mmt-dev-watch row gate', () => {
  /** The row's state in the live loader tree, as the composition gate reads it. */
  function rowState(loaderCtx: TestHost['ctx'], id: string): string | undefined {
    for (const entry of loaderCtx.loader.entries()) {
      if (entry.options.id !== id) continue
      return entry.disabled === true ? 'disabled' : 'enabled'
    }
    return undefined
  }

  it('is off in a normal boot and on under MOUMANTAI_DEV=1 (what `moumantai dev` sets)', async () => {
    host = await bootTestHost()
    expect(rowState(host.ctx, 'mmt-dev-watch')).toBe('disabled')
    await host.dispose()

    host = await bootTestHost({ env: { MOUMANTAI_DEV: '1' } })
    expect(rowState(host.ctx, 'mmt-dev-watch')).toBe('enabled')
  }, 180_000)
})

describe('the dev loop on the composed profile', () => {
  it('rebuilds a linked app on a source edit and updates its loader row', async () => {
    const home = tempHome()
    const dshBin = writeFakeDsh(home)
    host = await bootTestHost({
      home,
      patch: [
        {
          id: 'mmt-installer',
          // A patch REPLACES a row's config, so the whole block is restated.
          config: {
            presetRoot: path.join(home, 'moumantai', 'presets'),
            includeRow: 'mmt-apps-include',
            profile: TEST_PROFILE,
            dshBin,
            installTimeoutMs: 120_000,
          },
        },
      ],
    })
    const ctx = host.ctx

    const source = checkout()
    const installed = await ctx.mmtInstaller.install(source, { approve: true })
    expect(installed.sourceKind).toBe('local')
    expect(fs.realpathSync(installed.packageDir)).toBe(fs.realpathSync(source))

    const updated: Array<{ appId: string; generation: number; previousGeneration: number }> = []
    let hashAtUpdate: string | undefined
    ctx.on('moumantai/app/updated', (payload) => {
      updated.push(payload)
      // The directory must already carry the new generation when the event fires.
      hashAtUpdate ??= ctx.mmtDirectory.require(APP_ID).artifactHash
    })

    // The row itself is disabled unless MOUMANTAI_DEV=1, so the test mounts
    // the same module directly — the plugin, not a copy of its logic.
    const watcher = await ctx.plugin(DevWatch, {
      debounceMs: 50,
      ignore: ['node_modules', 'drizzle', '.git'],
    })
    await watcher.await()

    editFixtureFace(installed.packageDir)

    // Wait on the directory record; `hashAtUpdate` below proves it was already
    // current when `moumantai/app/updated` fired (the installer writes it inside the update).
    await waitFor(
      () => ctx.mmtDirectory.require(APP_ID).artifactHash !== installed.artifactHash,
      60_000,
      50,
    )

    const after = ctx.mmtDirectory.require(APP_ID)
    expect(updated.length).toBeGreaterThan(0)
    expect(after.artifactHash).not.toBe(installed.artifactHash)
    expect(fs.existsSync(new URL(after.artifact))).toBe(true)
    // The build is a digest of the row config, so the event is asserted by
    // relation: the rebuild moved it, and it moved away from whatever the
    // pre-edit build was.
    expect(updated[0]?.appId).toBe(APP_ID)
    expect(updated[0]?.generation).not.toBe(updated[0]?.previousGeneration)

    // The loader row — the thing a restart reads — carries the new artifact.
    const appsFile = fs.readFileSync(ctx.mmtInstaller.appsFile(), 'utf8')
    expect(appsFile).toContain(after.artifactHash)
    expect(appsFile).not.toContain(installed.artifactHash)
    expect(ctx.mmtDirectory.row(APP_ID)?.artifactHash).toBe(after.artifactHash)
    expect(hashAtUpdate).toBe(after.artifactHash)

    // …and the next lease serves the edited code.
    const lease = await ctx.mmtActivator.lease(APP_ID, 'view')
    try {
      expect(lease.app.artifactHash).toBe(after.artifactHash)
    } finally {
      lease.release()
    }
  }, 180_000)

  it('stops watching when the row is disposed', async () => {
    const home = tempHome()
    const dshBin = writeFakeDsh(home)
    host = await bootTestHost({
      home,
      patch: [
        {
          id: 'mmt-installer',
          config: {
            presetRoot: path.join(home, 'moumantai', 'presets'),
            includeRow: 'mmt-apps-include',
            profile: TEST_PROFILE,
            dshBin,
            installTimeoutMs: 120_000,
          },
        },
      ],
    })
    const ctx = host.ctx
    const source = checkout()
    const installed = await ctx.mmtInstaller.install(source, { approve: true })

    const watcher = await ctx.plugin(DevWatch, {
      debounceMs: 20,
      ignore: ['node_modules', 'drizzle', '.git'],
    })
    await watcher.await()
    await watcher.dispose()

    const updated: unknown[] = []
    ctx.on('moumantai/app/updated', (payload) => void updated.push(payload))
    editFixtureFace(installed.packageDir)
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(updated).toEqual([])
    expect(ctx.mmtDirectory.require(APP_ID).artifactHash).toBe(installed.artifactHash)
  }, 180_000)
})

/**
 * Teardown quiescence.
 *
 * The composed tests above prove the whole chain end to end; this one is about
 * the single moment they cannot reach — unloading the row while a rebuild is
 * halfway through `mmtInstaller.update()`, which is itself draining leases,
 * disposing a generation and rewriting a loader row. So the row is mounted on a
 * bare context with stand-ins for the two services it injects, and `fs.watch`
 * is an emitter the test fires by hand: the change that starts the rebuild is a
 * function call, not a filesystem race.
 */
describe('dev-watch teardown', () => {
  /** Stand-in for the `FSWatcher` that `fs.watch` returns. */
  class FakeWatcher extends EventEmitter {
    closed = false
    close(): void {
      this.closed = true
    }
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('waits for an in-flight rebuild instead of unloading under it', async () => {
    const watcher = new FakeWatcher()
    vi.spyOn(fs, 'watch').mockImplementation(() => watcher as unknown as fs.FSWatcher)

    const installed = record(APP_ID, { packageDir: path.join(os.tmpdir(), 'mmt-never-read') })
    let releaseUpdate!: () => void
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve
    })
    let updates = 0

    const ctx = new Context()
    class StubDirectory extends Service {
      constructor(c: Context) {
        super(c, 'mmtDirectory')
      }
      list(): AppInstall[] {
        return [installed]
      }
    }
    class StubInstaller extends Service {
      constructor(c: Context) {
        super(c, 'mmtInstaller')
      }
      async update(): Promise<AppInstall> {
        updates += 1
        await updateGate
        return installed
      }
    }
    await ctx.plugin(StubDirectory)
    await ctx.plugin(StubInstaller)

    const row = await ctx.plugin(DevWatch, { debounceMs: 1, ignore: ['node_modules'] })
    await row.await()

    watcher.emit('change', 'change', 'index.ts')
    await waitFor(() => updates === 1)

    const order: string[] = []
    const teardown = row.dispose().then(() => order.push('disposed'))
    await new Promise((resolve) => setTimeout(resolve, 50))

    // The disposer used to close the watchers and return: the row was reported
    // gone while `mmtInstaller.update()` was still rewriting loader rows on its
    // behalf. The watchers ARE closed by now — stop taking work first, then
    // wait out the work already taken.
    expect(watcher.closed).toBe(true)
    expect(order).toEqual([])

    order.push('rebuilt')
    releaseUpdate()
    await teardown
    expect(order).toEqual(['rebuilt', 'disposed'])

    // A save that lands during teardown must not start a second rebuild for a
    // row that is going away.
    watcher.emit('change', 'change', 'index.ts')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(updates).toBe(1)

    await ctx.fiber.dispose()
  })
})
