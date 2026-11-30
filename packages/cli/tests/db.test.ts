/**
 * `moumantai db prune --older-than-days <N>` against a real HTTP server (T7.10 / D6).
 *
 * The verb deletes a `.bak` — the pre-update copy of an app's database, and the
 * only thing standing between a bad update and lost data — so the confirmation
 * and the dry run that feeds it are the behaviour under test, not decoration.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import { runCli, recordingIo, EXIT_OK, EXIT_ERROR, EXIT_UNAVAILABLE } from '../src/index.ts'
import { startFakeAdmin, type FakeAdmin, type FakeRoutes } from './support/fake-admin.ts'

let admin: FakeAdmin | undefined

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

/** Rows the fake host holds, aged in days. */
interface Store {
  receipts: number[]
  backups: Array<{ ageDays: number; bytes: number }>
}

/** The prune slice of the fake host, applying the same cutoff the runtime does. */
function pruneRoutes(store: Store): FakeRoutes {
  return (req, send, fail) => {
    if (req.method !== 'POST' || req.url.pathname !== '/admin/db/prune') return false
    const body = (req.body ?? {}) as { olderThanDays?: number; dryRun?: boolean }
    const days = body.olderThanDays
    if (days === undefined) {
      fail(400, 'BAD_REQUEST', '"olderThanDays" is required')
      return true
    }
    if (!Number.isInteger(days) || days < 1) {
      fail(400, 'INVALID_PRUNE_AGE', `"olderThanDays" must be a positive whole number, got ${days}`)
      return true
    }
    const staleReceipts = store.receipts.filter((age) => age >= days)
    const staleBackups = store.backups.filter((b) => b.ageDays >= days)
    if (body.dryRun !== true) {
      store.receipts = store.receipts.filter((age) => age < days)
      store.backups = store.backups.filter((b) => b.ageDays < days)
    }
    send(200, {
      receipts: staleReceipts.length,
      backups: staleBackups.length,
      bytes: staleBackups.reduce((total, b) => total + b.bytes, 0),
    })
    return true
  }
}

async function boot(store: Store): Promise<string> {
  admin = await startFakeAdmin({}, { routes: pruneRoutes(store) })
  const home = tempHome()
  admin.publish(home)
  return home
}

function store(): Store {
  return {
    receipts: [30, 1],
    backups: [
      { ageDays: 30, bytes: 1_048_576 },
      { ageDays: 1, bytes: 10 },
    ],
  }
}

describe('db prune', () => {
  it('previews with a dry run, names what goes, and prunes on "y"', async () => {
    const state = store()
    const home = await boot(state)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: ['y'] })

    expect(await runCli(['db', 'prune', '--older-than-days', '7'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('Delete everything older than 7 day(s)')
    expect(io.text()).toContain('1 command receipt(s)')
    expect(io.text()).toContain('1 database backup(s) (1.0 MB)')
    expect(io.text()).toContain('Pruned 1 receipt(s) and 1 backup(s) (1.0 MB).')
    expect(state.receipts).toEqual([1])
    expect(state.backups).toEqual([{ ageDays: 1, bytes: 10 }])

    const posts = admin!.seen.filter((r) => r.url === '/admin/db/prune')
    expect(posts).toHaveLength(2)
    expect(posts[0]?.body).toEqual({ olderThanDays: 7, dryRun: true })
    expect(posts[1]?.body).toEqual({ olderThanDays: 7, dryRun: false })
  })

  it('deletes nothing when the answer is not "y"', async () => {
    const state = store()
    const home = await boot(state)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: ['n'] })

    expect(await runCli(['db', 'prune', '--older-than-days', '7'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('Aborted.')
    expect(state.receipts).toEqual([30, 1])
    expect(admin!.seen.filter((r) => r.url === '/admin/db/prune')).toHaveLength(1)
  })

  it('--yes skips the question', async () => {
    const state = store()
    const home = await boot(state)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['db', 'prune', '--older-than-days', '7', '--yes'], io)).toBe(EXIT_OK)
    expect(io.text()).not.toContain('Continue?')
    expect(state.receipts).toEqual([1])
  })

  it('says so and asks nothing when there is nothing old enough', async () => {
    const state = store()
    const home = await boot(state)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['db', 'prune', '--older-than-days', '365'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('Nothing older than 365 day(s).')
    expect(state.receipts).toEqual([30, 1])
    expect(admin!.seen.filter((r) => r.url === '/admin/db/prune')).toHaveLength(1)
  })

  it('--json alone previews and DELETES NOTHING: it is not an answer to the question', async () => {
    const state = store()
    const home = await boot(state)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['db', 'prune', '--older-than-days', '7', '--json'], io)).toBe(EXIT_OK)
    expect(JSON.parse(io.text())).toEqual({
      receipts: 1,
      backups: 1,
      bytes: 1_048_576,
      olderThanDays: 7,
      confirmed: false,
    })
    // A `.bak` is the only copy of a pre-update database; a script that forgot
    // `--yes` must not lose one.
    expect(state.receipts).toEqual([30, 1])
    expect(state.backups).toHaveLength(2)
    const posts = admin!.seen.filter((r) => r.url === '/admin/db/prune')
    expect(posts).toHaveLength(1)
    expect(posts[0]?.body).toEqual({ olderThanDays: 7, dryRun: true })
    // stdout is pure JSON — no prose the caller would have to strip.
    expect(io.stdout).toHaveLength(1)
  })

  it('--yes --json deletes and reports confirmed: true', async () => {
    const state = store()
    const home = await boot(state)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['db', 'prune', '--older-than-days', '7', '--json', '--yes'], io)).toBe(
      EXIT_OK,
    )
    expect(JSON.parse(io.text())).toEqual({
      receipts: 1,
      backups: 1,
      bytes: 1_048_576,
      olderThanDays: 7,
      confirmed: true,
    })
    expect(state.receipts).toEqual([1])
    expect(admin!.seen.filter((r) => r.url === '/admin/db/prune')).toHaveLength(2)
  })

  it('--json carries confirmed on the nothing-to-do path too', async () => {
    const home = await boot(store())
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['db', 'prune', '--older-than-days', '365', '--json'], io)).toBe(EXIT_OK)
    expect(JSON.parse(io.text())).toEqual({
      receipts: 0,
      backups: 0,
      bytes: 0,
      olderThanDays: 365,
      confirmed: false,
    })
  })

  it('refuses a missing, non-integer or non-positive age before it calls the host', async () => {
    const state = store()
    const home = await boot(state)

    for (const argv of [
      ['db', 'prune'],
      ['db', 'prune', '--older-than-days', '0'],
      ['db', 'prune', '--older-than-days', '2.5'],
      ['db', 'prune', '--older-than-days=-3'],
    ]) {
      const io = recordingIo({ env: { DSH_HOME: home } })
      expect(await runCli(argv, io)).toBe(EXIT_UNAVAILABLE)
    }
    expect(admin!.seen.filter((r) => r.url === '/admin/db/prune')).toHaveLength(0)
  })

  it('rejects an unknown subcommand and an empty one with the usage banner', async () => {
    const home = await boot(store())
    const bare = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['db'], bare)).toBe(EXIT_UNAVAILABLE)
    expect(bare.stderr.join('\n')).toContain('moumantai db prune --older-than-days')

    const wrong = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['db', 'purge', '--older-than-days', '7'], wrong)).toBe(EXIT_UNAVAILABLE)
    expect(wrong.stderr.join('\n')).toContain('unknown db subcommand "purge"')
  })

  it('passes a host failure through with exit 1', async () => {
    admin = await startFakeAdmin(
      {},
      {
        routes: (req, _send, fail) => {
          if (req.url.pathname !== '/admin/db/prune') return false
          fail(500, 'INTERNAL', 'the control domain is closed')
          return true
        },
      },
    )
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['db', 'prune', '--older-than-days', '7'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('INTERNAL')
  })
})
