/**
 * `ctx.http` — timeout, caller cancellation, and listener hygiene.
 *
 * `capabilities.test.ts` covers the breaker and the budget. What is untested
 * and easy to get wrong is the per-attempt `AbortSignal` plumbing: the client
 * makes its own controller per attempt, races a timeout timer against it, and
 * bridges the *caller's* signal onto it with an `abort` listener. The caller's
 * signal typically outlives one request — a refresh worker passes the same
 * `ctx.signal` to dozens of fetches — so every listener the client attaches
 * must come off when the request settles, on every exit path (resolved,
 * out-of-retries 5xx, thrown, cancelled). `AbortSignal` exposes no listener
 * count, so the caller's own signal is instrumented here: the client's
 * add/remove calls on it are the honest observable.
 */
import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHttpClient, type HttpClientHandle } from '../../src/capabilities/http-client.ts'

const handles: HttpClientHandle[] = []
const servers: http.Server[] = []

afterEach(async () => {
  for (const h of handles.splice(0)) h.dispose()
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

function makeClient(fetchImpl?: typeof fetch): HttpClientHandle {
  const handle = createHttpClient({ appId: 'notes', ...(fetchImpl ? { fetchImpl } : {}) })
  handles.push(handle)
  return handle
}

/**
 * A local server. `/fast` answers 200; `/hang` accepts the request and never
 * answers, which is what a real upstream timeout looks like.
 */
async function localServer(): Promise<string> {
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/fast')) {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    }
    // `/hang`: hold the socket open, write nothing.
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}`
}

/**
 * Count the `abort` listeners the client adds to and removes from a signal.
 * Own-property overrides delegating to the real methods — the signal still
 * behaves normally.
 */
function instrument(signal: AbortSignal): { added: number; removed: number } {
  const counts = { added: 0, removed: 0 }
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  Object.defineProperty(signal, 'addEventListener', {
    configurable: true,
    value: (type: string, ...rest: unknown[]) => {
      if (type === 'abort') counts.added += 1
      return (add as (...a: unknown[]) => void)(type, ...rest)
    },
  })
  Object.defineProperty(signal, 'removeEventListener', {
    configurable: true,
    value: (type: string, ...rest: unknown[]) => {
      if (type === 'abort') counts.removed += 1
      return (remove as (...a: unknown[]) => void)(type, ...rest)
    },
  })
  return counts
}

/** A fetch stub that hangs until the signal it is given aborts. */
function hangingFetch(onStart?: (signal: AbortSignal) => void): typeof fetch {
  return ((_url: string, init?: RequestInit) => {
    const signal = init?.signal as AbortSignal
    onStart?.(signal)
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
    })
  }) as unknown as typeof fetch
}

/** A fetch stub that resolves immediately, counting its calls. */
function okFetch(status = 200): { impl: typeof fetch; calls: number } {
  const state = { impl: null as unknown as typeof fetch, calls: 0 }
  state.impl = ((_url: string) => {
    state.calls += 1
    return Promise.resolve(new Response('ok', { status }))
  }) as unknown as typeof fetch
  return state as { impl: typeof fetch; calls: number }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// Timeout
// ---------------------------------------------------------------------------

describe('request timeout', () => {
  it('aborts a hung upstream and rejects with the timeout reason', async () => {
    const { client } = makeClient(hangingFetch())
    await expect(
      client.fetch('https://example.test/hang', { timeoutMs: 25, retries: 0 }),
    ).rejects.toThrowError('timeout')
  })

  it('fires against a real socket that never answers', async () => {
    const base = await localServer()
    const { client } = makeClient()
    await expect(client.fetch(`${base}/hang`, { timeoutMs: 100, retries: 0 })).rejects.toThrowError(
      'timeout',
    )
  })

  it('does not fire for a response that arrives in time', async () => {
    const base = await localServer()
    const { client } = makeClient()
    const res = await client.fetch(`${base}/fast`, { timeoutMs: 2_000, retries: 0 })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
  })

  it('clears the timer once the attempt settles, so a late abort never lands', async () => {
    // If `clearTimeout` in the `finally` were missing, this signal would flip
    // to aborted 25 ms after a response that already came back.
    const seen: AbortSignal[] = []
    const impl = ((_url: string, init?: RequestInit) => {
      seen.push(init!.signal as AbortSignal)
      return Promise.resolve(new Response('ok'))
    }) as unknown as typeof fetch

    const { client } = makeClient(impl)
    await client.fetch('https://example.test/fast', { timeoutMs: 25, retries: 0 })
    await sleep(80)

    expect(seen).toHaveLength(1)
    expect(seen[0]!.aborted).toBe(false)
  })

  it('gives each retry attempt its own fresh timeout', async () => {
    const seen: AbortSignal[] = []
    const impl = ((_url: string, init?: RequestInit) => {
      seen.push(init!.signal as AbortSignal)
      return Promise.resolve(new Response('boom', { status: 503 }))
    }) as unknown as typeof fetch

    const { client } = makeClient(impl)
    const res = await client.fetch('https://example.test/flaky', { timeoutMs: 500, retries: 1 })

    expect(res.status).toBe(503)
    expect(seen).toHaveLength(2)
    expect(new Set(seen).size).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// Caller cancellation
// ---------------------------------------------------------------------------

describe('caller AbortSignal', () => {
  it('cancels the in-flight request with the caller’s reason', async () => {
    let started: () => void = () => {}
    const startedP = new Promise<void>((r) => {
      started = r
    })
    const { client } = makeClient(hangingFetch(() => started()))

    const ac = new AbortController()
    const p = client.fetch('https://example.test/slow', {
      signal: ac.signal,
      timeoutMs: 5_000,
      retries: 0,
    })
    await startedP
    ac.abort(new Error('shutting down'))

    await expect(p).rejects.toThrowError('shutting down')
  })

  it('does not retry a cancelled request', async () => {
    let started: () => void = () => {}
    const startedP = new Promise<void>((r) => {
      started = r
    })
    let calls = 0
    const impl = ((url: string, init?: RequestInit) => {
      calls += 1
      return hangingFetch(() => started())(url, init as RequestInit)
    }) as unknown as typeof fetch

    const { client } = makeClient(impl)
    const ac = new AbortController()
    const p = client.fetch('https://example.test/slow', {
      signal: ac.signal,
      timeoutMs: 5_000,
      retries: 3,
    })
    await startedP
    ac.abort(new Error('cancelled'))

    await expect(p).rejects.toThrowError('cancelled')
    // Cancellation is the caller's decision, not a transient failure.
    expect(calls).toBe(1)
  })

  it('never trips the breaker — a cancelled request is not an outage', async () => {
    let started: () => void = () => {}
    const impl = ((url: string, init?: RequestInit) =>
      hangingFetch(() => started())(url, init as RequestInit)) as unknown as typeof fetch
    const { client } = makeClient(impl)

    // Six cancellations — one more than the breaker's five-failure threshold.
    for (let i = 0; i < 6; i++) {
      const startedP = new Promise<void>((r) => {
        started = r
      })
      const ac = new AbortController()
      const p = client.fetch('https://example.test/slow', {
        signal: ac.signal,
        timeoutMs: 5_000,
        retries: 0,
      })
      await startedP
      ac.abort(new Error(`cancel-${i}`))
      await expect(p).rejects.toThrowError(`cancel-${i}`)
    }

    // The host is still considered healthy: a fresh client for the same host
    // would be the only way past an open breaker, so reuse this one.
    const ok = okFetch()
    const { client: c2 } = makeClient(ok.impl)
    await expect(c2.fetch('https://example.test/fast', { retries: 0 })).resolves.toMatchObject({
      status: 200,
    })
    // And the original client — same breaker map — still accepts requests.
    let resolve2: () => void = () => {}
    const started2 = new Promise<void>((r) => {
      resolve2 = r
    })
    started = resolve2
    const pending = client.fetch('https://example.test/slow', { timeoutMs: 40, retries: 0 })
    await started2
    await expect(pending).rejects.toThrowError('timeout')
  })
})

// ---------------------------------------------------------------------------
// Listener hygiene — the leak this file exists for
// ---------------------------------------------------------------------------

describe('caller-signal listener hygiene', () => {
  it('leaves no listener behind after many successful requests on one signal', async () => {
    const ok = okFetch()
    const { client } = makeClient(ok.impl)
    const ac = new AbortController()
    const counts = instrument(ac.signal)

    const N = 25
    for (let i = 0; i < N; i++) {
      await client.fetch(`https://example.test/item/${i}`, { signal: ac.signal, retries: 0 })
    }

    expect(ok.calls).toBe(N)
    // One bridge listener per attempt, and every one of them taken off again.
    expect(counts.added).toBe(N)
    expect(counts.removed).toBe(counts.added)
    // The caller's signal is untouched — still usable after all of that.
    expect(ac.signal.aborted).toBe(false)
  })

  it('balances add/remove across retry attempts, not just per call', async () => {
    const five = okFetch(503)
    const { client } = makeClient(five.impl)
    const ac = new AbortController()
    const counts = instrument(ac.signal)

    const res = await client.fetch('https://example.test/flaky', {
      signal: ac.signal,
      retries: 1,
    })

    expect(res.status).toBe(503)
    expect(five.calls).toBe(2)
    expect(counts.added).toBe(2)
    expect(counts.removed).toBe(2)
  })

  it('removes the listener when the attempt throws', async () => {
    const impl = (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch
    const { client } = makeClient(impl)
    const ac = new AbortController()
    const counts = instrument(ac.signal)

    await expect(
      client.fetch('https://example.test/down', { signal: ac.signal, retries: 0 }),
    ).rejects.toThrowError('ECONNREFUSED')

    expect(counts.added).toBe(1)
    expect(counts.removed).toBe(1)
  })

  it('removes the listener when the timeout fires', async () => {
    const { client } = makeClient(hangingFetch())
    const ac = new AbortController()
    const counts = instrument(ac.signal)

    await expect(
      client.fetch('https://example.test/hang', {
        signal: ac.signal,
        timeoutMs: 25,
        retries: 0,
      }),
    ).rejects.toThrowError('timeout')

    expect(counts.added).toBe(1)
    expect(counts.removed).toBe(1)
  })

  it('removes the listener when the caller cancels', async () => {
    let started: () => void = () => {}
    const startedP = new Promise<void>((r) => {
      started = r
    })
    const { client } = makeClient(hangingFetch(() => started()))
    const ac = new AbortController()
    const counts = instrument(ac.signal)

    const p = client.fetch('https://example.test/slow', {
      signal: ac.signal,
      timeoutMs: 5_000,
      retries: 0,
    })
    await startedP
    ac.abort(new Error('cancelled'))
    await expect(p).rejects.toThrowError('cancelled')

    expect(counts.added).toBe(1)
    expect(counts.removed).toBe(1)
  })

  it('touches no signal at all when the caller passes none', async () => {
    // The optional-chained `externalSignal?.addEventListener` is the guard.
    const ok = okFetch()
    const { client } = makeClient(ok.impl)
    await expect(client.fetch('https://example.test/fast', { retries: 0 })).resolves.toMatchObject({
      status: 200,
    })
  })

  it('rejects an unparseable URL before touching the caller’s signal', async () => {
    const ok = okFetch()
    const { client } = makeClient(ok.impl)
    const ac = new AbortController()
    const counts = instrument(ac.signal)

    await expect(client.fetch('not-a-url', { signal: ac.signal })).rejects.toThrowError(
      'http-client: invalid URL: not-a-url',
    )
    expect(counts.added).toBe(0)
    expect(ok.calls).toBe(0)
  })
})

describe('an already-aborted caller signal', () => {
  it('cancels the request instead of running it to completion', async () => {
    // `addEventListener('abort')` never fires for a signal that is already
    // aborted, so before the pre-check this request went out and the caller's
    // cancellation was ignored entirely.
    const { client } = makeClient(async () => new Response('body'))
    const aborted = AbortSignal.abort(new Error('caller gave up'))
    await expect(client.fetch('https://x.test/a', { signal: aborted })).rejects.toThrow(
      'caller gave up',
    )
  })

  it('does not retry a request the caller had already abandoned', async () => {
    let calls = 0
    const { client } = makeClient(async () => {
      calls += 1
      return new Response('body')
    })
    const aborted = AbortSignal.abort(new Error('gone'))
    await expect(client.fetch('https://x.test/b', { signal: aborted, retries: 3 })).rejects.toThrow(
      'gone',
    )
    expect(calls).toBe(0)
  })
})
