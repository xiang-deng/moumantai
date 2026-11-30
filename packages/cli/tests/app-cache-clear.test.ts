/**
 * `moumantai app cache-clear <id>` against a real HTTP server (T7.10 / D6).
 *
 * Both halves of every case: what the user saw, and what the host was asked to
 * do. The confirmation is the point — a command that prints a count it never
 * asked the host for, or that clears after the user typed `n`, is the failure
 * this file exists to catch.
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

/** The maintenance slice of the fake host: one assets directory per app. */
function cacheRoutes(cached: Record<string, { files: number; bytes: number }>): FakeRoutes {
  return (req, send, fail) => {
    const match = /^\/admin\/apps\/([^/]+)\/cache-clear$/.exec(req.url.pathname)
    if (req.method !== 'POST' || match === null) return false
    const appId = decodeURIComponent(match[1] ?? '')
    const state = cached[appId]
    if (state === undefined) {
      fail(404, 'APP_NOT_INSTALLED', `no app "${appId}"`)
      return true
    }
    const answer = { files: state.files, bytes: state.bytes }
    if ((req.body as { dryRun?: boolean } | undefined)?.dryRun !== true) {
      cached[appId] = { files: 0, bytes: 0 }
    }
    send(200, answer)
    return true
  }
}

async function boot(cached: Record<string, { files: number; bytes: number }>): Promise<string> {
  admin = await startFakeAdmin({}, { routes: cacheRoutes(cached) })
  const home = tempHome()
  admin.publish(home)
  return home
}

describe('app cache-clear', () => {
  it('previews with a dry run, asks, and clears on "y"', async () => {
    const cached = { notes: { files: 3, bytes: 2048 } }
    const home = await boot(cached)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: ['y'] })

    expect(await runCli(['app', 'cache-clear', 'notes'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('Delete 3 cached file(s) (2.0 KB) for "notes"')
    expect(io.text()).toContain('Cleared 3 cached file(s)')
    expect(cached.notes).toEqual({ files: 0, bytes: 0 })

    const posts = admin!.seen.filter((r) => r.url === '/admin/apps/notes/cache-clear')
    expect(posts).toHaveLength(2)
    expect(posts[0]?.body).toEqual({ dryRun: true })
    expect(posts[1]?.body).toEqual({ dryRun: false })
    expect(posts.every((r) => r.authorized)).toBe(true)
  })

  it('clears nothing when the answer is not "y"', async () => {
    const cached = { notes: { files: 3, bytes: 2048 } }
    const home = await boot(cached)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: [''] })

    expect(await runCli(['app', 'cache-clear', 'notes'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('Aborted.')
    expect(cached.notes).toEqual({ files: 3, bytes: 2048 })
    // Only the dry run went out.
    expect(admin!.seen.filter((r) => r.url === '/admin/apps/notes/cache-clear')).toHaveLength(1)
  })

  it('--yes skips the question', async () => {
    const cached = { notes: { files: 1, bytes: 10 } }
    const home = await boot(cached)
    // No scripted answers: a prompt here would throw rather than hang.
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'cache-clear', 'notes', '--yes'], io)).toBe(EXIT_OK)
    expect(io.text()).not.toContain('Continue?')
    expect(cached.notes).toEqual({ files: 0, bytes: 0 })
  })

  it('says so and asks nothing when the cache is already empty', async () => {
    const cached = { notes: { files: 0, bytes: 0 } }
    const home = await boot(cached)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'cache-clear', 'notes'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('Nothing cached for "notes".')
    expect(admin!.seen.filter((r) => r.url === '/admin/apps/notes/cache-clear')).toHaveLength(1)
  })

  it('--json alone previews and DELETES NOTHING: it is not an answer to the question', async () => {
    const cached = { notes: { files: 2, bytes: 4096 } }
    const home = await boot(cached)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'cache-clear', 'notes', '--json'], io)).toBe(EXIT_OK)
    expect(JSON.parse(io.text())).toEqual({ files: 2, bytes: 4096, confirmed: false })
    // Untouched: a script that forgot `--yes` must not lose the cache anyway.
    expect(cached.notes).toEqual({ files: 2, bytes: 4096 })
    const posts = admin!.seen.filter((r) => r.url === '/admin/apps/notes/cache-clear')
    expect(posts).toHaveLength(1)
    expect(posts[0]?.body).toEqual({ dryRun: true })
    // stdout is pure JSON — no prose the caller would have to strip.
    expect(io.stdout).toHaveLength(1)
  })

  it('--yes --json deletes and reports confirmed: true', async () => {
    const cached = { notes: { files: 2, bytes: 4096 } }
    const home = await boot(cached)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'cache-clear', 'notes', '--json', '--yes'], io)).toBe(EXIT_OK)
    expect(JSON.parse(io.text())).toEqual({ files: 2, bytes: 4096, confirmed: true })
    expect(cached.notes).toEqual({ files: 0, bytes: 0 })
    expect(admin!.seen.filter((r) => r.url === '/admin/apps/notes/cache-clear')).toHaveLength(2)
  })

  it('--json carries confirmed on the nothing-to-do path too', async () => {
    const home = await boot({ notes: { files: 0, bytes: 0 } })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'cache-clear', 'notes', '--json'], io)).toBe(EXIT_OK)
    expect(JSON.parse(io.text())).toEqual({ files: 0, bytes: 0, confirmed: false })
  })

  it('passes the host’s APP_NOT_INSTALLED through with exit 1', async () => {
    const home = await boot({})
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'cache-clear', 'ghost'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('APP_NOT_INSTALLED')
  })

  it('refuses to run without an app id', async () => {
    const home = await boot({ notes: { files: 1, bytes: 1 } })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'cache-clear'], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain('missing <app-id>')
  })
})
