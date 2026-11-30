import { canonicalKey } from '@moumantai/app-tools'
import { createInflight } from '../app/inflight.ts'
import type { RefreshContext, RefreshResult, StalenessRecord } from '@moumantai/app'

const INTERVAL = { s: 1000, m: 60_000, h: 3_600_000 } as const

/**
 * Floor for any armed delay.
 *
 * `'0s'` is a legal cadence as far as the grammar is concerned, and it parsed
 * to 0 ms: the rearm at the end of a tick then fired in the same macrotask,
 * which is not a fast refresh but a busy loop that starves everything else on
 * the event loop and burns an app's upstream budget in seconds. `nextRun` runs
 * through here too, so an app returning `{ nextRun: '0s' }` — app-controlled
 * input the host cannot validate up front — is caught by the same floor. One
 * second is the smallest interval the grammar can even express, so clamping to
 * it cannot surprise an author who wrote a cadence that means anything.
 */
const MIN_INTERVAL_MS = 1_000

/**
 * `'5s' | '2m' | '1h'` → milliseconds. Anything else falls back to a minute,
 * and anything below {@link MIN_INTERVAL_MS} is raised to it.
 */
export function parseEvery(every: string): number {
  const m = /^(\d+)(s|m|h)$/.exec(every)
  if (!m) return 60_000
  return Math.max(MIN_INTERVAL_MS, Number(m[1]) * INTERVAL[m[2] as keyof typeof INTERVAL])
}

/**
 * Stable identity for a params bag — key order must not create a new worker.
 *
 * `canonicalKey` from `@moumantai/app-tools`, which sorts DEEP. The local
 * top-level sort it replaces made `{ filter: { a: 1, b: 2 } }` and
 * `{ filter: { b: 2, a: 1 } }` two identities, so two devices viewing the same
 * face with the same nested filter each spawned their own upstream-fetching
 * worker.
 */
export function paramsKeyOf(params: Record<string, unknown>): string {
  return canonicalKey(params)
}

/** One unit of scheduled work: an app-level task or a face-bound worker. */
export interface RefreshWorkerSpec {
  /** `<taskId>` for app-level, `<faceId>:<paramsKey>` for face-bound. */
  id: string
  every: string
  warmup: boolean
  mountedOnly: boolean
  /** Set for face-bound workers. */
  faceId?: string
  params?: Record<string, unknown>
  run(ctx: RefreshContext): Promise<RefreshResult | void>
  /**
   * The app's I/O bundle, built fresh per run so a worker never captures a
   * database handle a generation swap has since closed. `signal` and `params`
   * are the scheduler's to add: the first is per RUN, the second per WORKER.
   */
  context(): Omit<RefreshContext, 'signal' | 'params'>
}

export interface RefreshSchedulerDeps {
  /** `ctx.timeout` — a fiber-owned timer that cancels with the plugin. */
  schedule(callback: () => void, delayMs: number): () => void
  /** Mounted-set gate consulted on every scheduled tick. */
  shouldTick(spec: RefreshWorkerSpec): boolean
  /** Fired after every successful run so faces re-resolve once. */
  onComplete(spec: RefreshWorkerSpec): void
  /** Blocks eviction for the duration of a run. */
  hold?(): () => void
  /**
   * `ActiveApp.track` — keeps the run's promise alive across a teardown, so the
   * app's sqlite handle closes AFTER a mid-write run settles. `hold` stops the
   * activator from evicting; this stops the data plane from closing under it.
   */
  track?<T>(promise: Promise<T>): Promise<T>
}

interface WorkerState {
  spec: RefreshWorkerSpec
  cancel: (() => void) | null
  inflight: Promise<void> | null
  /** Aborted when the worker is removed mid-run. `null` between runs. */
  running: AbortController | null
  fetchedAt: number | null
  consecutiveFailures: number
  lastError: string | null
  /** Adaptive-cadence override from the last SUCCESSFUL run. */
  nextRun: string | undefined
  /**
   * `RefreshResult.fingerprint` from the last run that reported one. Two runs
   * in a row with the same value mean the upstream data did not change, which
   * is what lets {@link RefreshScheduler} skip the completion callback.
   */
  lastFingerprint: string | null
}

const FAILING_AFTER = 3

/**
 * Cadence for one app's refresh work.
 *
 * Four rules, all inherited from v1 and all about not spending upstream
 * budget on nobody's behalf:
 *
 * - **Warmup** runs a task once when the app activates, mounted or not, so a
 *   freshly installed app is not empty the first time it is opened.
 * - **Mounted gating** skips a scheduled tick when no device is looking.
 * - **Adaptive cadence**: a run may return `{ nextRun }` to override the next
 *   delay. Only on success — a failing task stays on `every` rather than
 *   hot-looping.
 * - **In-flight dedup**: a manual `invoke()` during a scheduled run joins it.
 * - **Fingerprint short-circuit**: a run may report a `fingerprint` of what it
 *   fetched, and an identical one two runs running skips `onComplete` — the
 *   rows were written either way, but nobody re-resolves or re-renders for data
 *   that did not change.
 */
export class RefreshScheduler {
  private workers = new Map<string, WorkerState>()
  private started = false
  /**
   * Every run currently in flight, INCLUDING runs of workers already removed.
   *
   * `remove()` promises that an aborted run is still waited on by `drain()`,
   * and per-worker bookkeeping could not keep that promise: the state it lived
   * on had just been deleted from {@link workers}, so `drain()` iterating the
   * map could not see it. The set is the app's own `track`/`settle` primitive
   * (`app/inflight.ts`) applied one level up — the scheduler's teardown has the
   * same shape as the data plane's, and for the same reason.
   */
  private readonly inflight = createInflight()

  constructor(private readonly deps: RefreshSchedulerDeps) {}

  get size(): number {
    return this.workers.size
  }

  has(id: string): boolean {
    return this.workers.has(id)
  }

  ids(): string[] {
    return [...this.workers.keys()]
  }

  /** Add a worker; a duplicate id is ignored so reconciles are idempotent. */
  add(spec: RefreshWorkerSpec): void {
    if (this.workers.has(spec.id)) return
    const state: WorkerState = {
      spec,
      cancel: null,
      inflight: null,
      running: null,
      fetchedAt: null,
      consecutiveFailures: 0,
      lastError: null,
      nextRun: undefined,
      lastFingerprint: null,
    }
    this.workers.set(spec.id, state)
    if (this.started) this.launch(state)
  }

  /**
   * Stop and forget one worker, and abort a run it has in flight.
   *
   * A worker is only removed because nobody wants its result any more — the
   * last device viewing that `(face, params)` navigated away. `stop()` is the
   * opposite case (the app is settling) and deliberately lets in-flight writes
   * finish; here the fetch is waste, so the run is cancelled through
   * `RefreshContext.signal`. Abort is cooperative: a task that ignores the
   * signal still completes, and `drain()` still waits for it.
   */
  remove(id: string): void {
    const state = this.workers.get(id)
    if (!state) return
    state.cancel?.()
    state.cancel = null
    state.running?.abort()
    this.workers.delete(id)
  }

  start(): void {
    if (this.started) return
    this.started = true
    for (const state of this.workers.values()) this.launch(state)
  }

  /** Cancel future ticks. In-flight runs are left to finish their writes. */
  stop(): void {
    this.started = false
    for (const state of this.workers.values()) {
      state.cancel?.()
      state.cancel = null
    }
  }

  /** Stop, then wait for everything already running, removed workers included. */
  async drain(): Promise<void> {
    this.stop()
    await this.inflight.settle()
  }

  /** Run now, joining an in-flight run rather than starting a second one. */
  invoke(id: string): Promise<void> {
    const state = this.workers.get(id)
    if (!state) return Promise.resolve()
    if (state.inflight) return state.inflight
    // Two trackers, two questions. `state.inflight` answers "is THIS worker
    // already running?", so a second `invoke` joins instead of double-fetching,
    // and it is cleared the moment the run settles. `this.inflight` answers
    // "is anything at all still running?", which is what teardown needs and
    // what survives the worker being removed mid-run.
    const run = this.inflight.track(this.runOnce(state)).finally(() => {
      state.inflight = null
    })
    state.inflight = run
    return run
  }

  getStaleness(id: string): StalenessRecord | null {
    const state = this.workers.get(id)
    if (!state) return null
    return {
      fetchedAt: state.fetchedAt,
      isFailing: state.consecutiveFailures >= FAILING_AFTER,
      lastError: state.lastError,
      refresh: () => this.invoke(id),
    }
  }

  private launch(state: WorkerState): void {
    if (state.spec.warmup) {
      void this.invoke(state.spec.id).then(() => this.arm(state, parseEvery(state.spec.every)))
      return
    }
    this.arm(state, parseEvery(state.spec.every))
  }

  private arm(state: WorkerState, delayMs: number): void {
    // Identity, not name. A worker is replaced under the SAME id every time a
    // device changes a face param — `remove()` then `add()` on `<faceId>:<key>`
    // — and the outgoing `WorkerState` may still be inside `tick`, whose
    // `finally` arms the next timer. Asking `workers.has(id)` there answered
    // "yes" about the REPLACEMENT and armed a timer on the dead state: a second
    // timer for the same id (doubled cadence), owned by a state no longer in
    // the map, so `stop()` could not reach it and a tick fired seconds after
    // `drain()` had closed the app's database. `runOnce` already guards
    // `state.running` by identity for exactly this reason.
    if (!this.started || this.workers.get(state.spec.id) !== state) return
    state.cancel?.()
    state.cancel = this.deps.schedule(() => {
      state.cancel = null
      void this.tick(state)
    }, delayMs)
  }

  private async tick(state: WorkerState): Promise<void> {
    if (!this.deps.shouldTick(state.spec)) {
      // A face-bound worker whose mount is gone will be reconciled away; an
      // app-level task stays armed at its default cadence.
      if (!state.spec.faceId) this.arm(state, parseEvery(state.spec.every))
      return
    }
    try {
      await this.invoke(state.spec.id)
    } finally {
      this.arm(state, parseEvery(state.nextRun ?? state.spec.every))
    }
  }

  private async runOnce(state: WorkerState): Promise<void> {
    const release = this.deps.hold?.()
    const running = new AbortController()
    state.running = running
    try {
      const run = state.spec.run({
        ...state.spec.context(),
        ...(state.spec.params ? { params: state.spec.params } : {}),
        signal: running.signal,
      })
      const result = await (this.deps.track?.(run) ?? run)
      state.consecutiveFailures = 0
      state.lastError = null
      state.fetchedAt = Date.now()
      state.nextRun =
        result && typeof result === 'object' && result.nextRun ? result.nextRun : undefined
      // Fingerprint short-circuit: two runs reporting the same fingerprint mean
      // nothing a face can render has changed, so re-resolving every mounted
      // face and broadcasting the identical result is pure waste. The write
      // already happened; only the notification is skipped. A task that reports
      // no fingerprint notifies every time, and a FAILED run never reaches here
      // at all, so staleness UI still hears about it.
      const fingerprint =
        result && typeof result === 'object' && typeof result.fingerprint === 'string'
          ? result.fingerprint
          : undefined
      const unchanged = fingerprint !== undefined && state.lastFingerprint === fingerprint
      if (fingerprint !== undefined) state.lastFingerprint = fingerprint
      if (!unchanged) this.deps.onComplete(state.spec)
    } catch (err) {
      state.consecutiveFailures += 1
      state.lastError = err instanceof Error ? err.message : String(err)
      state.nextRun = undefined
    } finally {
      if (state.running === running) state.running = null
      release?.()
    }
  }
}
