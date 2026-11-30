/**
 * What the CLI does when things go wrong — the half a happy-path suite never
 * reaches, and the half a script actually depends on.
 *
 * Four failure shapes, each with its own contract:
 *
 *  - **`--json` on the error path.** A script that asked for JSON must get JSON
 *    on both outcomes. `moumantai app list --json | jq` worked until the host
 *    went down, at which point it fed `jq` a usage banner.
 *  - **`--profile` on an admin command.** There is exactly one host per
 *    `$DSH_HOME`; a flag that silently acted on a different profile than it
 *    named is worse than one that refuses.
 *  - **401 from the host.** A stale `admin.json` (the host restarted and minted
 *    a new token) must read as an authorization failure with the host's own
 *    code, not as "not running".
 *  - **A host that never answers.** The per-route deadline is what keeps a
 *    wedged host from hanging a terminal with no output and no exit code.
 */
import { createServer, type Server } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import {
  runCli,
  recordingIo,
  timeoutFor,
  AdminClient,
  AdminApiError,
  INSTALL_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  EXIT_ERROR,
  EXIT_UNAVAILABLE,
} from '../src/index.ts'
import { DEFAULT_INSTALL_TIMEOUT_MS } from '@moumantai/runtime'
import { appRecord, startFakeAdmin, type FakeAdmin } from './support/fake-admin.ts'

let admin: FakeAdmin | undefined
let raw: Server | undefined

/** Publish an `admin.json` pointing at an arbitrary url/token. */
function publish(home: string, url: string, token = 'f'.repeat(64)): void {
  mkdirSync(path.join(home, 'moumantai'), { recursive: true })
  writeFileSync(
    path.join(home, 'moumantai', 'admin.json'),
    JSON.stringify({ url, token, pid: process.pid, startedAt: new Date().toISOString() }),
    'utf8',
  )
}

afterEach(async () => {
  await admin?.close()
  admin = undefined
  if (raw !== undefined) await new Promise<void>((r) => raw?.close(() => r()))
  raw = undefined
  removeHomes()
})

/** The single JSON object a `--json` failure prints on stderr. */
function envelope(stderr: string[]): { code: string; message: string } {
  expect(stderr).toHaveLength(1)
  const parsed = JSON.parse(stderr[0] ?? '{}') as { error?: { code: string; message: string } }
  expect(parsed.error).toBeDefined()
  return parsed.error!
}

describe('--json on the error path (R4 m9)', () => {
  it('prints one { error: { code, message } } line and nothing else when the host is down', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'list', '--json'], io)).toBe(EXIT_UNAVAILABLE)
    const error = envelope(io.stderr)
    expect(error.code).toBe('HOST_NOT_RUNNING')
    expect(error.message).toContain('not running')
    // No banner, no parenthetical detail: exactly one parseable line.
    expect(io.stdout).toEqual([])
  })

  it('carries the host own code through, with the exit code unchanged', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'show', 'ghost', '--json'], io)).toBe(EXIT_ERROR)
    expect(envelope(io.stderr).code).toBe('APP_NOT_INSTALLED')
  })

  it('reports bad usage and an unknown command as JSON too', async () => {
    // A parse failure: it happens before any transport, so this is the one
    // usage error that is reachable with no host at all.
    const usage = recordingIo({ env: {} })
    expect(await runCli(['device', 'list', '--nope', '--json'], usage)).toBe(EXIT_UNAVAILABLE)
    expect(envelope(usage.stderr).code).toBe('USAGE')

    const unknown = recordingIo({ env: {} })
    expect(await runCli(['frobnicate', '--json'], unknown)).toBe(EXIT_UNAVAILABLE)
    expect(envelope(unknown.stderr).code).toBe('UNKNOWN_COMMAND')
  })

  it('answers an unknown subcommand as bad usage, before asking any host', async () => {
    // A typo with no host running used to read as "the host is not running".
    for (const command of ['app', 'device', 'registry']) {
      const io = recordingIo({ env: { DSH_HOME: tempHome() } })
      expect(await runCli([command, 'frobnicate', '--json'], io)).toBe(EXIT_UNAVAILABLE)
      const error = envelope(io.stderr)
      expect(error.code).toBe('USAGE')
      expect(error.message).toContain(`unknown ${command} subcommand "frobnicate"`)
    }
  })

  it('still prints the banner and the detail without --json', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'list'], io)).toBe(EXIT_UNAVAILABLE)
    const text = io.stderr.join('\n')
    expect(text).toContain('not running')
    expect(text).toContain('admin.json')
    expect(() => JSON.parse(io.stderr[0] ?? '')).toThrow()
  })
})

describe('--profile on an admin-backed command (R1 m11)', () => {
  it('refuses a profile the running host is not on, before doing anything', async () => {
    admin = await startFakeAdmin({ apps: [appRecord('notes')] })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'uninstall', 'notes', '--profile', 'staging'], io)).toBe(
      EXIT_UNAVAILABLE,
    )
    expect(io.stderr.join('\n')).toContain('does not match the running host')
    expect(io.stderr.join('\n')).toContain('"moumantai"')
    // And the app is still installed: the guard runs before the verb.
    expect(admin.state.apps.map((a) => a.appId)).toEqual(['notes'])
    expect(admin.seen.some((r) => r.method === 'DELETE')).toBe(false)
  })

  it('accepts the profile the host IS on', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'list', '--profile', 'moumantai'], io)).toBe(0)
  })

  it('asks the host nothing extra when --profile is absent', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'list'], io)).toBe(0)
    expect(admin.seen.filter((r) => r.url === '/admin/config')).toHaveLength(0)
  })
})

describe('401 from the host', () => {
  it('is an authorization failure with the host code, not "not running"', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    // A stale endpoint file: right port, token from the host's PREVIOUS start.
    publish(home, admin.url, '0'.repeat(64))
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'list'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('UNAUTHORIZED')
    expect(admin.seen.at(-1)?.authorized).toBe(false)
  })
})

describe('per-route request deadlines (R4 m9)', () => {
  it('gives install and update the long deadline and everything else one minute', () => {
    expect(timeoutFor('/admin/apps')).toBe(INSTALL_TIMEOUT_MS)
    expect(timeoutFor('/admin/apps/spend-tracker/update')).toBe(INSTALL_TIMEOUT_MS)
    expect(timeoutFor('/admin/apps/spend-tracker')).toBe(REQUEST_TIMEOUT_MS)
    expect(timeoutFor('/admin/devices')).toBe(REQUEST_TIMEOUT_MS)
    expect(timeoutFor('/healthz')).toBe(REQUEST_TIMEOUT_MS)
    expect(INSTALL_TIMEOUT_MS).toBeGreaterThan(REQUEST_TIMEOUT_MS)
  })

  it("waits longer than the host's own install deadline, and less than fetch's", () => {
    // The host's `dsh plugin add` deadline has to fire first, so its error —
    // naming the command and the timeout — is what the user reads. And Node's
    // `fetch` gives up on response headers at 300 s (undici `headersTimeout`),
    // so a longer client deadline would never be the one that fires.
    expect(INSTALL_TIMEOUT_MS).toBeGreaterThan(DEFAULT_INSTALL_TIMEOUT_MS)
    expect(INSTALL_TIMEOUT_MS).toBeLessThan(300_000)
  })

  it("reads fetch's own headers timeout as a timeout, not as a host that is down", async () => {
    const client = new AdminClient(
      { url: 'http://127.0.0.1:9', token: 'f'.repeat(64), pid: process.pid, startedAt: '' },
      () =>
        Promise.reject(
          new TypeError('fetch failed', {
            cause: Object.assign(new Error('Headers Timeout Error'), {
              code: 'UND_ERR_HEADERS_TIMEOUT',
            }),
          }),
        ),
    )
    await expect(client.installApp({ src: '/x' })).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
    })
    await expect(client.installApp({ src: '/x' })).rejects.toBeInstanceOf(AdminApiError)
  })

  it('gives up on a host that accepts the socket and never answers', async () => {
    // The wedged-host case: the connection succeeds, so nothing fails on its
    // own; without a deadline this call never returns.
    raw = createServer(() => {
      /* accept and hold the request open forever */
    })
    await new Promise<void>((resolve) => raw?.listen(0, '127.0.0.1', resolve))
    const address = raw.address()
    if (address === null || typeof address === 'string') throw new Error('no bind')

    const client = new AdminClient(
      {
        url: `http://127.0.0.1:${String(address.port)}`,
        token: 'f'.repeat(64),
        pid: process.pid,
        startedAt: '',
      },
      // The client's own signal is what has to abort this; the short timeout
      // here only keeps the test fast.
      (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(150) }),
    )

    await expect(client.listApps()).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' })
  })
})
