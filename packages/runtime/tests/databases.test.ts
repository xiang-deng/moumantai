import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { Context } from '@deepseek-ai/cordis'
import { sql } from 'drizzle-orm'
import {
  AppDatabases,
  DatabaseBusyError,
  NoStagedDatabaseError,
  schemaHashOf,
} from '../src/databases/index.ts'

const temps: string[] = []

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** Write a Drizzle migrations folder with the given `<tag>.sql` statements. */
function writeMigrations(dir: string, steps: Array<{ tag: string; sql: string }>): string {
  fs.mkdirSync(path.join(dir, 'meta'), { recursive: true })
  for (const step of steps) fs.writeFileSync(path.join(dir, `${step.tag}.sql`), step.sql, 'utf8')
  fs.writeFileSync(
    path.join(dir, 'meta', '_journal.json'),
    JSON.stringify({
      version: '7',
      dialect: 'sqlite',
      entries: steps.map((step, idx) => ({
        idx,
        version: '6',
        when: 1777100000000 + idx,
        tag: step.tag,
        breakpoints: true,
      })),
    }),
    'utf8',
  )
  return dir
}

const V1 =
  'CREATE TABLE `notes` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`content` text NOT NULL\n);'
const V2 = 'ALTER TABLE `notes` ADD `category` text;'

function columns(file: string): string[] {
  const raw = new Database(file, { readonly: true })
  try {
    return (raw.pragma('table_info(notes)') as Array<{ name: string }>).map((c) => c.name)
  } finally {
    raw.close()
  }
}

function rowCount(file: string): number {
  const raw = new Database(file, { readonly: true })
  try {
    return (raw.prepare('select count(*) as n from notes').get() as { n: number }).n
  } finally {
    raw.close()
  }
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows may hold a handle for a beat; the temp dir is disposable */
    }
  }
})

describe('AppDatabases.open / create', () => {
  it('create() migrates a new file and open() never migrates', async () => {
    const root = tempDir('mmt-db-create-')
    const migrations = writeMigrations(path.join(root, 'drizzle'), [{ tag: '0000_init', sql: V1 }])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })

    expect(dbs.open('notes')).toBeUndefined() // no file yet
    const db = dbs.create('notes', migrations)
    expect(db).toBeDefined()
    await dbs.close('notes')
    expect(columns(dbs.dbPath('notes'))).toContain('content')

    // A second `create()` is a no-op replay, not a re-migration failure.
    dbs.create('notes', migrations)
    await dbs.close('notes')

    // `open()` returns the live file untouched — no migration is attempted.
    const later = writeMigrations(path.join(root, 'drizzle2'), [
      { tag: '0000_init', sql: V1 },
      { tag: '0001_category', sql: V2 },
    ])
    expect(later).toBeTruthy()
    const opened = dbs.open('notes')
    expect(opened).toBeDefined()
    await dbs.close('notes')
    expect(columns(dbs.dbPath('notes'))).not.toContain('category')
  })

  it('create() closes its handle when a migration throws', () => {
    // Every caller pairs `create` with `close`; a throw skipped the close and
    // left the file open, which on Windows blocks the draft or app dir removal.
    const root = tempDir('mmt-db-badmig-')
    const migrations = writeMigrations(path.join(root, 'drizzle'), [
      { tag: '0000_init', sql: 'CREATE TABLE broken (' },
    ])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    expect(() => dbs.create('notes', migrations)).toThrow()
    expect(dbs.isOpen('notes')).toBe(false)
    fs.rmSync(dbs.appDir('notes'), { recursive: true })
  })

  it('create() returns undefined for an app that declares no migrations', () => {
    const root = tempDir('mmt-db-nodb-')
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    expect(dbs.create('paperless', undefined)).toBeUndefined()
    expect(dbs.open('paperless')).toBeUndefined()
    expect(dbs.exists('paperless')).toBe(false)
  })
})

describe('AppDatabases disposal', () => {
  it('closes every handle when its context disposes, and opens none afterwards', async () => {
    const root = tempDir('mmt-db-dispose-')
    const migrations = writeMigrations(path.join(root, 'drizzle'), [{ tag: '0000_init', sql: V1 }])
    let dbs: AppDatabases | undefined
    const fiber = new Context().plugin({
      apply: (ctx: Context) => {
        dbs = new AppDatabases(ctx, { appsRoot: root })
      },
    })
    await fiber
    dbs!.create('notes', migrations)
    expect(dbs!.isOpen('notes')).toBe(true)

    await fiber.dispose()
    expect(dbs!.isOpen('notes')).toBe(false)
    // An app row whose init resumes during teardown still holds this instance.
    // Handing it a connection now would leak one nothing ever closes.
    expect(() => dbs!.open('notes')).toThrow(/disposed/)
    expect(() => dbs!.create('notes', migrations)).toThrow(/disposed/)
    expect(dbs!.isOpen('notes')).toBe(false)
    // No handle left: the file can go (on Windows an open one is EBUSY).
    fs.rmSync(dbs!.appDir('notes'), { recursive: true })
  })
})

describe('AppDatabases.migrateCopy / swap', () => {
  it('migrates the copy and leaves the live file untouched until swap', async () => {
    const root = tempDir('mmt-db-copy-')
    const v1 = writeMigrations(path.join(root, 'd1'), [{ tag: '0000_init', sql: V1 }])
    const v2 = writeMigrations(path.join(root, 'd2'), [
      { tag: '0000_init', sql: V1 },
      { tag: '0001_category', sql: V2 },
    ])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })

    const db = dbs.create('notes', v1)!
    await db.run(sql`insert into notes (id, content) values ('a', 'hello')`)
    await dbs.close('notes')

    const staged = dbs.migrateCopy('notes', v2)
    expect(fs.existsSync(staged)).toBe(true)
    expect(columns(staged)).toContain('category')
    expect(columns(dbs.dbPath('notes'))).not.toContain('category')
    expect(rowCount(dbs.dbPath('notes'))).toBe(1)

    dbs.swap('notes')
    expect(fs.existsSync(staged)).toBe(false)
    expect(columns(dbs.dbPath('notes'))).toContain('category')
    expect(rowCount(dbs.dbPath('notes'))).toBe(1)

    const baks = fs.readdirSync(dbs.appDir('notes')).filter((n) => n.endsWith('.bak'))
    expect(baks).toHaveLength(1)
    expect(columns(path.join(dbs.appDir('notes'), baks[0]!))).not.toContain('category')
  })

  it('swap() without a staged copy is a typed refusal', () => {
    const root = tempDir('mmt-db-nostage-')
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    expect(() => dbs.swap('notes')).toThrow(NoStagedDatabaseError)
  })

  it('migrateCopyAndSwap composes both halves', async () => {
    const root = tempDir('mmt-db-compose-')
    const v1 = writeMigrations(path.join(root, 'd1'), [{ tag: '0000_init', sql: V1 }])
    const v2 = writeMigrations(path.join(root, 'd2'), [
      { tag: '0000_init', sql: V1 },
      { tag: '0001_category', sql: V2 },
    ])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    dbs.create('notes', v1)
    await dbs.close('notes')
    dbs.migrateCopyAndSwap('notes', v2)
    expect(columns(dbs.dbPath('notes'))).toContain('category')
  })

  it('swap() succeeds after close(), leaving no sidecars behind', async () => {
    const root = tempDir('mmt-db-swap-')
    const v1 = writeMigrations(path.join(root, 'd1'), [{ tag: '0000_init', sql: V1 }])
    const v2 = writeMigrations(path.join(root, 'd2'), [
      { tag: '0000_init', sql: V1 },
      { tag: '0001_category', sql: V2 },
    ])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    dbs.create('notes', v1)
    await dbs.close('notes')

    dbs.migrateCopyAndSwap('notes', v2)
    expect(columns(dbs.dbPath('notes'))).toContain('category')
    expect(dbs.isOpen('notes')).toBe(false)
    expect(fs.existsSync(`${dbs.dbPath('notes')}-wal`)).toBe(false)
    expect(fs.existsSync(`${dbs.dbPath('notes')}-shm`)).toBe(false)
  })

  // Windows refuses to rename a file another handle holds open (P10 (c)). POSIX
  // renames it happily, so this claim is Windows-only — and must report as
  // SKIPPED elsewhere rather than as a test that checked nothing.
  it.skipIf(process.platform !== 'win32')(
    'swap() fails loud while a handle is leaked, and succeeds once it closes',
    async () => {
      const root = tempDir('mmt-db-leak-')
      const v1 = writeMigrations(path.join(root, 'd1'), [{ tag: '0000_init', sql: V1 }])
      const v2 = writeMigrations(path.join(root, 'd2'), [
        { tag: '0000_init', sql: V1 },
        { tag: '0001_category', sql: V2 },
      ])
      const dbs = new AppDatabases(new Context(), { appsRoot: root })
      dbs.create('notes', v1)
      await dbs.close('notes')

      dbs.migrateCopy('notes', v2)
      const leak = new Database(dbs.dbPath('notes'))
      try {
        expect(() => dbs.swap('notes')).toThrow(DatabaseBusyError)
        // Refused, not half-applied: the live file is still v1.
        expect(columns(dbs.dbPath('notes'))).not.toContain('category')
      } finally {
        leak.close()
      }
      // The same swap succeeds first try once the leak is closed — no retry loop.
      dbs.swap('notes')
      expect(columns(dbs.dbPath('notes'))).toContain('category')
      expect(dbs.isOpen('notes')).toBe(false)
      expect(fs.existsSync(`${dbs.dbPath('notes')}-wal`)).toBe(false)
      expect(fs.existsSync(`${dbs.dbPath('notes')}-shm`)).toBe(false)
    },
  )

  it('swap() removes a stale -wal that would otherwise replay over the new file', async () => {
    const root = tempDir('mmt-db-wal-')
    const v1 = writeMigrations(path.join(root, 'd1'), [{ tag: '0000_init', sql: V1 }])
    const v2 = writeMigrations(path.join(root, 'd2'), [
      { tag: '0000_init', sql: V1 },
      { tag: '0001_category', sql: V2 },
    ])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    dbs.create('notes', v1)
    await dbs.close('notes')
    dbs.migrateCopy('notes', v2)
    // A crashed process leaves this behind; SQLite would replay it over the swap.
    fs.writeFileSync(`${dbs.dbPath('notes')}-wal`, 'stale', 'utf8')
    dbs.swap('notes')
    expect(fs.existsSync(`${dbs.dbPath('notes')}-wal`)).toBe(false)
    expect(columns(dbs.dbPath('notes'))).toContain('category')
  })
})

describe('AppDatabases.cloneInto', () => {
  it('snapshots the open handle without closing it, and a closed file through a read connection', async () => {
    const root = tempDir('mmt-db-clone-')
    const v1 = writeMigrations(path.join(root, 'd1'), [{ tag: '0000_init', sql: V1 }])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    const db = dbs.create('notes', v1)!
    await db.run(sql`insert into notes (id, content) values ('a', 'hello')`)

    dbs.cloneInto('notes', 'draft.one')
    // The live handle is still the open, writable one.
    expect(dbs.isOpen('notes')).toBe(true)
    await db.run(sql`insert into notes (id, content) values ('b', 'still writable')`)
    expect(rowCount(dbs.dbPath('draft.one'))).toBe(1)
    expect(dbs.isOpen('draft.one')).toBe(false)

    await dbs.close('notes')
    dbs.cloneInto('notes', 'draft.two')
    expect(rowCount(dbs.dbPath('draft.two'))).toBe(2)
    // The short-lived reader is closed: a leaked handle would refuse the rename (P10).
    fs.renameSync(dbs.dbPath('notes'), `${dbs.dbPath('notes')}.moved`)
  })

  it('replaces an existing copy, refuses an open target, and copies nothing from nothing', async () => {
    const root = tempDir('mmt-db-clone-edge-')
    const v1 = writeMigrations(path.join(root, 'd1'), [{ tag: '0000_init', sql: V1 }])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    dbs.create('notes', v1)
    await dbs.close('notes')

    dbs.cloneInto('notes', 'draft.one')
    dbs.cloneInto('notes', 'draft.one')
    expect(rowCount(dbs.dbPath('draft.one'))).toBe(0)

    dbs.open('draft.one')
    expect(() => dbs.cloneInto('notes', 'draft.one')).toThrow(DatabaseBusyError)
    await dbs.close('draft.one')

    dbs.cloneInto('paperless', 'draft.one')
    expect(dbs.exists('draft.one')).toBe(false)
  })
})

describe('AppDatabases.schemaHash', () => {
  it('follows the journal, not the bytes: data writes never move it', async () => {
    const root = tempDir('mmt-db-hash-')
    const v1 = writeMigrations(path.join(root, 'd1'), [{ tag: '0000_init', sql: V1 }])
    const dbs = new AppDatabases(new Context(), { appsRoot: root })
    const before = dbs.schemaHash(v1)
    expect(before).toMatch(/^[a-f0-9]{64}$/)

    const db = dbs.create('notes', v1)!
    for (let i = 0; i < 50; i++)
      await db.run(sql`insert into notes (id, content) values (${`r${i}`}, 'x')`)
    await dbs.close('notes')
    expect(dbs.schemaHash(v1)).toBe(before)

    const v2 = writeMigrations(path.join(root, 'd2'), [
      { tag: '0000_init', sql: V1 },
      { tag: '0001_category', sql: V2 },
    ])
    expect(dbs.schemaHash(v2)).not.toBe(before)
  })

  it('is empty for a db-less app and stable across a regenerated `when` stamp', () => {
    const root = tempDir('mmt-db-hash2-')
    expect(schemaHashOf(undefined)).toBe('')
    expect(schemaHashOf(path.join(root, 'missing'))).toBe('')

    const a = writeMigrations(path.join(root, 'a'), [{ tag: '0000_init', sql: V1 }])
    const b = path.join(root, 'b')
    fs.mkdirSync(path.join(b, 'meta'), { recursive: true })
    fs.writeFileSync(path.join(b, '0000_init.sql'), V1, 'utf8')
    fs.writeFileSync(
      path.join(b, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [
          { idx: 0, version: '6', when: 1999999999999, tag: '0000_init', breakpoints: true },
        ],
      }),
      'utf8',
    )
    expect(schemaHashOf(b)).toBe(schemaHashOf(a))
  })
})

describe('AppDatabases.prune', () => {
  /** `notes` with one fresh and one week-old `.bak`, plus the live file. */
  function seedBackups(now: number): { dbs: AppDatabases; fresh: string; old: string } {
    const root = tempDir('mmt-db-prune-')
    const dbs = new AppDatabases(new Context(), { appsRoot: root }, { now: () => now })
    fs.mkdirSync(dbs.appDir('notes'), { recursive: true })
    const fresh = path.join(dbs.appDir('notes'), `db.${now - 1000}.bak`)
    const old = path.join(dbs.appDir('notes'), `db.${now - 8 * 24 * 60 * 60 * 1000}.bak`)
    fs.writeFileSync(fresh, 'a')
    fs.writeFileSync(old, 'bb')
    fs.writeFileSync(path.join(dbs.appDir('notes'), 'db.sqlite'), 'live')
    return { dbs, fresh, old }
  }

  it('keeps a .bak for seven days and drops it after', () => {
    let now = 10_000_000_000
    const root = tempDir('mmt-db-prune-')
    const dbs = new AppDatabases(new Context(), { appsRoot: root }, { now: () => now })
    fs.mkdirSync(dbs.appDir('notes'), { recursive: true })
    const fresh = path.join(dbs.appDir('notes'), `db.${now - 1000}.bak`)
    const old = path.join(dbs.appDir('notes'), `db.${now - 8 * 24 * 60 * 60 * 1000}.bak`)
    fs.writeFileSync(fresh, 'a')
    fs.writeFileSync(old, 'b')
    fs.writeFileSync(path.join(dbs.appDir('notes'), 'db.sqlite'), 'live')

    // No options: the row's `bakRetentionMs` still decides, exactly as before.
    expect(dbs.prune('notes').files).toEqual([old])
    expect(fs.existsSync(fresh)).toBe(true)
    expect(fs.existsSync(path.join(dbs.appDir('notes'), 'db.sqlite'))).toBe(true)

    now += 7 * 24 * 60 * 60 * 1000
    expect(dbs.prune().files).toEqual([fresh])
  })

  it('reports the bytes it freed, measured before the delete', () => {
    const now = 10_000_000_000
    const { dbs, old } = seedBackups(now)

    expect(dbs.prune('notes')).toEqual({ files: [old], bytes: 2 })
  })

  it('takes an explicit age, which overrides the configured retention', () => {
    const now = 10_000_000_000
    const { dbs, fresh, old } = seedBackups(now)

    // Both are younger than seven days ago by the default; a one-second cutoff
    // is what `moumantai db prune --older-than-days <N>` needs to be able to say.
    const result = dbs.prune('notes', { olderThanMs: 1000 })
    expect(result.files.sort()).toEqual([fresh, old].sort())
    expect(result.bytes).toBe(3)
    expect(fs.existsSync(path.join(dbs.appDir('notes'), 'db.sqlite'))).toBe(true)
  })

  it('counts without deleting on a dry run', () => {
    const now = 10_000_000_000
    const { dbs, old } = seedBackups(now)

    expect(dbs.prune('notes', { dryRun: true })).toEqual({ files: [old], bytes: 2 })
    expect(fs.existsSync(old)).toBe(true)
    // The real pass reports the same numbers the dry run promised.
    expect(dbs.prune('notes')).toEqual({ files: [old], bytes: 2 })
    expect(fs.existsSync(old)).toBe(false)
  })
})
