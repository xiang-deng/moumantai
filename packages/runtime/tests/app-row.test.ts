import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Fiber } from '@deepseek-ai/cordis'
import { assertPluginShape, configSchemaOf, isStandardSchema } from '@moumantai/test-support'
import * as AppRow from '../src/app/row.ts'
import { mountPlane, type TestPlane } from './support/plane.ts'
import { artifactLoads, rowConfig, type ArtifactLoads } from './support/artifact.ts'

let plane: TestPlane | undefined
/** Fresh per test, so a load count can never carry over from an earlier one. */
let loads: ArtifactLoads

beforeEach(() => {
  loads = artifactLoads()
})

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
})

describe('app row plugin', () => {
  it('is a mountable Cordis module with a Standard Schema config', async () => {
    // Every app row the installer writes names `@moumantai/runtime/app`, but
    // the row lives in `apps.cordis.yml` rather than the bundle patch, so the
    // patch-driven module-shape guard never sees it. This is that guard.
    const module = (await import('@moumantai/runtime/app')) as Record<string, unknown>
    assertPluginShape(
      { id: 'mmt-app-<id>', name: '@moumantai/runtime/app', hasConfig: true },
      module,
    )
    expect(isStandardSchema(configSchemaOf(module))).toBe(true)
  })

  it('registers 100 rows without importing a single artifact', async () => {
    plane = await mountPlane()
    const { url, hash } = loads.write(plane.buildsRoot, { tag: 'scale' })

    const rows: Fiber[] = []
    for (let i = 0; i < 100; i += 1) {
      rows.push(
        await plane.ctx.plugin(
          AppRow,
          rowConfig({ appId: `scale-app-${i}`, artifact: url, artifactHash: hash }),
        ),
      )
    }

    expect(rows).toHaveLength(100)
    expect(plane.ctx.mmtDirectory.listRows()).toHaveLength(100)
    expect(plane.ctx.mmtActivator.isInstalled('scale-app-42')).toBe(true)
    // The whole point of the row/data-plane split.
    expect(loads.count('scale')).toBe(0)
    expect(plane.ctx.mmtActivator.listWarm()).toEqual([])
  })

  it('imports the artifact on the first lease, and only once', async () => {
    plane = await mountPlane()
    const { url, hash } = loads.write(plane.buildsRoot, { tag: 'lazy' })
    await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'lazy-app', artifact: url, artifactHash: hash }),
    )

    expect(loads.count('lazy')).toBe(0)
    const first = await plane.ctx.mmtActivator.lease('lazy-app', 'view')
    expect(loads.count('lazy')).toBe(1)
    const second = await plane.ctx.mmtActivator.lease('lazy-app', 'chat')
    expect(loads.count('lazy')).toBe(1)
    expect(second.app).toBe(first.app)
    first.release()
    second.release()
  })

  it('a config change disposes the child BEFORE apply re-runs (P11 order)', async () => {
    plane = await mountPlane()
    const v1 = loads.write(plane.buildsRoot, { tag: 'v1' })
    const v2 = loads.write(plane.buildsRoot, { tag: 'v2' })

    const fiber = await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'swap-app', artifact: v1.url, artifactHash: v1.hash }),
    )
    const lease = await plane.ctx.mmtActivator.lease('swap-app', 'view')
    expect(loads.count('v1')).toBe(1)
    const v1Build = lease.app.generation
    lease.release()
    plane.reset()

    await fiber.update(rowConfig({ appId: 'swap-app', artifact: v2.url, artifactHash: v2.hash }))
    // The row is registration only — the new generation is lazy again.
    expect(loads.count('v2')).toBe(0)
    expect(plane.of('moumantai/app/disposing')).toEqual([
      { appId: 'swap-app', generation: v1Build },
    ])

    const next = await plane.ctx.mmtActivator.lease('swap-app', 'view')
    expect(loads.count('v2')).toBe(1)
    // The build is a hash of the row config, and the config carries the
    // artifact's own content hash — so swapping the code moves it. Asserted as
    // "different", never as a literal: the value is a digest, not a counter.
    expect(next.app.generation).not.toBe(v1Build)
    expect(next.app.artifactHash).toBe(v2.hash)
    next.release()
  })

  it('an evict-and-remount keeps the same build', async () => {
    plane = await mountPlane({ activator: { maxWarmApps: 1 } })
    const a = loads.write(plane.buildsRoot, { tag: 'evict-a' })
    const b = loads.write(plane.buildsRoot, { tag: 'evict-b' })
    await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'app-a', artifact: a.url, artifactHash: a.hash }),
    )
    await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'app-b', artifact: b.url, artifactHash: b.hash }),
    )

    const first = await plane.ctx.mmtActivator.lease('app-a', 'view')
    const build = first.app.generation
    expect(build).toBeGreaterThan(0)
    first.release()

    // Mounting b evicts a (maxWarmApps = 1, nothing leased).
    const second = await plane.ctx.mmtActivator.lease('app-b', 'view')
    second.release()
    expect(plane.ctx.mmtActivator.peek('app-a')).toBeUndefined()

    const again = await plane.ctx.mmtActivator.lease('app-a', 'view')
    // Residency is not code. Remounting hashes the same row config, so the
    // build is unchanged and no screen is invalidated for nothing.
    expect(again.app.generation).toBe(build)
    again.release()
  })

  it('removing the row deregisters it from the directory and the activator', async () => {
    plane = await mountPlane()
    const { url, hash } = loads.write(plane.buildsRoot, { tag: 'gone' })
    const fiber = await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'gone-app', artifact: url, artifactHash: hash }),
    )
    expect(plane.ctx.mmtActivator.isInstalled('gone-app')).toBe(true)

    await fiber.dispose()

    expect(plane.ctx.mmtActivator.isInstalled('gone-app')).toBe(false)
    expect(plane.ctx.mmtDirectory.listRows()).toEqual([])
    await expect(plane.ctx.mmtActivator.lease('gone-app', 'view')).rejects.toThrow(
      /APP_NOT_INSTALLED/,
    )
  })
})
