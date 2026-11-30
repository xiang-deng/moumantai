/**
 * P10 ported: the Windows swap.
 *
 * The probe measured three things the `swap()` implementation depends on, and
 * each one is a decision that would silently rot if the platform changed:
 *
 *  1. `close()` then `renameSync` succeeds FIRST TRY — 0 retries in 60 cycles —
 *    so `swap()` has no retry loop;
 *  2. a leaked handle gives `EBUSY`/`EPERM`, which is a bug in the caller and not
 *    a transient lock, so `swap()` fails loud instead of retrying;
 *  3. `drizzle({ connection })` opens in `journal_mode = delete`, i.e. WAL is off
 *     — the pragma in `openAt` states that rather than inheriting it.
 *
 * (1) and (2) are exercised through `AppDatabases` in `databases.test.ts`; this
 * file asserts the raw platform facts, so a failure here separates "the platform
 * changed" from "our code changed".
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'

const temps: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-p10-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* disposable */
    }
  }
})

describe('P10 — close-then-rename', () => {
  it('drizzle opens a rollback journal, not WAL', () => {
    const file = path.join(tempDir(), 'db.sqlite')
    const db = drizzle({ connection: file }) as unknown as { $client: Database.Database }
    try {
      expect(
        String(db.$client.pragma('journal_mode', { simple: true }) as string).toLowerCase(),
      ).toBe('delete')
    } finally {
      db.$client.close()
    }
  })

  it('close() removes the WAL sidecars, and the rename needs no retry', () => {
    const dir = tempDir()
    const live = path.join(dir, 'db.sqlite')
    const raw = new Database(live)
    raw.pragma('journal_mode = WAL')
    raw.exec('create table t (id integer primary key, v text)')
    const insert = raw.prepare('insert into t (v) values (?)')
    for (let i = 0; i < 200; i++) insert.run(`row-${i}`)
    expect(fs.existsSync(`${live}-wal`)).toBe(true)
    raw.close()
    expect(fs.existsSync(`${live}-wal`)).toBe(false)
    expect(fs.existsSync(`${live}-shm`)).toBe(false)

    // The measurement the probe made (ANSWER.md (d)): retry the rename until it
    // lands and count what it cost. The verified answer is 0 retries, max 1
    // attempt on any cycle — which is why `swap()` has no retry loop. A platform
    // that needed even one retry fails here; one that never succeeds throws.
    let retries = 0
    let worstAttempts = 0
    const renameWithRetries = (from: string, to: string): void => {
      for (let attempt = 1; ; attempt++) {
        try {
          fs.renameSync(from, to)
          worstAttempts = Math.max(worstAttempts, attempt)
          return
        } catch (error) {
          if (attempt >= 5) throw error
          retries++
        }
      }
    }
    for (let cycle = 0; cycle < 10; cycle++) {
      const bak = path.join(dir, `db.${cycle}.bak`)
      renameWithRetries(live, bak)
      renameWithRetries(bak, live)
    }
    expect(retries).toBe(0)
    expect(worstAttempts).toBe(1)
  })

  it.skipIf(process.platform !== 'win32')(
    'a leaked handle is a hard EBUSY/EPERM on Windows, not a transient lock',
    () => {
      const dir = tempDir()
      const live = path.join(dir, 'db.sqlite')
      const writer = new Database(live)
      writer.exec('create table t (id integer primary key)')
      writer.close()

      const leak = new Database(live)
      try {
        const err = (() => {
          try {
            fs.renameSync(live, path.join(dir, 'db.bak'))
          } catch (e) {
            return e as NodeJS.ErrnoException
          }
        })()
        expect(['EBUSY', 'EPERM']).toContain(err?.code)
      } finally {
        leak.close()
      }
      // Closing the leak makes the very same rename succeed immediately.
      fs.renameSync(live, path.join(dir, 'db.bak'))
      expect(fs.existsSync(path.join(dir, 'db.bak'))).toBe(true)
    },
  )

  it('a stale -wal beside a swapped-in file replays over it', () => {
    const dir = tempDir()
    const live = path.join(dir, 'db.sqlite')
    const old = new Database(live)
    old.pragma('journal_mode = WAL')
    old.exec('create table old_table (id integer primary key)')
    // Captured while OPEN: the schema page is still in the WAL, uncheckpointed —
    // which is exactly the state a SIGKILLed host leaves behind.
    const staleWal = fs.readFileSync(`${live}-wal`)
    old.close()

    const replacement = path.join(dir, 'staged.sqlite')
    const fresh = new Database(replacement)
    fresh.exec('create table new_table (id integer primary key)')
    fresh.close()

    fs.renameSync(replacement, live)
    fs.writeFileSync(`${live}-wal`, staleWal)
    const after = new Database(live)
    const tables = (
      after.prepare("select name from sqlite_master where type='table'").all() as Array<{
        name: string
      }>
    ).map((r) => r.name)
    after.close()
    // The old database won. This is why `swap()` deletes the sidecars.
    expect(tables).toContain('old_table')
  })
})
