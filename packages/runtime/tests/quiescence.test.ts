/**
 * Teardown ordering and the wire's JSON boundary — the two classes of defect
 * that no single-happy-path test reaches.
 *
 * Everything here is about a moment: a dispose that lands while work is in
 * flight, a listener that throws inside a batch, a write that was interrupted.
 * The plane is real (`mountPlane` boots the actual DSH storage stack), so the
 * sqlite handles, the domains and the timers are the ones production has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as AppRow from '../src/app/row.ts'
import { AppBuilds } from '../src/builds/index.ts'
import { sanitizeFaceData } from '../src/faces/json-data.ts'
import { mountPlane, settle, type TestPlane } from './support/plane.ts'
import { FACE_SOURCE, rowConfig, writeArtifact } from './support/artifact.ts'
import { makeProfile, FIXTURE_APP_DIR, type TestProfile } from './support/profile.ts'

let plane: TestPlane | undefined
let profile: TestProfile | undefined

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
  profile?.dispose()
  profile = undefined
})

/** A one-table Drizzle migrations folder, as `drizzle-kit generate` writes it. */
function writeMigrations(dir: string): string {
  fs.mkdirSync(path.join(dir, 'meta'), { recursive: true })
  fs.writeFileSync(path.join(dir, '0000_init.sql'), 'CREATE TABLE notes (id text PRIMARY KEY);')
  fs.writeFileSync(
    path.join(dir, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'sqlite',
      entries: [{ idx: 0, version: '6', when: 1777100000000, tag: '0000_init', breakpoints: true }],
    }),
  )
  return dir
}

/** Mount an app row whose data plane opens a real database. */
async function mountApp(current: TestPlane, appId: string, spec: string, body = FACE_SOURCE) {
  const migrations = writeMigrations(path.join(current.home, `drizzle-${appId}`))
  current.ctx.mmtDatabases.create(appId, migrations, { notes: {} })
  await current.ctx.mmtDatabases.close(appId)
  const { url, hash } = writeArtifact(current.buildsRoot, { tag: appId, body, spec })
  const fiber = await current.ctx.plugin(
    AppRow,
    rowConfig({ appId, artifact: url, artifactHash: hash }),
  )
  return fiber
}

describe('in-flight work outlives a dispose (ActiveApp.track)', () => {
  it('closes the database only after a tracked run settles', async () => {
    plane = await mountPlane()
    const fiber = await mountApp(
      plane,
      'tracked',
      `{ schema: { notes: {} }, tools: [], faces: [] }`,
    )
    const lease = await plane.ctx.mmtActivator.lease('tracked', 'view')
    const app = lease.app
    expect(plane.ctx.mmtDatabases.isOpen('tracked')).toBe(true)

    // A tool call, as the adapter runs it: the promise is tracked, so the
    // disposer must wait for it before closing the sqlite handle.
    let finish!: () => void
    const work = app.track(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    lease.release()

    const disposing = fiber.dispose()
    await settle()
    expect(plane.ctx.mmtDatabases.isOpen('tracked'), 'closed under an in-flight run').toBe(true)

    finish()
    await work
    await disposing
    expect(plane.ctx.mmtDatabases.isOpen('tracked')).toBe(false)
  })

  it('a rejected tracked run still lets the teardown finish', async () => {
    plane = await mountPlane()
    const fiber = await mountApp(
      plane,
      'rejects',
      `{ schema: { notes: {} }, tools: [], faces: [] }`,
    )
    const lease = await plane.ctx.mmtActivator.lease('rejects', 'view')
    const failing = lease.app.track(Promise.reject(new Error('tool blew up')))
    await expect(failing).rejects.toThrow('tool blew up')
    lease.release()
    await fiber.dispose()
    expect(plane.ctx.mmtDatabases.isOpen('rejects')).toBe(false)
  })

  it('a hold keeps the activator’s own dispose waiting, and releasing it lets it through', async () => {
    plane = await mountPlane()
    await mountApp(plane, 'held', `{ schema: { notes: {} }, tools: [], faces: [] }`)
    const lease = await plane.ctx.mmtActivator.lease('held', 'view')
    lease.release()
    // What the refresh scheduler takes around a run: not a lease, but a claim
    // that a write is in progress.
    const release = plane.ctx.mmtActivator.hold('held')

    // `disposeAll` is the shutdown path (and the same `disposeRow` an update
    // uses). A row fiber disposed from OUTSIDE — the loader removing an
    // uninstalled app — is Cordis's to unwind and cannot be gated here; that
    // case is covered by the data plane's own `track`/`settle`.
    const disposing = plane.ctx.mmtActivator.disposeAll()
    await settle()
    expect(plane.ctx.mmtDatabases.isOpen('held'), 'disposed while a hold was open').toBe(true)

    release()
    await disposing
    expect(plane.ctx.mmtDatabases.isOpen('held')).toBe(false)
  })
})

describe('face data is projected onto lossless JSON', () => {
  const project = (data: Record<string, unknown>) => sanitizeFaceData(data)

  it('returns the SAME reference when nothing has to change', () => {
    const data = { rows: [{ id: 'a', n: 1 }], total: 2, ok: true, none: null }
    const { data: out, report } = project(data)
    expect(out).toBe(data)
    expect(report.notes).toEqual([])
  })

  it('converts a Date to an ISO 8601 string and says so', () => {
    const { data, report } = project({ when: new Date('2026-09-07T01:02:03.000Z') })
    expect(data.when).toBe('2026-09-07T01:02:03.000Z')
    expect(report.notes).toEqual(['when: Date converted to an ISO 8601 string'])
  })

  it('converts a bigint to a decimal string — JSON.stringify would have thrown', () => {
    const { data, report } = project({ total: 9007199254740993n })
    expect(data.total).toBe('9007199254740993')
    expect(report.notes[0]).toContain('bigint')
  })

  it('drops a Map rather than shipping the {} JSON makes of it', () => {
    const { data, report } = project({ index: new Map([['a', 1]]), keep: 'yes' })
    expect(data).toEqual({ keep: 'yes' })
    expect(report.notes[0]).toContain('index: dropped Map')
  })

  it('drops NaN, Infinity, functions and undefined, naming each', () => {
    const { data, report } = project({
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      fn: () => 1,
      gone: undefined,
      keep: 1,
    })
    expect(data).toEqual({ keep: 1 })
    expect(report.notes).toHaveLength(4)
  })

  it('projects nested paths and reports them by path', () => {
    const { data, report } = project({ row: { at: new Date(0), label: 'x', bad: new Set() } })
    expect(data.row).toEqual({ at: '1970-01-01T00:00:00.000Z', label: 'x' })
    expect(report.notes).toEqual([
      'row.at: Date converted to an ISO 8601 string',
      'row.bad: dropped Set (JSON projects it to {})',
    ])
  })

  it('nulls a dropped array element rather than shifting every index after it', () => {
    const { data } = project({ list: [1, Number.NaN, 3] })
    expect(data.list).toEqual([1, null, 3])
  })

  it('normalises -0, which JSON serialises as 0 anyway', () => {
    const { data } = project({ z: -0, bad: new Map() })
    expect(Object.is(data.z, 0)).toBe(true)
  })

  it('warns and ships the ISO string through a real face resolve', async () => {
    plane = await mountPlane()
    const warnings: string[] = []
    plane.ctx.logger.warn = ((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }) as typeof plane.ctx.logger.warn

    const body = `
import { defineFace } from '@moumantai/app'
import { column, text, pathRef } from '@moumantai/app/ui'
const dated = defineFace({
  id: 'dated',
  label: 'Dated',
  position: 0,
  viewToolDescription: 'Show it',
  components: [column('root', ['line']), text('line', pathRef('/when'))],
  resolve: () => ({ when: new Date('2026-01-02T03:04:05.000Z'), index: new Map() }),
})
`
    const fiber = await mountApp(
      plane,
      'dated',
      `{ schema: { notes: {} }, tools: [], faces: [dated] }`,
      body,
    )
    const lease = await plane.ctx.mmtActivator.lease('dated', 'view')
    const resolved = plane.ctx.mmtFaces.resolved('dated', 'dated')
    expect(resolved?.data.when).toBe('2026-01-02T03:04:05.000Z')
    expect(resolved?.data).not.toHaveProperty('index')
    expect(warnings.some((w) => w.includes('dated/dated data when: Date'))).toBe(true)
    expect(warnings.some((w) => w.includes('index: dropped Map'))).toBe(true)
    lease.release()
    await fiber.dispose()
  })
})

describe('the face flush batch survives a bad listener', () => {
  it('a throwing face/updated listener does not stop later batches', async () => {
    plane = await mountPlane()
    const errors: string[] = []
    plane.ctx.logger.error = ((...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }) as typeof plane.ctx.logger.error

    const fiber = await mountApp(
      plane,
      'flushy',
      `{ schema: { notes: {} }, tools: [], faces: [face('main', 'Main', 0)] }`,
    )
    const lease = await plane.ctx.mmtActivator.lease('flushy', 'view')
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'flushy' })
    await settle()

    let seen = 0
    plane.ctx.on('moumantai/face/updated', () => {
      seen += 1
      throw new Error('listener blew up')
    })

    plane.ctx.mmtFaces.invalidate('flushy')
    await settle()
    expect(seen, 'first batch never reached the listener').toBeGreaterThan(0)
    expect(errors.some((e) => e.includes('face flush for flushy failed'))).toBe(true)

    // The loop is still alive: a second invalidation still flushes.
    const before = seen
    plane.ctx.mmtFaces.invalidate('flushy')
    await settle()
    expect(seen).toBeGreaterThan(before)

    lease.release()
    await fiber.dispose()
  })

  it('a dispose cancels a scheduled flush instead of running it half-unloaded', async () => {
    plane = await mountPlane()
    const fiber = await mountApp(
      plane,
      'cancelled',
      `{ schema: { notes: {} }, tools: [], faces: [face('main', 'Main', 0)] }`,
    )
    const lease = await plane.ctx.mmtActivator.lease('cancelled', 'view')
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'cancelled' })
    await settle()

    let after = 0
    plane.ctx.on('moumantai/face/updated', () => {
      after += 1
    })
    // Schedule a batch, then tear the app down before the timer fires.
    plane.ctx.mmtFaces.invalidate('cancelled')
    lease.release()
    await fiber.dispose()
    await settle()
    // `app/disposing` dropped the app, so the batch has nothing to resolve.
    expect(after).toBe(0)
  })
})

describe('artifact writes are atomic', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('replaces a truncated artifact already sitting at the hash path', async () => {
    profile = makeProfile()
    const ctx = new Context()
    ctx.baseUrl = profile.baseUrl
    const builds = new AppBuilds(ctx, { buildsRoot: './.moumantai/builds' })

    // Learn the hash, then plant a truncated file at exactly that path — what a
    // killed install leaves behind. The old `if (!existsSync)` guard treated it
    // as a finished write and skipped it forever, since the hash still matched.
    const first = await builds.build(FIXTURE_APP_DIR)
    const complete = fs.readFileSync(first.artifactPath)
    fs.writeFileSync(first.artifactPath, complete.subarray(0, 40))
    expect(fs.statSync(first.artifactPath).size).toBe(40)

    const again = await builds.build(FIXTURE_APP_DIR)
    expect(again.artifactHash).toBe(first.artifactHash)
    expect(fs.readFileSync(again.artifactPath).equals(complete)).toBe(true)
  }, 60_000)

  it('leaves no temp sibling behind', async () => {
    profile = makeProfile()
    const ctx = new Context()
    ctx.baseUrl = profile.baseUrl
    const builds = new AppBuilds(ctx, { buildsRoot: './.moumantai/builds' })
    const built = await builds.build(FIXTURE_APP_DIR)
    const siblings = fs.readdirSync(path.dirname(built.artifactPath))
    expect(siblings).toEqual([path.basename(built.artifactPath)])
    expect(pathToFileURL(built.artifactPath).href).toBe(built.artifact)
  }, 60_000)
})
