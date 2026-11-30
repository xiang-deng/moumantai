/**
 * The mini-app plane against the REAL composed profile.
 *
 * Every other runtime test mounts the rows on a bare `Context`; this one boots
 * `moumantai-test` in-process — kernel rows, storage, credentials, timer, the
 * whole Moumantai bundle — and drives one app through its entire lifecycle:
 *
 *   register the row → lease → `activated` → face resolved and announced →
 *   `update()` with a new artifact → `updating` drained → old generation
 *   disposed → `updated` → the next lease serves the NEW code.
 *
 * The app is the fixture package built exactly as the installer builds it: an
 * esbuild bundle with bare imports, written under its content hash into the
 * profile's builds directory (P4, P11).
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/**
 * A copy of the fixture package with one resolver changed — a real source
 * edit, so the rebuilt artifact carries a different content hash and different
 * behaviour. Nothing else about the package moves.
 */
function editedFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-fixture-'))
  temps.push(dir)
  fs.cpSync(fixtureAppDir, dir, { recursive: true })
  const faceFile = path.join(dir, 'faces', 'notes-list.ts')
  const source = fs.readFileSync(faceFile, 'utf8')
  const edited = source.replace('total: agg?.total ?? 0', 'total: (agg?.total ?? 0) + 100')
  if (edited === source) throw new Error('fixture edit did not apply; the face changed shape')
  fs.writeFileSync(faceFile, edited, 'utf8')
  return dir
}

const APP_ID = 'test-app'

function rowConfig(artifact: { url: string; artifactHash: string }): AppRowConfig {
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
    grants: [],
    settingsVersion: 1,
    sdk: '^0.2.0',
  }
}

function events(host: TestHost): {
  log: Array<{ name: string; payload: Record<string, unknown> }>
  reset(): void
} {
  const log: Array<{ name: string; payload: Record<string, unknown> }> = []
  for (const name of [
    'moumantai/app/activated',
    'moumantai/app/disposing',
    'moumantai/app/updating',
    'moumantai/app/updated',
    'moumantai/face/updated',
  ] as const) {
    host.ctx.on(name, (payload: unknown) => {
      log.push({ name, payload: payload as Record<string, unknown> })
    })
  }
  return { log, reset: () => void (log.length = 0) }
}

describe('app lifecycle on the composed profile', () => {
  it('leases, resolves, announces, updates and serves the new generation', async () => {
    host = await bootTestHost()
    const recorded = events(host)

    const migrations = path.join(fixtureAppDir, 'drizzle')
    host.ctx.mmtDatabases.create(APP_ID, migrations)

    const first = await buildFixtureArtifact(host.home)
    const rowFiber = await host.ctx.plugin(AppRow, rowConfig(first))

    // The row is registration only: nothing has imported the artifact yet.
    expect(host.ctx.mmtActivator.isInstalled(APP_ID)).toBe(true)
    expect(host.ctx.mmtActivator.peek(APP_ID)).toBeUndefined()

    // --- lease → activated -------------------------------------------------
    const lease = await host.ctx.mmtActivator.lease(APP_ID, 'view')
    expect(lease.app.db).toBeDefined()
    expect(
      lease.app.faceRegistry
        .list()
        .map((f) => f.id)
        .sort(),
    ).toEqual(['notes-list', 'notes-summary'])
    expect(recorded.log.filter((e) => e.name === 'moumantai/app/activated')).toEqual([
      {
        name: 'moumantai/app/activated',
        payload: { appId: APP_ID, generation: host.ctx.mmtActivator.generationOf(APP_ID) },
      },
    ])

    // --- a device views it → the faces resolve and are announced -----------
    recorded.reset()
    host.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: `app:${APP_ID}` })
    const announcedIds = (): unknown[] =>
      recorded.log
        .filter((e) => e.name === 'moumantai/face/updated')
        .map((e) => e.payload['faceId'])
        .sort()
    await waitFor(() => announcedIds().length >= 2, 30_000)
    expect(announcedIds()).toEqual(['notes-list', 'notes-summary'])
    const resolved = host.ctx.mmtFaces.resolved(APP_ID, 'notes-list')
    expect(resolved?.data['total']).toBe(0)
    const firstBuild = BigInt(host.ctx.mmtActivator.generationOf(APP_ID))
    expect(resolved?.stamp.generation).toBe(firstBuild)
    lease.release()

    // --- update to a new artifact -----------------------------------------
    recorded.reset()
    const second = await buildFixtureArtifact(host.home, editedFixture())
    // A real source edit: a different content hash, under a different
    // filename, because a same-URL reload serves stale code (P11).
    expect(second.artifactHash).not.toBe(first.artifactHash)
    const nextConfig = rowConfig(second)
    await host.ctx.mmtActivator.update(APP_ID, nextConfig, async () => {
      await rowFiber.update(nextConfig)
    })

    const names = recorded.log.map((e) => e.name)
    // Presence first: `indexOf` is -1 for a missing event, and -1 < anything.
    expect(names).toEqual(
      expect.arrayContaining([
        'moumantai/app/updating',
        'moumantai/app/disposing',
        'moumantai/app/updated',
      ]),
    )
    expect(names.indexOf('moumantai/app/updating')).toBeLessThan(
      names.indexOf('moumantai/app/disposing'),
    )
    expect(names.indexOf('moumantai/app/disposing')).toBeLessThan(
      names.indexOf('moumantai/app/updated'),
    )
    const updates = recorded.log.filter((e) => e.name === 'moumantai/app/updated')
    expect(updates).toHaveLength(1)
    const payload = updates[0]!.payload as {
      appId: string
      generation: number
      previousGeneration: number
    }
    expect(payload.appId).toBe(APP_ID)
    expect(BigInt(payload.previousGeneration)).toBe(firstBuild)
    expect(payload.generation).not.toBe(payload.previousGeneration)

    // --- the next lease serves the new generation --------------------------
    recorded.reset()
    const after = await host.ctx.mmtActivator.lease(APP_ID, 'view')
    expect(BigInt(after.app.generation)).not.toBe(firstBuild)
    expect(after.app.artifactHash).toBe(second.artifactHash)
    // Re-resolved under the new generation AND announced — the store can be
    // ahead of the event that tells devices about it.
    const reresolved = await waitFor(() => {
      const face = host!.ctx.mmtFaces.resolved(APP_ID, 'notes-list')
      const announced = recorded.log.some((e) => e.name === 'moumantai/face/updated')
      return announced && face?.stamp.generation === BigInt(after.app.generation) ? face : undefined
    }, 30_000)
    // The NEW resolver ran: fresh code, not the ESM cache.
    expect(reresolved.data['total']).toBe(100)
    after.release()
  }, 180_000)
})
