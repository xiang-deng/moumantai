import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { buildFacades, credentialName, resolveSecrets } from '../src/capabilities/index.ts'
import { createHttpClient } from '../src/capabilities/http-client.ts'
import { mountPlane, type TestPlane } from './support/plane.ts'
import * as AppRow from '../src/app/row.ts'
import { rowConfig, writeArtifact } from './support/artifact.ts'

let plane: TestPlane | undefined
const temps: string[] = []

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function facades(grants: string[], fetchImpl?: typeof fetch) {
  return buildFacades({
    appId: 'notes',
    grants,
    kvDomain: undefined,
    kvSchema: undefined,
    assetsRoot: path.join(process.cwd(), 'never-written'),
    ...(fetchImpl ? { fetchImpl } : {}),
  })
}

describe('capability grants', () => {
  it('an ungranted http fetch throws CAPABILITY_DENIED, not undefined', () => {
    const caps = facades([])
    expect(caps.has('http')).toBe(false)
    expect(() => caps.http.fetch('https://example.test/')).toThrowError(
      expect.objectContaining({ code: 'CAPABILITY_DENIED', capability: 'http' }),
    )
  })

  it('an ungranted assets cache rejects with CAPABILITY_DENIED', async () => {
    const caps = facades(['http'])
    await expect(caps.cacheAsset('https://example.test/logo.png')).rejects.toMatchObject({
      code: 'CAPABILITY_DENIED',
      capability: 'assets',
    })
  })

  it('assets without http reports the missing prerequisite', async () => {
    const caps = facades(['assets'])
    await expect(caps.cacheAsset('https://example.test/logo.png')).rejects.toMatchObject({
      capability: 'http',
    })
  })

  it('an ungranted secret read throws CAPABILITY_DENIED', () => {
    const caps = facades([])
    expect(() => caps.secrets.get('API_KEY')).toThrowError(
      expect.objectContaining({ code: 'CAPABILITY_DENIED', capability: 'credentials' }),
    )
  })

  it('a granted but unconfigured secret names the env var it wanted', () => {
    const caps = facades(['credentials'])
    expect(() => caps.secrets.get('API_KEY')).toThrowError(
      expect.objectContaining({
        code: 'CREDENTIAL_NOT_CONFIGURED',
        envName: 'MOUMANTAI_NOTES_API_KEY',
      }),
    )
    expect(credentialName('spend-tracker', 'API_KEY')).toBe('MOUMANTAI_SPEND_TRACKER_API_KEY')
  })
})

describe('http client', () => {
  it('opens the breaker after five consecutive failures and then refuses', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const { client, dispose } = createHttpClient({ appId: 'notes', fetchImpl })

    for (let i = 0; i < 5; i += 1) {
      await expect(client.fetch('https://upstream.test/data', { retries: 0 })).rejects.toThrow(
        /ECONNREFUSED/,
      )
    }
    expect(fetchImpl).toHaveBeenCalledTimes(5)

    await expect(client.fetch('https://upstream.test/data', { retries: 0 })).rejects.toMatchObject({
      code: 'HTTP_BREAKER_OPEN',
      host: 'upstream.test',
    })
    // The refusal is local: the sixth call never reached the network.
    expect(fetchImpl).toHaveBeenCalledTimes(5)
    dispose()
  })

  it('keeps the breaker per host', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('bad.test')) throw new Error('ECONNREFUSED')
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch
    const { client, dispose } = createHttpClient({ appId: 'notes', fetchImpl })

    for (let i = 0; i < 5; i += 1) {
      await expect(client.fetch('https://bad.test/x', { retries: 0 })).rejects.toThrow()
    }
    await expect(client.fetch('https://bad.test/x', { retries: 0 })).rejects.toMatchObject({
      code: 'HTTP_BREAKER_OPEN',
    })
    const good = await client.fetch('https://good.test/x', { retries: 0 })
    expect(good.status).toBe(200)
    dispose()
  })

  it('does not trip the breaker on 4xx — a client error is not an outage', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('nope', { status: 404 }),
    ) as unknown as typeof fetch
    const { client, dispose } = createHttpClient({ appId: 'notes', fetchImpl })
    for (let i = 0; i < 8; i += 1) {
      const res = await client.fetch('https://upstream.test/x', { retries: 0 })
      expect(res.status).toBe(404)
    }
    dispose()
  })

  it('retries a 5xx and returns the last response when retries run out', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('boom', { status: 503 }),
    ) as unknown as typeof fetch
    const { client, dispose } = createHttpClient({ appId: 'notes', fetchImpl })
    const res = await client.fetch('https://upstream.test/x', { retries: 2 })
    expect(res.status).toBe(503)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    dispose()
  })

  it('throws a typed budget error once the queue is full', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok')) as unknown as typeof fetch
    // One token per minute: the first call spends it, ten queue, the twelfth
    // overflows.
    const { client, dispose } = createHttpClient({
      appId: 'notes',
      maxRequestsPerMinute: 1,
      fetchImpl,
    })
    await client.fetch('https://upstream.test/1', { retries: 0 })
    const queued = Array.from({ length: 10 }, (_, i) =>
      client.fetch(`https://upstream.test/q${String(i)}`, { retries: 0 }).catch(() => undefined),
    )
    await expect(client.fetch('https://upstream.test/over', { retries: 0 })).rejects.toMatchObject({
      code: 'HTTP_BUDGET_EXCEEDED',
      appId: 'notes',
    })
    dispose()
    await Promise.all(queued)
  })
})

/**
 * The half-open probe — the one state the breaker had no coverage of at all.
 *
 * Reaching it means waiting out a 60 s cooldown, so these tests fake `Date` and
 * nothing else: the client's own timeout and backoff timers stay real, and only
 * the breaker's sense of elapsed time is under the test's control.
 */
describe('http client half-open probe', () => {
  const UPSTREAM = 'https://upstream.test/data'

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** Jump `Date.now()` past the 60 s cooldown. Fires no timers — there are none. */
  function elapseCooldown(): void {
    vi.setSystemTime(Date.now() + 61_000)
  }

  /** Five straight failures: the threshold that opens the breaker. */
  async function trip(client: ReturnType<typeof createHttpClient>['client']): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
      await expect(client.fetch(UPSTREAM, { retries: 0 })).rejects.toThrow(/ECONNREFUSED/)
    }
  }

  it('admits exactly one probe, and lets its outcome decide the breaker', async () => {
    let reached!: () => void
    const probeDispatched = new Promise<void>((r) => {
      reached = r
    })
    let releaseProbe!: () => void
    const probeGate = new Promise<void>((r) => {
      releaseProbe = r
    })
    let mode: 'down' | 'gated' | 'up' = 'down'

    const fetchImpl = vi.fn(async () => {
      if (mode === 'gated') {
        reached()
        await probeGate
      }
      if (mode === 'up') return new Response('ok', { status: 200 })
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const { client, dispose } = createHttpClient({ appId: 'notes', fetchImpl })

    await trip(client)
    // Inside the cooldown nothing probes at all, and the refusal says how long.
    await expect(client.fetch(UPSTREAM, { retries: 0 })).rejects.toMatchObject({
      code: 'HTTP_BREAKER_OPEN',
      host: 'upstream.test',
      retryAfterSec: 60,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(5)

    elapseCooldown()
    mode = 'gated'
    const probe = client.fetch(UPSTREAM, { retries: 0 })
    await probeDispatched

    // One at a time: a second caller arriving while the probe is out is turned
    // away, and told to come back in a second rather than in a minute.
    await expect(client.fetch(UPSTREAM, { retries: 0 })).rejects.toMatchObject({
      code: 'HTTP_BREAKER_OPEN',
      retryAfterSec: 1,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(6)

    releaseProbe()
    await expect(probe).rejects.toThrow(/ECONNREFUSED/)

    // A failed probe re-opens on a FRESH cooldown — otherwise the first probe
    // would be followed by an unbounded stream of them.
    await expect(client.fetch(UPSTREAM, { retries: 0 })).rejects.toMatchObject({
      code: 'HTTP_BREAKER_OPEN',
      retryAfterSec: 60,
    })

    // …and a probe that succeeds puts the host back in service for everyone.
    elapseCooldown()
    mode = 'up'
    expect((await client.fetch(UPSTREAM, { retries: 0 })).status).toBe(200)
    expect((await client.fetch(UPSTREAM, { retries: 0 })).status).toBe(200)
    dispose()
  })

  it('gives the slot back whether the caller cancels before or during the request', async () => {
    // The slot used to be a flag set on the way in and cleared only by a
    // success or a failure. A call that returned in between — cancelled, or
    // refused by the budget — left it set, and every later request for this
    // host was answered `BreakerOpenError(host, 1)` for the life of the client,
    // whatever the host was actually doing. It is a lease now: taken last, once
    // nothing can still reject the request, and released in a `finally`.
    let reached!: () => void
    const inFlight = new Promise<void>((r) => {
      reached = r
    })
    let mode: 'down' | 'hang' | 'up' = 'down'
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      if (mode === 'hang') {
        reached()
        // Settle only when the client's own controller aborts, as a real
        // `fetch` does.
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      if (mode === 'up') return new Response('ok', { status: 200 })
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const { client, dispose } = createHttpClient({ appId: 'notes', fetchImpl })

    await trip(client)
    elapseCooldown()

    // (a) The caller had already given up before the probe was dispatched.
    const gone = AbortSignal.abort(new Error('the device navigated away'))
    await expect(client.fetch(UPSTREAM, { retries: 0, signal: gone })).rejects.toThrow(
      /navigated away/,
    )
    expect(fetchImpl).toHaveBeenCalledTimes(5)

    // (b) The caller gave up while the probe was out on the wire.
    mode = 'hang'
    const controller = new AbortController()
    const abandoned = client.fetch(UPSTREAM, { retries: 0, signal: controller.signal })
    // Race rather than plain-await: if (a) had stranded the slot this call is
    // refused instead of dispatched, and `inFlight` would never settle at all.
    await Promise.race([inFlight, abandoned.catch(() => undefined)])
    expect(fetchImpl).toHaveBeenCalledTimes(6)
    controller.abort(new Error('the view closed'))
    await expect(abandoned).rejects.toThrow()

    // Neither cancellation stranded the slot: the host is still probeable, and
    // one good answer puts it back in service.
    mode = 'up'
    expect((await client.fetch(UPSTREAM, { retries: 0 })).status).toBe(200)
    expect(fetchImpl).toHaveBeenCalledTimes(7)
    dispose()
  })

  it('refuses an open breaker before it spends a budget token', async () => {
    // The gate runs ahead of the budget on purpose. Reversed, a host that is
    // merely unreachable would drain the app's per-minute allowance into purely
    // local refusals — and once the allowance ran out the caller would park in
    // the budget queue waiting for a request nobody was ever going to make.
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    // Exactly enough budget to trip the breaker and not one token more.
    const { client, dispose } = createHttpClient({
      appId: 'notes',
      maxRequestsPerMinute: 5,
      fetchImpl,
    })

    await trip(client)
    await expect(client.fetch(UPSTREAM, { retries: 0 })).rejects.toMatchObject({
      code: 'HTTP_BREAKER_OPEN',
    })
    dispose()
  })
})

class OneShotCredentials extends Service {
  calls = 0
  constructor(
    ctx: Context,
    private values: Record<string, string>,
  ) {
    super(ctx, 'credentials')
  }

  async resolve(ref: string): Promise<{ value: string; source: string } | undefined> {
    this.calls += 1
    const value = this.values[String(ref)]
    return value === undefined ? undefined : { value, source: 'test' }
  }
}

describe('secrets', () => {
  it('resolves each declared secret exactly once, at activation', async () => {
    const ctx = new Context()
    const creds = new OneShotCredentials(ctx, {
      MOUMANTAI_NOTES_API_KEY: 'sk-test',
      MOUMANTAI_NOTES_WEBHOOK: 'https://hook.test',
    })

    const resolved = await resolveSecrets(ctx, 'notes', ['API_KEY', 'WEBHOOK'], ['credentials'])
    expect(creds.calls).toBe(2)

    const caps = buildFacades({
      appId: 'notes',
      grants: ['credentials'],
      kvDomain: undefined,
      kvSchema: undefined,
      assetsRoot: '',
      secrets: resolved,
    })
    // Reads are synchronous by contract and never touch the provider again.
    expect(caps.secrets.get('API_KEY')).toBe('sk-test')
    expect(caps.secrets.get('API_KEY')).toBe('sk-test')
    expect(caps.secrets.get('WEBHOOK')).toBe('https://hook.test')
    expect(creds.calls).toBe(2)
    expect(caps.secrets.names).toEqual(['API_KEY', 'WEBHOOK'])
  })

  it('an app declaring secrets without the grant fails to activate', async () => {
    plane = await mountPlane()
    const { url, hash } = writeArtifact(plane.buildsRoot, {
      tag: 'secrets',
      spec: `{ tools: [], faces: [], secrets: ['API_KEY'] }`,
    })
    await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'sneaky', artifact: url, artifactHash: hash }),
    )

    await expect(plane.ctx.mmtActivator.lease('sneaky', 'view')).rejects.toThrow(
      /APP_ACTIVATION_FAILED: sneaky.*CAPABILITY_DENIED: credentials/,
    )
  })

  it('a granted app activates with its secrets already resolved', async () => {
    plane = await mountPlane({ secrets: { MOUMANTAI_VAULT_API_KEY: 'sk-live' } })
    const { url, hash } = writeArtifact(plane.buildsRoot, {
      tag: 'vault',
      spec: `{ tools: [], faces: [], secrets: ['API_KEY'] }`,
    })
    await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'vault', artifact: url, artifactHash: hash, grants: ['credentials'] }),
    )

    const lease = await plane.ctx.mmtActivator.lease('vault', 'view')
    expect(lease.app.capabilities.secrets.get('API_KEY')).toBe('sk-live')
    lease.release()
  })
})
