/**
 * What a refresh task can actually reach, on the REAL composed profile.
 *
 * v1's background workers fetched upstream, cached the images they found,
 * wrote rows and recorded what they learned for the model to read. The v2 port
 * kept the first two and lost the last two: `RefreshContext` typed `db`/`kv`/
 * `http` as `unknown` and declared neither `cacheAsset` nor `context`/
 * `setContext`, so `apps/scoreboard` had to carry a private re-declaration
 * (`lib/refresh-ctx.ts`) to cache a team logo at all.
 *
 * This suite is the proof the whole `AppIo` bundle arrives: the fixture app's
 * `cache-cover` task caches an asset, writes a row through a typed Drizzle
 * handle, and writes an app-context field — and every one of those is read back
 * out of the real store afterwards.
 *
 * Nothing here touches the network. `cacheAsset` returns the local path without
 * fetching when the file already exists, so the test pre-writes it; that is the
 * same short-circuit a second call for an already-cached URL takes.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import {
  bootTestHost,
  buildFixtureArtifact,
  fixtureAppDir,
  waitFor,
  type TestHost,
} from '@moumantai/test-support'
import * as AppRow from '@moumantai/runtime/app'
import type { AppRowConfig } from '@moumantai/runtime'
import type {} from '@moumantai/runtime'
import { assetLocation } from '../../src/capabilities/asset-cache.ts'

const APP_ID = 'test-app'
const COVER_URL = 'https://example.invalid/cover.png'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

function rowConfig(
  artifact: { url: string; artifactHash: string },
  grants: string[],
): AppRowConfig {
  return {
    appId: APP_ID,
    package: '@moumantai-apps/test-app',
    packageDir: fixtureAppDir,
    artifact: artifact.url,
    artifactHash: artifact.artifactHash,
    dbSchemaHash: '',
    displayName: 'Test App',
    description: 'Synthetic app for framework tests.',
    icon: 'science',
    color: '#607D8B',
    grants,
    settingsVersion: 1,
    sdk: '^0.2.0',
  }
}

/**
 * Boot the profile, create the app's database, and mount its row.
 * @param grants - the capabilities this generation was granted.
 */
async function mountFixture(grants: string[]): Promise<TestHost> {
  const current = await bootTestHost()
  host = current
  current.ctx.mmtDatabases.create(APP_ID, path.join(fixtureAppDir, 'drizzle'))
  const artifact = await buildFixtureArtifact(current.home)
  await current.ctx.plugin(AppRow, rowConfig(artifact, grants))
  return current
}

describe('refresh tasks on the composed profile', () => {
  it('reaches db, settings, cacheAsset and setContext, and re-resolves the faces', async () => {
    const current = await mountFixture(['http', 'assets'])
    const { ctx } = current

    const lease = await ctx.mmtActivator.lease(APP_ID, 'view')
    try {
      // Pre-cache the asset so the run needs no network. `assetLocation` is the
      // same URL→path function the cache itself uses.
      const assetsRoot = path.join(ctx.mmtDatabases.appDir(APP_ID), 'assets')
      const location = assetLocation(assetsRoot, APP_ID, COVER_URL)
      fs.mkdirSync(assetsRoot, { recursive: true })
      fs.writeFileSync(location.diskPath, 'PNG', 'utf8')

      // A device is looking at the app, so there is a mounted face for the
      // context write to invalidate.
      ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: `app:${APP_ID}` })
      // Settled before listening, so a late first render cannot pass for (d).
      await waitFor(() => ctx.mmtFaces.resolved(APP_ID, 'notes-list'), 30_000)
      const faceUpdates: string[] = []
      ctx.on('moumantai/face/updated', ({ faceId }) => void faceUpdates.push(faceId))

      const scheduler = ctx.mmtRefresh.scheduler(APP_ID)
      expect(scheduler?.ids()).toContain('cache-cover')
      await scheduler!.invoke('cache-cover')

      // (a) `cacheAsset` was present and returned the served path.
      expect(ctx.mmtActivator.peek(APP_ID)?.context['cover']).toBe(location.webPath)
      expect(location.webPath).toBe(`/assets/${APP_ID}/${location.hash}.png`)

      // (b) `db` was the real typed Drizzle handle: the row is in the file.
      const rows = lease.app.db!.all<{ content: string; category: string }>(
        sql`select content, category from notes where category = 'cover'`,
      )
      expect(rows.map((r) => r.content)).toEqual([location.webPath])

      // (c) `setContext` reached the storage domain, not just the live object.
      const stored = ctx.mmtActivator.contextDomain.table('records').get(APP_ID)
      expect((stored?.data as Record<string, unknown>)['cover']).toBe(location.webPath)

      // (d) writing context invalidates the app's faces, so the next render
      //     sees it — that is the whole point of a task recording what it learned.
      await waitFor(() => faceUpdates.length > 0, 30_000)

      // (e) the task's adaptive cadence survived the round trip.
      expect(scheduler!.getStaleness('cache-cover')?.isFailing).toBe(false)
      expect(scheduler!.getStaleness('cache-cover')?.fetchedAt).toBeGreaterThan(0)
    } finally {
      lease.release()
    }
  }, 180_000)

  it('omits cacheAsset when the grant is absent, and the task still runs', async () => {
    const current = await mountFixture([])
    const { ctx } = current

    const lease = await ctx.mmtActivator.lease(APP_ID, 'view')
    try {
      await ctx.mmtRefresh.scheduler(APP_ID)!.invoke('cache-cover')

      // The optional facades are OPTIONAL: absent rather than present-and-
      // refusing, so `if (ctx.cacheAsset)` is the author's real guard.
      expect(ctx.mmtActivator.peek(APP_ID)?.context['cover']).toBeNull()
      const rows = lease.app.db!.all<{ content: string }>(
        sql`select content from notes where category = 'cover'`,
      )
      expect(rows.map((r) => r.content)).toEqual(['no assets grant'])
      expect(ctx.mmtRefresh.scheduler(APP_ID)!.getStaleness('cache-cover')?.lastError).toBeNull()
    } finally {
      lease.release()
    }
  }, 180_000)
})
