/**
 * A draft preview is one more row in the activator, keyed `draft.<draftId>`
 * instead of an appId (`AppRowConfig.instance`). The data plane is the one
 * place that tells the two apart: what the instance OWNS — its database, its
 * build, its context writes — follows the instance key, and what it BORROWS
 * from the app it previews — secrets, settings, context it has not written —
 * stays on the appId.
 *
 * Proven on the real fixture package, mounted live and as an instance side by
 * side on one plane.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sql } from 'drizzle-orm'
import { buildApp } from '@moumantai/app-tools'
import { fixtureAppDir } from '@moumantai/test-support'
import * as AppRow from '../src/app/row.ts'
import AppDataPlane from '../src/app/data-plane.ts'
import { buildOf, type AppRowConfig } from '../src/app/config.ts'
import type { ActiveApp } from '../src/types.ts'
import { mountPlane, type TestPlane } from './support/plane.ts'

const APP_ID = 'test-app'
const KEY = 'draft.0f8c2d4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5'
const SECRET = 'placeholder-secret'

let plane: TestPlane | undefined
const temps: string[] = []

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/**
 * The fixture package, copied and given one declared secret — the fixture
 * itself declares none, and a secret is what proves where credentials resolve.
 */
function fixtureWithSecret(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-instance-'))
  temps.push(dir)
  fs.cpSync(fixtureAppDir, dir, { recursive: true })
  const entry = path.join(dir, 'index.ts')
  const source = fs.readFileSync(entry, 'utf8')
  const edited = source.replace('refreshTasks: [cacheCover],', "$&\n  secrets: ['API_KEY'],")
  if (edited === source) throw new Error('fixture edit did not apply; index.ts changed shape')
  fs.writeFileSync(entry, edited, 'utf8')
  return dir
}

function notes(app: ActiveApp): string[] {
  const rows = app.db!.all<{ content: string }>(sql`select content from notes order by content`)
  return rows.map((r) => r.content)
}

function addNote(app: ActiveApp, id: string, content: string): void {
  const at = '2026-09-26T00:00:00Z'
  app.db!.run(
    sql`insert into notes (id, content, created_at, updated_at) values (${id}, ${content}, ${at}, ${at})`,
  )
}

describe('a draft instance beside its live app', () => {
  it('owns its db, build and context writes; borrows secrets, settings and context', async () => {
    plane = await mountPlane({ secrets: { MOUMANTAI_TEST_APP_API_KEY: SECRET } })
    const ctx = plane.ctx
    const source = fixtureWithSecret()
    const built = await buildApp(source)
    const file = path.join(plane.buildsRoot, `${built.artifactHash}.js`)
    fs.writeFileSync(file, built.code, 'utf8')

    const live: AppRowConfig = {
      appId: APP_ID,
      package: '@moumantai-apps/test-app',
      packageDir: source,
      artifact: pathToFileURL(file).href,
      artifactHash: built.artifactHash,
      dbSchemaHash: '',
      displayName: 'Test App',
      description: '',
      icon: 'science',
      color: '#607D8B',
      grants: ['credentials'],
      settingsVersion: 1,
      sdk: '^0.2.0',
    }
    const instance: AppRowConfig = { ...live, instance: KEY }

    ctx.mmtDatabases.create(APP_ID, path.join(source, 'drizzle'))
    await ctx.mmtDatabases.close(APP_ID)
    await ctx.mmtActivator.settingsDomain.table('records').put(APP_ID, { data: { maxNotes: 7 } })
    await ctx.mmtActivator.contextDomain.table('records').put(APP_ID, { data: { mood: 'live' } })

    await ctx.plugin(AppRow, live)
    const liveLease = await ctx.mmtActivator.lease(APP_ID, 'view')
    addNote(liveLease.app, 'n1', 'before the clone')

    // The shadow starts as a snapshot of the live db, taken on its open handle.
    ctx.mmtDatabases.cloneInto(APP_ID, KEY)
    expect(ctx.mmtDatabases.isOpen(APP_ID)).toBe(true)
    addNote(liveLease.app, 'n2', 'after the clone')

    // Registered the way the drafts plane's preview row will: activator only.
    ctx.effect(() =>
      ctx.mmtActivator.registerRow(KEY, {
        config: instance,
        mount: () => ctx.plugin(AppDataPlane, instance),
      }),
    )
    const draftLease = await ctx.mmtActivator.lease(KEY, 'view')
    const draft = draftLease.app

    // Owned: its own activator entry, build, and database file.
    expect(draft.appId).toBe(KEY)
    expect(liveLease.app.appId).toBe(APP_ID)
    expect(ctx.mmtActivator.generationOf(KEY)).toBe(buildOf(instance))
    expect(buildOf(instance)).not.toBe(buildOf(live))
    expect(ctx.mmtDatabases.dbPath(KEY)).not.toBe(ctx.mmtDatabases.dbPath(APP_ID))
    expect(ctx.mmtDatabases.isOpen(KEY)).toBe(true)
    expect(notes(draft)).toEqual(['before the clone'])
    addNote(draft, 'd1', 'only in the draft')
    expect(notes(liveLease.app)).toEqual(['after the clone', 'before the clone'])
    expect(notes(draft)).toEqual(['before the clone', 'only in the draft'])

    // Borrowed: the live app's secret and settings.
    expect(draft.capabilities.secrets.get('API_KEY')).toBe(SECRET)
    // …so a secret it lacks is named by the variable the user would set.
    expect(() => draft.capabilities.secrets.get('OTHER')).toThrowError(
      expect.objectContaining({ envName: 'MOUMANTAI_TEST_APP_OTHER' }),
    )
    expect(draft.settings).toEqual({ maxNotes: 7 })

    // Context: read through to the live app's bag, written only to its own.
    expect(draft.context).toEqual({ mood: 'live' })
    await draft.setContext('mood', 'draft')
    const contexts = ctx.mmtActivator.contextDomain.table('records')
    expect(contexts.get(KEY)?.data).toEqual({ mood: 'draft' })
    expect(contexts.get(APP_ID)?.data).toEqual({ mood: 'live' })
    expect(liveLease.app.context).toEqual({ mood: 'live' })

    draftLease.release()
    liveLease.release()
  }, 60_000)
})
