/**
 * The drafts lifecycle on the composed profile, `MOUMANTAI_DEV=1`.
 *
 * Every test installs a COPY of the fixture app from a temp checkout (so the
 * dev watcher, which the same switch turns on, never touches repo fixtures)
 * and drives `ctx.mmtDrafts` — the real row, built from `lib/` — end to end:
 * the preview is an activator row keyed `draft.<id>` with its own database,
 * reloads swap it through `mmtActivator.update`, and discard leaves nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fixtureAppDir, tempHome, type TestHost } from '@moumantai/test-support'
import { DraftKind, DraftStatus } from '@moumantai/protocol/generated/moumantai/v1'
import { instanceKey } from '../src/index.ts'
import {
  ADD_BUTTON,
  APP_ID,
  SCOPE,
  boot,
  checkout as checkoutInto,
  editFace,
  recordEvents,
  seedLive,
  total,
} from './support.ts'

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const checkout = (): string => checkoutInto(temps)

describe('drafts lifecycle', () => {
  it('mounts mmt-drafts ACTIVE under MOUMANTAI_DEV=1, and an edit preview runs on its shadow', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    const row = [...ctx.loader.entries()].find((entry) => entry.options.id === 'mmt-drafts')
    expect(row?.disabled).not.toBe(true)
    expect(row?.fiber?.state).toBe(2)

    await ctx.mmtInstaller.install(checkout(), { approve: true })
    await seedLive(ctx)
    const events = recordEvents(ctx)

    const draft = await ctx.mmtDrafts.create(SCOPE)
    const key = instanceKey(draft.draftId)
    expect(draft).toMatchObject({ kind: 'edit', appId: APP_ID })
    expect(events.map((e) => e.status)).toEqual([DraftStatus.CREATED])
    expect(ctx.mmtDrafts.summary(draft.draftId)).toMatchObject({
      draftId: draft.draftId,
      appId: APP_ID,
      kind: DraftKind.EDIT,
      previewable: true,
    })
    expect(ctx.mmtDrafts.previewInstance(APP_ID, new Set([draft.draftId]))).toBe(key)
    expect(ctx.mmtDrafts.previewInstance(APP_ID, new Set())).toBeUndefined()

    // A separate file, seeded from live.
    expect(ctx.mmtDatabases.dbPath(key)).not.toBe(ctx.mmtDatabases.dbPath(APP_ID))
    expect(fs.existsSync(ctx.mmtDatabases.dbPath(key))).toBe(true)
    expect(await total(ctx, key)).toBe(1)

    const tap = {
      deviceId: 'dev-1',
      appId: APP_ID,
      faceId: 'notes-list',
      actionId: ADD_BUTTON,
      clientCommandId: 'c1',
    }
    await expect(
      ctx.mmtDrafts.tap(key, { ...tap, inputs: { content: 'from a tap' } }),
    ).resolves.toEqual({ status: 'ok', clientCommandId: 'c1' })
    expect(await total(ctx, key)).toBe(2)
    expect(await total(ctx, APP_ID)).toBe(1)
    // The same id delivered again is answered, not run again.
    await expect(
      ctx.mmtDrafts.tap(key, { ...tap, inputs: { content: 'from a tap' } }),
    ).resolves.toEqual({ status: 'ok', clientCommandId: 'c1' })
    expect(await total(ctx, key)).toBe(2)

    await expect(
      ctx.mmtDrafts.tap(key, { ...tap, clientCommandId: 'c2', inputs: {} }),
    ).resolves.toMatchObject({
      status: 'missing_inputs',
      fields: ['content'],
    })
  }, 180_000)

  it('reload swaps in the edited source; a broken build keeps the previous preview', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const key = instanceKey(draft.draftId)
    const dir = ctx.mmtDrafts.dir(draft.draftId)
    const events = recordEvents(ctx)
    expect(await total(ctx, key)).toBe(0)

    editFace(dir)
    await expect(ctx.mmtDrafts.reload(draft.draftId)).resolves.toEqual({ ok: true })
    expect(await total(ctx, key)).toBe(42)
    expect(await total(ctx, APP_ID)).toBe(0)
    const build = ctx.mmtActivator.generationOf(key)

    fs.writeFileSync(path.join(dir, 'faces', 'notes-summary.ts'), 'export default {', 'utf8')
    const failed = await ctx.mmtDrafts.reload(draft.draftId)
    expect(failed.ok).toBe(false)
    expect(ctx.mmtDrafts.previewable(draft.draftId)).toBe(true)
    expect(ctx.mmtActivator.generationOf(key)).toBe(build)
    expect(await total(ctx, key)).toBe(42)
    expect(events.map((e) => e.status)).toEqual([DraftStatus.UPDATED, DraftStatus.FAILED])
    expect(events[1]?.error).toBeTruthy()
  }, 180_000)

  it('keeps only the artifact the preview mounts, and discard removes it — never the live app’s', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })
    const live = ctx.mmtDirectory.require(APP_ID).artifactHash
    const artifacts = (): string[] =>
      fs
        .readdirSync(ctx.mmtBuilds.root)
        .filter((name) => name.endsWith('.js'))
        .map((name) => name.slice(0, -'.js'.length))
        .sort()
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const dir = ctx.mmtDrafts.dir(draft.draftId)
    const face = path.join(dir, 'faces', 'notes-list.ts')
    const preview = (): string | undefined =>
      ctx.mmtDrafts.get(draft.draftId)?.preview?.artifactHash

    editFace(dir)
    await expect(ctx.mmtDrafts.reload(draft.draftId)).resolves.toEqual({ ok: true })
    const first = preview()
    fs.writeFileSync(face, fs.readFileSync(face, 'utf8').replace('+ 42', '+ 43'), 'utf8')
    await ctx.mmtDrafts.validate(draft.draftId)
    fs.writeFileSync(face, fs.readFileSync(face, 'utf8').replace('+ 43', '+ 44'), 'utf8')
    await expect(ctx.mmtDrafts.reload(draft.draftId)).resolves.toEqual({ ok: true })
    const second = preview()
    expect(second).toBeDefined()
    expect(new Set([live, first, second]).size).toBe(3)
    // Create, two reloads and a validate each wrote a build: of those, only the
    // preview's is left, beside the live app's own.
    expect(artifacts()).toEqual([live, second].sort())
    expect(await total(ctx, instanceKey(draft.draftId))).toBe(44)

    await expect(ctx.mmtDrafts.discard(draft.draftId)).resolves.toEqual({ ok: true })
    expect(artifacts()).toEqual([live])
    expect(await total(ctx, APP_ID)).toBe(0)
  }, 180_000)

  it('a reload whose migration fails drops the preview entirely', async () => {
    // A build failure keeps the old preview; one that fails past the build —
    // here the shadow migration, inside the activator's update — must not
    // leave a registered instance whose data plane never came back.
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const key = instanceKey(draft.draftId)
    const drizzle = path.join(ctx.mmtDrafts.dir(draft.draftId), 'drizzle')
    const journalFile = path.join(drizzle, 'meta', '_journal.json')
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8')) as {
      entries: Array<Record<string, unknown>>
    }
    journal.entries.push({
      idx: journal.entries.length,
      version: '6',
      when: Date.now(),
      tag: '0009_broken',
      breakpoints: true,
    })
    fs.writeFileSync(journalFile, JSON.stringify(journal), 'utf8')
    fs.writeFileSync(path.join(drizzle, '0009_broken.sql'), 'CREATE TABLE broken (', 'utf8')

    const failed = await ctx.mmtDrafts.reload(draft.draftId)
    expect(failed.ok).toBe(false)
    expect(ctx.mmtDrafts.previewable(draft.draftId)).toBe(false)
    expect(ctx.mmtDrafts.get(draft.draftId)?.preview).toBeUndefined()
    expect(ctx.mmtActivator.isInstalled(key)).toBe(false)
    expect(ctx.mmtDatabases.isOpen(key)).toBe(false)
  }, 180_000)

  it('writes the row only once the first build is up', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })
    // What a host that died mid-create would have stored: the boot scan
    // removes a directory with no row, so there must be no row yet.
    const table = ctx.mmtControlStore.domain.table('drafts')
    const builds = ctx.mmtBuilds
    const build = builds.build.bind(builds)
    let rowsWhileBuilding: number | undefined
    builds.build = (async (dir: string) => {
      rowsWhileBuilding ??= [...table.entries()].length
      return await build(dir)
    }) as typeof builds.build
    const draft = await ctx.mmtDrafts.create(SCOPE)
    builds.build = build
    expect(rowsWhileBuilding).toBe(0)
    expect(ctx.mmtDrafts.get(draft.draftId)?.preview).toBeDefined()
  }, 180_000)

  it('retires an edit draft whose app is uninstalled', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const events = recordEvents(ctx)
    await ctx.mmtInstaller.uninstall(APP_ID)
    await vi.waitFor(() => expect(ctx.mmtDrafts.get(draft.draftId)).toBeUndefined())
    expect(events.map((e) => e.status)).toEqual([DraftStatus.DISCARDED])
    expect(fs.existsSync(ctx.mmtDrafts.dir(draft.draftId))).toBe(false)
    expect(ctx.mmtActivator.isInstalled(instanceKey(draft.draftId))).toBe(false)
  }, 180_000)

  it('a conversation the agent plane starts over starts the message count over', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    await ctx.mmtDrafts.noteMessage(draft.draftId)
    await ctx.mmtDrafts.noteMessage(draft.draftId)
    expect(ctx.mmtDrafts.get(draft.draftId)?.messageCount).toBe(2)
    const events = recordEvents(ctx)

    // What `mmtAppAgents` calls when it replaces a session it could not resume
    // in the draft's directory.
    await ctx.mmtAgentBinding.editRestarted(draft.draftId)
    expect(ctx.mmtDrafts.get(draft.draftId)?.messageCount).toBe(0)
    expect(events.map((e) => [e.status, e.draft.messageCount])).toEqual([[DraftStatus.UPDATED, 0]])
  }, 180_000)

  it('keeps one draft per scope, and refuses an app it cannot edit', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })

    const [first, second] = await Promise.all([
      ctx.mmtDrafts.create(SCOPE),
      ctx.mmtDrafts.create(SCOPE),
    ])
    expect(second.draftId).toBe(first.draftId)
    expect((await ctx.mmtDrafts.create(SCOPE)).draftId).toBe(first.draftId)
    expect(ctx.mmtDrafts.forScope(SCOPE)?.draftId).toBe(first.draftId)
    expect(ctx.mmtDrafts.list()).toHaveLength(1)

    await expect(ctx.mmtDrafts.create('app:not-installed')).rejects.toThrow(/local checkout/)
    expect(ctx.mmtDrafts.list()).toHaveLength(1)
    expect(fs.readdirSync(ctx.mmtDrafts.dirRoot)).toEqual([first.draftId])
  }, 180_000)

  it('discard removes the directory (not what its link points at), the shadow data and the row', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    const source = checkout()
    await ctx.mmtInstaller.install(source, { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const key = instanceKey(draft.draftId)
    const dir = ctx.mmtDrafts.dir(draft.draftId)
    expect(fs.lstatSync(path.join(dir, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(fs.existsSync(path.join(dir, 'node_modules', 'marker', 'package.json'))).toBe(true)
    // What the preview stored under its instance key, beside the live app's own.
    const kv = ctx.mmtActivator.kvDomain.table('records')
    const context = ctx.mmtActivator.contextDomain.table('records')
    await kv.put(`${key}:cursor`, { data: 1 })
    await kv.put(`${APP_ID}:cursor`, { data: 2 })
    await context.put(key, { data: { focus: 'draft' } })
    const events = recordEvents(ctx)

    await expect(ctx.mmtDrafts.discard(draft.draftId)).resolves.toEqual({ ok: true })

    expect(kv.get(`${key}:cursor`)).toBeUndefined()
    expect(context.get(key)).toBeUndefined()
    expect(kv.get(`${APP_ID}:cursor`)).toEqual({ data: 2 })
    expect(fs.existsSync(dir)).toBe(false)
    expect(fs.existsSync(path.join(source, 'node_modules', 'marker', 'package.json'))).toBe(true)
    expect(fs.existsSync(ctx.mmtDatabases.appDir(key))).toBe(false)
    expect(ctx.mmtDrafts.get(draft.draftId)).toBeUndefined()
    expect(ctx.mmtActivator.isInstalled(key)).toBe(false)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      status: DraftStatus.DISCARDED,
      draft: { draftId: draft.draftId, previewable: false },
    })
    // The live app is untouched.
    expect(await total(ctx, APP_ID)).toBe(0)
  }, 180_000)

  it('a discard whose files will not go still retires the draft; the next boot removes them', async () => {
    const home = tempHome()
    host = await boot(home, true)
    await host.ctx.mmtInstaller.install(checkout(), { approve: true })
    const draft = await host.ctx.mmtDrafts.create(SCOPE)
    const dir = host.ctx.mmtDrafts.dir(draft.draftId)
    const root = host.ctx.mmtDrafts.dirRoot
    const events = recordEvents(host.ctx)
    const rmSync = fs.rmSync
    const busy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (path.resolve(String(target)).startsWith(root)) {
        throw Object.assign(new Error('EBUSY: resource busy or locked (simulated)'), {
          code: 'EBUSY',
        })
      }
      rmSync(target, options)
    })
    try {
      await expect(host.ctx.mmtDrafts.discard(draft.draftId)).resolves.toEqual({ ok: true })
    } finally {
      busy.mockRestore()
    }
    expect(host.ctx.mmtDrafts.get(draft.draftId)).toBeUndefined()
    expect(events.map((e) => e.status)).toEqual([DraftStatus.DISCARDED])
    expect(fs.existsSync(dir)).toBe(true)

    // A directory with no row is garbage, and the boot scan collects it.
    await host.dispose()
    host = await boot(home)
    expect(fs.existsSync(dir)).toBe(false)
  }, 180_000)

  it('a draft whose preview cannot come back is cleared at boot, and the others still mount', async () => {
    const home = tempHome()
    host = await boot(home, true)
    let ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })
    const good = await ctx.mmtDrafts.create(SCOPE)
    const bad = await ctx.mmtDrafts.create('home')
    const dir = ctx.mmtDrafts.dir(bad.draftId)
    fs.cpSync(fixtureAppDir, dir, { recursive: true })
    const manifest = path.join(dir, 'package.json')
    fs.writeFileSync(
      manifest,
      fs.readFileSync(manifest, 'utf8').replace('"id": "test-app"', '"id": "fresh-app"'),
      'utf8',
    )
    await expect(ctx.mmtDrafts.reload(bad.draftId)).resolves.toEqual({ ok: true })
    // A stored preview the row cannot mount: a preview config names its instance.
    const table = ctx.mmtControlStore.domain.table('drafts')
    const row = table.get(bad.draftId)!
    const { instance: _dropped, ...broken } = row.preview!
    await table.put(bad.draftId, { ...row, preview: broken })
    await host.dispose()

    host = await boot(home)
    ctx = host.ctx
    expect(ctx.mmtDrafts.previewable(good.draftId)).toBe(true)
    expect(await total(ctx, instanceKey(good.draftId))).toBe(0)
    expect(ctx.mmtDrafts.get(bad.draftId)).toMatchObject({ appId: 'fresh-app' })
    expect(ctx.mmtDrafts.get(bad.draftId)?.preview).toBeUndefined()
    expect(ctx.mmtDrafts.previewable(bad.draftId)).toBe(false)
  }, 240_000)

  it('a restart re-registers the preview without a rebuild and clears orphans', async () => {
    const home = tempHome()
    host = await boot(home, true)
    let ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const key = instanceKey(draft.draftId)
    editFace(ctx.mmtDrafts.dir(draft.draftId))
    await ctx.mmtDrafts.reload(draft.draftId)
    const build = ctx.mmtActivator.generationOf(key)

    // An orphan row (no directory) written through the same table.
    const orphanRow = crypto.randomUUID()
    await ctx.mmtControlStore.domain.table('drafts').put(orphanRow, {
      draftId: orphanRow,
      kind: 'new-app',
      messageCount: 0,
      readyForReview: false,
      createdAt: 1,
      updatedAt: 1,
    })
    const draftsRoot = ctx.mmtDrafts.dirRoot
    const appsRoot = path.dirname(ctx.mmtDatabases.appDir(APP_ID))
    await host.dispose()
    host = undefined

    // An orphan directory (no row) and a stray instance data directory.
    const orphanDir = path.join(draftsRoot, crypto.randomUUID())
    fs.mkdirSync(orphanDir)
    const strayData = path.join(appsRoot, `draft.${crypto.randomUUID()}`)
    fs.mkdirSync(strayData)

    host = await boot(home)
    ctx = host.ctx
    expect(ctx.mmtActivator.isInstalled(key)).toBe(true)
    expect(ctx.mmtDrafts.previewable(draft.draftId)).toBe(true)
    expect(ctx.mmtActivator.generationOf(key)).toBe(build)
    expect(await total(ctx, key)).toBe(42)

    expect(ctx.mmtDrafts.get(orphanRow)).toBeUndefined()
    expect(fs.existsSync(orphanDir)).toBe(false)
    expect(fs.existsSync(strayData)).toBe(false)
    expect(fs.existsSync(ctx.mmtDrafts.dir(draft.draftId))).toBe(true)
  }, 240_000)

  it('a new-app draft previews from its first build, under the id its manifest picks', async () => {
    host = await boot(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(), { approve: true })

    const draft = await ctx.mmtDrafts.create('home')
    const key = instanceKey(draft.draftId)
    expect(draft.kind).toBe('new-app')
    expect(ctx.mmtDrafts.previewable(draft.draftId)).toBe(false)
    expect(ctx.mmtDrafts.summary(draft.draftId)).toMatchObject({
      appId: draft.draftId,
      kind: DraftKind.NEW_APP,
    })

    // The agent writes an app — first under an id that is already installed.
    const dir = ctx.mmtDrafts.dir(draft.draftId)
    fs.cpSync(fixtureAppDir, dir, { recursive: true })
    const refused = await ctx.mmtDrafts.reload(draft.draftId)
    expect(refused).toMatchObject({ ok: false })
    expect(refused.ok === false && refused.error).toMatch(/already taken/)
    expect(ctx.mmtActivator.isInstalled(key)).toBe(false)

    const manifest = path.join(dir, 'package.json')
    fs.writeFileSync(
      manifest,
      fs.readFileSync(manifest, 'utf8').replace('"id": "test-app"', '"id": "fresh-app"'),
      'utf8',
    )
    await expect(ctx.mmtDrafts.reload(draft.draftId)).resolves.toEqual({ ok: true })
    expect(ctx.mmtDrafts.get(draft.draftId)?.appId).toBe('fresh-app')
    expect(ctx.mmtDrafts.previewable(draft.draftId)).toBe(true)
    expect(ctx.mmtDrafts.previewInstance('fresh-app', new Set([draft.draftId]))).toBe(key)
    expect(ctx.mmtDirectory.get('fresh-app')).toBeUndefined()
    expect(await total(ctx, key)).toBe(0)
    expect(ctx.mmtDrafts.forScope('home')?.draftId).toBe(draft.draftId)
  }, 180_000)
})
