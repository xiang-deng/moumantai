import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import * as AppRow from '../src/app/row.ts'
import { mountPlane, type TestPlane } from './support/plane.ts'
import { FACE_SOURCE, rowConfig, writeArtifact } from './support/artifact.ts'

let plane: TestPlane | undefined

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
})

/** A one-table Drizzle migrations folder, as `drizzle-kit generate` writes it. */
function writeMigrations(dir: string): string {
  fs.mkdirSync(path.join(dir, 'meta'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, '0000_init.sql'),
    'CREATE TABLE notes (id text PRIMARY KEY);',
    'utf8',
  )
  fs.writeFileSync(
    path.join(dir, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'sqlite',
      entries: [{ idx: 0, version: '6', when: 1777100000000, tag: '0000_init', breakpoints: true }],
    }),
    'utf8',
  )
  return dir
}

describe('app data plane', () => {
  it('emits activated with the db, domains and facades open', async () => {
    plane = await mountPlane()
    const migrations = writeMigrations(path.join(plane.home, 'drizzle'))
    plane.ctx.mmtDatabases.create('notes', migrations, { notes: {} })
    await plane.ctx.mmtDatabases.close('notes')

    const { url, hash } = writeArtifact(plane.buildsRoot, {
      tag: 'dp',
      body: FACE_SOURCE,
      spec: `{ schema: { notes: {} }, tools: [], faces: [face('main', 'Main', 0)] }`,
    })
    await plane.ctx.plugin(AppRow, rowConfig({ appId: 'notes', artifact: url, artifactHash: hash }))
    plane.reset()

    const lease = await plane.ctx.mmtActivator.lease('notes', 'view')

    expect(plane.of('moumantai/app/activated')).toEqual([
      { appId: 'notes', generation: plane.ctx.mmtActivator.generationOf('notes') },
    ])
    expect(lease.app.db).toBeDefined()
    expect(lease.app.faceRegistry.list().map((f) => f.id)).toEqual(['main'])
    expect(lease.app.capabilities.grants.size).toBe(0)
    expect(lease.app.artifactHash).toBe(hash)
    lease.release()
  })

  it('activate then dispose leaves no open sqlite handle', async () => {
    plane = await mountPlane()
    const migrations = writeMigrations(path.join(plane.home, 'drizzle'))
    plane.ctx.mmtDatabases.create('handles', migrations, { notes: {} })
    await plane.ctx.mmtDatabases.close('handles')

    const { url, hash } = writeArtifact(plane.buildsRoot, {
      tag: 'handles',
      spec: `{ schema: { notes: {} }, tools: [], faces: [] }`,
    })
    const fiber = await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'handles', artifact: url, artifactHash: hash }),
    )

    const lease = await plane.ctx.mmtActivator.lease('handles', 'view')
    expect(plane.ctx.mmtDatabases.isOpen('handles')).toBe(true)
    lease.release()
    plane.reset()

    await fiber.dispose()

    expect(plane.of('moumantai/app/disposing')).toEqual([
      { appId: 'handles', generation: plane.ctx.mmtActivator.generationOf('handles') },
    ])
    expect(plane.ctx.mmtDatabases.isOpen('handles')).toBe(false)
    // P10: a leaked handle gives EBUSY/EPERM on Windows, never a transient
    // failure — so a successful rename IS the no-leak assertion.
    const live = plane.ctx.mmtDatabases.dbPath('handles')
    const moved = `${live}.moved`
    fs.renameSync(live, moved)
    expect(fs.existsSync(moved)).toBe(true)
    fs.renameSync(moved, live)
  })

  it('an app with no schema activates with db undefined', async () => {
    plane = await mountPlane()
    const { url, hash } = writeArtifact(plane.buildsRoot, {
      tag: 'nodb',
      spec: `{ tools: [], faces: [] }`,
    })
    await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'nodb-app', artifact: url, artifactHash: hash }),
    )

    const lease = await plane.ctx.mmtActivator.lease('nodb-app', 'view')
    expect(lease.app.db).toBeUndefined()
    lease.release()
  })

  it('refuses an artifact whose sdk range excludes the installed SDK', async () => {
    plane = await mountPlane({ sdkVersion: '0.1.0' })
    const { url, hash } = writeArtifact(plane.buildsRoot, {
      tag: 'sdk',
      spec: `{ tools: [], faces: [] }`,
    })
    // The directory is the enforcing gate; it refuses the ROW, so the app is
    // never installed and the data plane is never reached.
    await expect(
      plane.ctx.plugin(
        AppRow,
        rowConfig({ appId: 'future-app', artifact: url, artifactHash: hash, sdk: '^2.0.0' }),
      ),
    ).rejects.toThrow(/SDK_RANGE/)
  })

  it('a throwing artifact fails the lease with a typed activation error', async () => {
    plane = await mountPlane()
    const { url, hash } = writeArtifact(plane.buildsRoot, {
      tag: 'broken',
      body: `throw new Error('artifact blew up')`,
    })
    await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'broken-app', artifact: url, artifactHash: hash }),
    )

    await expect(plane.ctx.mmtActivator.lease('broken-app', 'view')).rejects.toThrow(
      /APP_ACTIVATION_FAILED: broken-app/,
    )
    expect(plane.ctx.mmtActivator.peek('broken-app')).toBeUndefined()
  })
})
