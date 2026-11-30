/**
 * Promote on the composed profile, `MOUMANTAI_DEV=1`.
 *
 * Each test installs a COPY of the fixture from a temp checkout — the author's
 * source, which an edit promote writes back into — and drives the real row.
 * The dev watcher is live throughout: the mirror into the checkout trips its
 * debounced rebuild of the same source. The promote's own update is queued
 * first (synchronously after the mirror; the watcher waits out its debounce)
 * and the installer runs one per app, so the watcher's lands after it as a
 * same-build update — no new generation, no migration. The edit tests wait for
 * it and assert exactly that; reads of the live app go through `total`, which
 * waits out an update in flight.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { fixtureAppDir, tempHome, type TestHost } from '@moumantai/test-support'
import { editScope } from '@moumantai/protocol'
import { DraftStatus } from '@moumantai/protocol/generated/moumantai/v1'
import { instanceKey, type PromoteStart } from '../src/index.ts'
import {
  ADD_BUTTON,
  APP_ID,
  SCOPE,
  boot,
  checkout,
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

/** Add one Drizzle migration to an app directory's journal. */
function addMigration(dir: string, tag: string, statement: string): void {
  const drizzle = path.join(dir, 'drizzle')
  fs.writeFileSync(path.join(drizzle, `${tag}.sql`), statement, 'utf8')
  const journalPath = path.join(drizzle, 'meta', '_journal.json')
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as {
    entries: Array<Record<string, unknown>>
  }
  const idx = journal.entries.length
  journal.entries.push({ idx, version: '6', when: 1777100000000 + idx, tag, breakpoints: true })
  fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2), 'utf8')
}

/** Every file under `dir` but `node_modules`, with its bytes — a tree to compare. */
function tree(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  const walk = (rel: string): void => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const child = path.join(rel, entry.name)
      if (entry.isDirectory()) walk(child)
      else files[child] = fs.readFileSync(path.join(dir, child)).toString('base64')
    }
  }
  walk('')
  return files
}

/** The live database's `notes` columns and index names, read beside the host's handle. */
function schemaOf(file: string): { columns: string[]; indexes: string[] } {
  const raw = new Database(file, { readonly: true })
  try {
    const columns = (raw.pragma('table_info(notes)') as Array<{ name: string }>).map((c) => c.name)
    const indexes = (raw.pragma('index_list(notes)') as Array<{ name: string }>).map((i) => i.name)
    return { columns, indexes }
  } finally {
    raw.close()
  }
}

/** Every `moumantai/app/updated` for the live app from here on. */
function recordUpdates(
  ctx: TestHost['ctx'],
): Array<{ generation: number; previousGeneration: number }> {
  const updates: Array<{ generation: number; previousGeneration: number }> = []
  ctx.on('moumantai/app/updated', (event) => {
    if (event.appId === APP_ID) updates.push(event)
  })
  return updates
}

/** Wait until the live app has seen `count` updates — the watcher's follow-up included. */
async function updatesReach(updates: ReadonlyArray<unknown>, count: number): Promise<void> {
  await vi.waitFor(() => expect(updates.length).toBeGreaterThanOrEqual(count), {
    timeout: 20_000,
    interval: 50,
  })
}

/** Accept a promote and wait for its ending; returns how long the ending took. */
async function promoted(start: PromoteStart): Promise<number> {
  if (!start.ok) throw new Error(`promote refused: ${start.error}`)
  const began = Date.now()
  await start.done
  return Date.now() - began
}

/** Boot, install the checkout, write one live note. */
async function withLiveApp(): Promise<{ ctx: TestHost['ctx']; source: string }> {
  host = await boot(tempHome())
  const source = checkout(temps)
  // A file the draft will delete: a promote prunes it from the checkout.
  fs.writeFileSync(path.join(source, 'NOTES.md'), 'scratch\n', 'utf8')
  await host.ctx.mmtInstaller.install(source, { approve: true })
  await seedLive(host.ctx)
  return { ctx: host.ctx, source }
}

describe('promote an edit draft', () => {
  it('writes the draft into the live checkout, migrates live data, and retires the draft', async () => {
    const { ctx, source } = await withLiveApp()
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const id = draft.draftId
    const key = instanceKey(id)
    const dir = ctx.mmtDrafts.dir(id)

    // A tap on the preview writes the SHADOW; that row must not reach live.
    await expect(
      ctx.mmtDrafts.tap(key, {
        deviceId: 'dev-1',
        appId: APP_ID,
        faceId: 'notes-list',
        actionId: ADD_BUTTON,
        clientCommandId: 'c1',
        inputs: { content: 'from a tap' },
      }),
    ).resolves.toMatchObject({ status: 'ok' })
    expect(await total(ctx, key)).toBe(2)

    editFace(dir)
    addMigration(dir, '0001_pinned', 'ALTER TABLE `notes` ADD `pinned` integer DEFAULT 0 NOT NULL;')
    fs.rmSync(path.join(dir, 'NOTES.md'))
    await expect(ctx.mmtDrafts.reload(id)).resolves.toEqual({ ok: true })
    const events = recordEvents(ctx)
    const updates = recordUpdates(ctx)

    const ms = await promoted(ctx.mmtDrafts.promote(id))
    console.log(`edit promote took ${String(ms)} ms`)

    expect(events.map((e) => e.status)).toEqual([DraftStatus.PROMOTED])
    expect(events[0]?.draft).toMatchObject({ draftId: id, appId: APP_ID, previewable: false })
    // The record still points at the author's checkout, never at the draft.
    expect(ctx.mmtDirectory.get(APP_ID)?.source).toBe(source)
    expect(updates).toHaveLength(1)
    expect(updates[0]?.generation).not.toBe(updates[0]?.previousGeneration)
    // The dev watcher's rebuild of the same checkout: the same build again.
    await updatesReach(updates, 2)
    for (const later of updates.slice(1)) {
      expect(later.generation).toBe(updates[0]?.generation)
      expect(later.previousGeneration).toBe(later.generation)
    }

    // Live: its one row survived, gained the column, and the new face serves it
    // (1 + 42 — the shadow's tapped row would have made it 44).
    expect(await total(ctx, APP_ID)).toBe(43)
    expect(schemaOf(ctx.mmtDatabases.dbPath(APP_ID)).columns).toContain('pinned')

    // The checkout holds the draft, bar its dependencies.
    const record = ctx.mmtDirectory.get(APP_ID)
    expect(fs.existsSync(path.join(source, 'drizzle', '0001_pinned.sql'))).toBe(true)
    expect(fs.existsSync(path.join(source, 'NOTES.md'))).toBe(false)
    expect(fs.existsSync(path.join(source, 'node_modules', 'marker', 'package.json'))).toBe(true)

    // The draft is gone, and so is everything it owned.
    expect(ctx.mmtDrafts.get(id)).toBeUndefined()
    expect(fs.existsSync(dir)).toBe(false)
    expect(ctx.mmtActivator.isInstalled(key)).toBe(false)
    expect(fs.existsSync(ctx.mmtDatabases.appDir(key))).toBe(false)
    expect(fs.existsSync(path.join(ctx.mmtDrafts.dirRoot, '.rollback', id))).toBe(false)
    expect(ctx.mmtControlStore.domain.table('promotions').get(id)).toMatchObject({
      draftId: id,
      appId: APP_ID,
      artifactHash: record?.artifactHash,
      messageCount: 0,
    })
  }, 240_000)

  it('a cleanup that fails after the update still ends PROMOTED', async () => {
    const { ctx } = await withLiveApp()
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const id = draft.draftId
    editFace(ctx.mmtDrafts.dir(id))
    await expect(ctx.mmtDrafts.reload(id)).resolves.toEqual({ ok: true })
    const events = recordEvents(ctx)
    const updates = recordUpdates(ctx)
    // Nothing under the drafts root can be removed: not the rollback snapshot,
    // not the draft directory. Both are cleanup once the update has landed.
    const root = ctx.mmtDrafts.dirRoot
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
      await promoted(ctx.mmtDrafts.promote(id))
    } finally {
      busy.mockRestore()
    }

    expect(events.map((e) => e.status)).toEqual([DraftStatus.PROMOTED])
    expect(ctx.mmtControlStore.domain.table('promotions').get(id)).toMatchObject({ appId: APP_ID })
    expect(ctx.mmtDrafts.get(id)).toBeUndefined()
    // The update landed (and the dev watcher's same-build follow-up after it).
    await updatesReach(updates, 2)
    expect(await total(ctx, APP_ID)).toBe(43)
  }, 240_000)

  it('a draft that no longer builds restores the checkout byte for byte and keeps the draft', async () => {
    const { ctx, source } = await withLiveApp()
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const id = draft.draftId
    const dir = ctx.mmtDrafts.dir(id)
    const before = tree(source)
    const artifactHash = ctx.mmtDirectory.get(APP_ID)?.artifactHash
    const build = ctx.mmtActivator.generationOf(APP_ID)

    // Broken after the last reload, so the preview is still up to promote.
    fs.writeFileSync(path.join(dir, 'faces', 'notes-summary.ts'), 'export default {', 'utf8')
    fs.writeFileSync(path.join(dir, 'faces', 'added.ts'), 'export {}\n', 'utf8')
    expect(ctx.mmtDrafts.previewable(id)).toBe(true)
    const events = recordEvents(ctx)
    const updates = recordUpdates(ctx)

    const ms = await promoted(ctx.mmtDrafts.promote(id))
    console.log(`failed (build) promote took ${String(ms)} ms`)

    expect(events.map((e) => e.status)).toEqual([DraftStatus.FAILED])
    expect(events[0]?.error).toMatch(/source was restored/)
    expect(tree(source)).toEqual(before)
    // The failed build never reached the activator; the watcher's rebuild of
    // the restored checkout is the original build again.
    await updatesReach(updates, 1)
    for (const update of updates) expect(update.generation).toBe(build)
    expect(ctx.mmtDirectory.get(APP_ID)?.artifactHash).toBe(artifactHash)
    expect(ctx.mmtActivator.generationOf(APP_ID)).toBe(build)
    expect(await total(ctx, APP_ID)).toBe(1)
    expect(ctx.mmtDrafts.previewable(id)).toBe(true)
    expect(fs.existsSync(dir)).toBe(true)
    expect(fs.existsSync(path.join(ctx.mmtDrafts.dirRoot, '.rollback', id))).toBe(false)
  }, 240_000)

  it('a migration that would fail on live data touches nothing', async () => {
    const { ctx, source } = await withLiveApp()
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const id = draft.draftId
    const dir = ctx.mmtDrafts.dir(id)
    // Fine on the shadow (one note), fatal on live once a duplicate lands there.
    addMigration(
      dir,
      '0001_unique_content',
      'CREATE UNIQUE INDEX `notes_content_unique` ON `notes` (`content`);',
    )
    await expect(ctx.mmtDrafts.reload(id)).resolves.toEqual({ ok: true })
    await seedLive(ctx)
    const before = tree(source)
    const liveSchema = schemaOf(ctx.mmtDatabases.dbPath(APP_ID))
    const events = recordEvents(ctx)

    await promoted(ctx.mmtDrafts.promote(id))

    expect(events.map((e) => e.status)).toEqual([DraftStatus.FAILED])
    expect(events[0]?.error).toMatch(/migration would fail on live data/)
    expect(tree(source)).toEqual(before)
    expect(schemaOf(ctx.mmtDatabases.dbPath(APP_ID))).toEqual(liveSchema)
    expect(await total(ctx, APP_ID)).toBe(2)
    expect(fs.existsSync(ctx.mmtDatabases.appDir(`promote.${id}`))).toBe(false)
    expect(fs.existsSync(path.join(ctx.mmtDrafts.dirRoot, '.rollback'))).toBe(false)
    expect(ctx.mmtDrafts.previewable(id)).toBe(true)
  }, 240_000)

  it('holds its lock from the call: a second promote, a reload and a discard are refused', async () => {
    const { ctx } = await withLiveApp()
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const id = draft.draftId
    const events = recordEvents(ctx)

    const first = ctx.mmtDrafts.promote(id)
    expect(first.ok).toBe(true)
    expect(ctx.mmtDrafts.promote(id)).toMatchObject({ ok: false, error: /already running/ })
    await expect(ctx.mmtDrafts.reload(id)).resolves.toMatchObject({ ok: false })
    await expect(ctx.mmtDrafts.discard(id)).resolves.toMatchObject({ ok: false })
    await promoted(first)
    expect(events.map((e) => e.status)).toEqual([DraftStatus.PROMOTED])

    // The lock is released with the ending, and a gone draft is simply not found.
    expect(ctx.mmtDrafts.promote(id)).toMatchObject({ ok: false, error: /not found/ })
  }, 240_000)

  it('refuses while the edit agent is mid-turn', async () => {
    const { ctx } = await withLiveApp()
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const agents = ctx.mmtAppAgents
    const peek = agents.peek.bind(agents)
    // No edit world is registered yet (step 8), so a real turn cannot run here;
    // the refusal reads exactly this.
    agents.peek = (scope: string) =>
      scope === editScope(draft.draftId)
        ? ({ agent: { status: 'running' } } as unknown as ReturnType<typeof peek>)
        : peek(scope)
    try {
      expect(ctx.mmtDrafts.promote(draft.draftId)).toMatchObject({
        ok: false,
        error: /stop the agent first/,
      })
    } finally {
      agents.peek = peek
    }
    expect(ctx.mmtDrafts.get(draft.draftId)).toBeDefined()
  }, 240_000)
})

describe('promote a new-app draft', () => {
  it('installs from `<sourcesRoot>/<appId>`, refusing a destination that exists', async () => {
    const home = tempHome()
    host = await boot(home)
    const ctx = host.ctx
    const draft = await ctx.mmtDrafts.create('home')
    const id = draft.draftId
    const dir = ctx.mmtDrafts.dir(id)
    fs.cpSync(fixtureAppDir, dir, { recursive: true })
    const manifest = path.join(dir, 'package.json')
    fs.writeFileSync(
      manifest,
      fs
        .readFileSync(manifest, 'utf8')
        .replace('"id": "test-app"', '"id": "fresh-app"')
        .replace('"name": "@moumantai-apps/test-app"', '"name": "@moumantai-apps/fresh-app"'),
      'utf8',
    )
    await expect(ctx.mmtDrafts.reload(id)).resolves.toEqual({ ok: true })

    const dest = path.join(home, 'moumantai', 'sources', 'fresh-app')
    fs.mkdirSync(dest, { recursive: true })
    expect(ctx.mmtDrafts.promote(id)).toMatchObject({ ok: false, error: /already exists/ })
    fs.rmSync(dest, { recursive: true })

    const events = recordEvents(ctx)
    const ms = await promoted(ctx.mmtDrafts.promote(id))
    console.log(`new-app promote took ${String(ms)} ms`)

    expect(events.map((e) => e.status)).toEqual([DraftStatus.PROMOTED])
    const record = ctx.mmtDirectory.get('fresh-app')
    expect(record).toMatchObject({ source: dest, sourceKind: 'local', state: 'active' })
    expect(ctx.mmtDirectory.list().map((r) => r.appId)).toContain('fresh-app')
    expect(fs.existsSync(path.join(dest, 'package.json'))).toBe(true)
    expect(fs.existsSync(path.join(dest, 'node_modules'))).toBe(false)
    expect(await total(ctx, 'fresh-app')).toBe(0)

    expect(ctx.mmtDrafts.get(id)).toBeUndefined()
    expect(fs.existsSync(dir)).toBe(false)
    expect(ctx.mmtActivator.isInstalled(instanceKey(id))).toBe(false)
    expect(ctx.mmtControlStore.domain.table('promotions').get(id)).toMatchObject({
      appId: 'fresh-app',
      artifactHash: record?.artifactHash,
    })
  }, 240_000)
})
