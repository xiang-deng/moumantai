/**
 * Per-app HTTP client handed to tools and refresh tasks as `ctx.http`.
 * Ported from v1 `server/src/server/framework/http-client.ts`; behaviour is
 * unchanged, the module is just plane-local now.
 *
 * Defaults: 10 s timeout, 3 retries with exponential backoff (250/500/1000 ms)
 * on 5xx + network errors. Per-host circuit breaker: 5 consecutive failures
 * trip the breaker for 60 s, after which one half-open probe is allowed.
 * Per-app token-bucket budget (`maxRequestsPerMinute`); overflow queues up to
 * 10 callers, then throws `BudgetExceededError`.
 *
 * Face resolvers must NOT use this — I/O belongs in tools and refresh tasks.
 */
import { MoumantaiRuntimeError } from '../errors.ts'
import type { HttpClient } from '@moumantai/app'

type HttpFetchOptions = NonNullable<Parameters<HttpClient['fetch']>[1]>

interface CreateHttpClientOptions {
  /** App id used for budget accounting and error attribution. */
  appId: string
  /** Per-minute request budget. Undefined = unbounded (development only). */
  maxRequestsPerMinute?: number
  /** Injected for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch
}

export class BudgetExceededError extends MoumantaiRuntimeError {
  readonly code = 'HTTP_BUDGET_EXCEEDED'
  constructor(
    readonly appId: string,
    readonly retryAfterSec: number,
  ) {
    super(`HTTP_BUDGET_EXCEEDED: app "${appId}"; retry after ${retryAfterSec}s`)
    this.name = 'BudgetExceededError'
  }
}

export class BreakerOpenError extends MoumantaiRuntimeError {
  readonly code = 'HTTP_BREAKER_OPEN'
  constructor(
    readonly host: string,
    readonly retryAfterSec: number,
  ) {
    super(`HTTP_BREAKER_OPEN: host "${host}"; retry after ${retryAfterSec}s`)
    this.name = 'BreakerOpenError'
  }
}

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_RETRIES = 3
const RETRY_BASE_MS = 250
const BREAKER_THRESHOLD = 5
const BREAKER_COOLDOWN_MS = 60_000
const QUEUE_BOUND = 10
const QUEUE_POLL_MS = 100

/** The release handed back when there was no half-open slot to take. */
const NO_PROBE = (): void => {}

interface BreakerState {
  consecutiveFailures: number
  openedAt: number | null
  /**
   * Identity of the half-open probe in flight, or `null` when the slot is free.
   *
   * A token rather than a boolean so the claim can be handed out as a LEASE: a
   * release closure only clears the slot it actually took, which makes both
   * "release twice" and "release a slot someone else now holds" no-ops. A bare
   * flag had no such guard, and every early return between the claim and the
   * settle stranded it — after which every later request for this host was
   * refused with `BreakerOpenError(host, 1)` for the life of the client.
   */
  probe: symbol | null
}

interface BudgetState {
  tokens: number
  lastRefillAt: number
  capacity: number
  queue: Array<() => void>
  drainTimer: ReturnType<typeof setInterval> | null
}

/** A per-app client plus the disposer that stops its drain timer. */
export interface HttpClientHandle {
  client: HttpClient
  dispose(): void
}

/** Construct a per-app HTTP client with isolated breaker + budget state. */
export function createHttpClient(opts: CreateHttpClientOptions): HttpClientHandle {
  const breakers = new Map<string, BreakerState>()
  const doFetch = opts.fetchImpl ?? fetch

  const budget: BudgetState | null =
    opts.maxRequestsPerMinute && opts.maxRequestsPerMinute > 0
      ? {
          tokens: opts.maxRequestsPerMinute,
          lastRefillAt: Date.now(),
          capacity: opts.maxRequestsPerMinute,
          queue: [],
          drainTimer: null,
        }
      : null

  function refillBudget(): void {
    if (!budget) return
    const now = Date.now()
    const elapsedMs = now - budget.lastRefillAt
    if (elapsedMs <= 0) return
    budget.tokens = Math.min(
      budget.capacity,
      budget.tokens + (elapsedMs / 60_000) * budget.capacity,
    )
    budget.lastRefillAt = now
  }

  function stopDrainTimer(): void {
    if (!budget || budget.drainTimer === null) return
    clearInterval(budget.drainTimer)
    budget.drainTimer = null
  }

  function ensureDrainTimer(): void {
    if (!budget || budget.drainTimer !== null) return
    budget.drainTimer = setInterval(() => {
      refillBudget()
      while (budget.queue.length > 0 && budget.tokens >= 1) {
        const next = budget.queue.shift()!
        budget.tokens -= 1
        next()
      }
      if (budget.queue.length === 0) stopDrainTimer()
    }, QUEUE_POLL_MS)
    budget.drainTimer.unref?.()
  }

  async function consumeBudgetToken(): Promise<void> {
    if (!budget) return
    refillBudget()
    if (budget.tokens >= 1) {
      budget.tokens -= 1
      return
    }
    if (budget.queue.length >= QUEUE_BOUND) {
      throw new BudgetExceededError(opts.appId, Math.ceil(60 / budget.capacity))
    }
    return new Promise<void>((resolve) => {
      budget.queue.push(resolve)
      ensureDrainTimer()
    })
  }

  function getBreaker(host: string): BreakerState {
    let b = breakers.get(host)
    if (!b) {
      b = { consecutiveFailures: 0, openedAt: null, probe: null }
      breakers.set(host, b)
    }
    return b
  }

  /**
   * Refuse outright while the breaker is open. No side effect, so it is safe to
   * call from anywhere — including BEFORE a budget token is spent, which is the
   * point: a purely local refusal must not cost the app a request from its
   * per-minute budget, and must not turn into a queued wait.
   */
  function assertBreakerClosed(host: string): void {
    const b = getBreaker(host)
    if (b.openedAt === null) return
    const sinceOpen = Date.now() - b.openedAt
    if (sinceOpen < BREAKER_COOLDOWN_MS) {
      throw new BreakerOpenError(host, Math.ceil((BREAKER_COOLDOWN_MS - sinceOpen) / 1000))
    }
  }

  /**
   * Take the host's single half-open probe slot for this call.
   *
   * Called LAST, after every check that can reject the request, so the window
   * between the claim and the `finally` that releases it contains nothing but
   * the request itself. The returned release is the only way the slot ever
   * comes back, and it is idempotent — {@link recordSuccess} and
   * {@link recordFailure} settle the probe as soon as its outcome is known, and
   * the release then finds a slot it no longer owns and leaves it alone.
   *
   * @returns a release to call from the caller's `finally`; a no-op when the
   *   breaker was closed and there was no slot to take.
   */
  function claimBreakerProbe(host: string): () => void {
    assertBreakerClosed(host)
    const b = getBreaker(host)
    if (b.openedAt === null) return NO_PROBE
    // Cooldown elapsed — exactly one probe at a time.
    if (b.probe !== null) throw new BreakerOpenError(host, 1)
    const token = Symbol('half-open probe')
    b.probe = token
    return () => {
      if (b.probe === token) b.probe = null
    }
  }

  function recordSuccess(host: string): void {
    const b = getBreaker(host)
    b.consecutiveFailures = 0
    b.openedAt = null
    b.probe = null
  }

  function recordFailure(host: string): void {
    const b = getBreaker(host)
    b.consecutiveFailures += 1
    if (b.probe !== null) {
      // Half-open probe failed — re-open with a fresh cooldown.
      b.probe = null
      b.openedAt = Date.now()
      return
    }
    if (b.consecutiveFailures >= BREAKER_THRESHOLD && b.openedAt === null) {
      b.openedAt = Date.now()
    }
  }

  const client: HttpClient = {
    async fetch(url: string, fetchOpts?: HttpFetchOptions): Promise<Response> {
      let host: string
      try {
        host = new URL(url).hostname
      } catch {
        throw new Error(`http-client: invalid URL: ${url}`)
      }

      // Admission order matters, and this is it:
      //   1. an open breaker refuses locally — cheapest, and spends nothing;
      //   2. the budget token is spent (or queued for);
      //   3. a caller that gave up while parked on the budget is let go;
      //   4. only THEN is the half-open probe slot claimed.
      // Every step that can return early now happens before the claim, so the
      // `try` below is the entire lifetime of the lease.
      assertBreakerClosed(host)
      await consumeBudgetToken()
      throwIfAborted(fetchOpts?.signal)
      const releaseProbe = claimBreakerProbe(host)

      try {
        return await attemptFetch(url, host, fetchOpts)
      } finally {
        // The one line that fixes the leak: whatever happened in there — a
        // rejection, a caller abort, an early `return` — the slot comes back.
        releaseProbe()
      }
    },
  }

  /** The retry loop, run under a half-open lease the caller owns. */
  async function attemptFetch(
    url: string,
    host: string,
    fetchOpts: HttpFetchOptions | undefined,
  ): Promise<Response> {
    const timeoutMs = fetchOpts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const retries = fetchOpts?.retries ?? DEFAULT_RETRIES

    let lastError: Error | undefined
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, RETRY_BASE_MS * 2 ** (attempt - 1)))
        // The previous attempt may have tripped the breaker. No claim here: a
        // retry is the continuation of a request that was already admitted, and
        // its probe (if it had one) was settled by the failure that sent us
        // round again.
        assertBreakerClosed(host)
      }

      const externalSignal = fetchOpts?.signal
      // Re-checked at the top of every attempt, not just at admission: the
      // caller can give up during a retry backoff too, and
      // `addEventListener('abort')` does not fire for a signal that is already
      // aborted, so the listener below covers neither that window nor the
      // budget wait — without this the request went out, and completed, against
      // a caller that had stopped waiting.
      throwIfAborted(externalSignal)

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
      const onExternalAbort = (): void => controller.abort(externalSignal?.reason)
      externalSignal?.addEventListener('abort', onExternalAbort)

      try {
        const init: RequestInit = { signal: controller.signal }
        if (fetchOpts?.method) init.method = fetchOpts.method
        if (fetchOpts?.headers) init.headers = fetchOpts.headers
        if (fetchOpts?.body !== undefined) init.body = fetchOpts.body as RequestInit['body']

        try {
          const res = await doFetch(url, init)
          if (res.status >= 500 && res.status < 600) {
            recordFailure(host)
            if (attempt < retries) {
              lastError = new Error(`HTTP ${res.status}`)
              continue
            }
            // Out of retries — hand the response back so the caller decides.
            return res
          }
          // 4xx is a client error, not a server failure — never trips the breaker.
          recordSuccess(host)
          return res
        } catch (err) {
          // A caller-signal abort is not a server failure — and no longer needs
          // to hand the probe slot back by hand: the lease's `finally` does it.
          if (externalSignal?.aborted) {
            throw err instanceof Error ? err : new Error(String(err))
          }
          recordFailure(host)
          lastError = err instanceof Error ? err : new Error(String(err))
          if (attempt < retries) continue
          throw lastError
        }
      } finally {
        clearTimeout(timer)
        externalSignal?.removeEventListener('abort', onExternalAbort)
      }
    }
    throw lastError ?? new Error('http-client: unreachable')
  }

  return {
    client,
    dispose() {
      stopDrainTimer()
      // Release anyone still parked on the budget so their fetch settles.
      if (budget) {
        const waiting = budget.queue.splice(0)
        for (const resume of waiting) resume()
      }
    },
  }
}

/**
 * Rethrow a caller's cancellation reason, the way `fetch` itself does.
 *
 * `signal.throwIfAborted()` exists on Node 18+, but is spelled out so the
 * thrown value is unambiguous at the call site: an `AbortSignal` aborted
 * without a reason carries a `DOMException`, and callers switch on it.
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error(`http-client: request aborted (${String(signal.reason)})`)
}
