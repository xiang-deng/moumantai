import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  parseEvery,
  paramsKeyOf,
  RefreshScheduler,
  type RefreshWorkerSpec,
} from '../src/refresh/scheduler.ts'
import * as AppRow from '../src/app/row.ts'
import RefreshRuntime from '../src/refresh/index.ts'
import { mountPlane, settle, waitFor, type TestPlane } from './support/plane.ts'
import { rowConfig, writeArtifact } from './support/artifact.ts'

let plane: TestPlane | undefined

/**
 * Per-test state for the artifact below.
 *
 * The counters have to live on `globalThis`: the artifact is a separate ESM
 * module and that object is the only thing it shares with this file. What must
 * NOT be shared is the VALUE — an artifact is evaluated once per URL, so a
 * counter left standing from an earlier test would make this file's results
 * depend on its order. Assigning (not `??=`-ing) here is the whole point, and
 * the artifact body deliberately does not initialize them: a test that ran
 * without this hook fails on `undefined` instead of reading a stale count.
 */
beforeEach(() => {
  globalThis.__mmtRefreshRuns = { seed: 0, board: 0 }
  globalThis.__mmtRefreshGate = null
})

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
})

/** A scheduler whose timers only fire when the test says so. */
function manualClock() {
  const pending: Array<{ callback: () => void; delayMs: number }> = []
  return {
    pending,
    schedule(callback: () => void, delayMs: number) {
      const entry = { callback, delayMs }
      pending.push(entry)
      return () => {
        const at = pending.indexOf(entry)
        if (at >= 0) pending.splice(at, 1)
      }
    },
    /** Fire every armed timer once, in arming order. */
    fire(): number {
      const due = pending.splice(0)
      for (const entry of due) entry.callback()
      return due.length
    },
  }
}

/**
 * The app I/O bundle a scheduler test's worker runs against.
 *
 * A unit test has no data plane, so the members are stubs — but the SHAPE is
 * the real `AppIo`, so a member the runtime stops passing fails here rather
 * than at the far end of an app's refresh task.
 */
function stubIo(): ReturnType<RefreshWorkerSpec['context']> {
  return {
    db: undefined as unknown as ReturnType<RefreshWorkerSpec['context']>['db'],
    kv: {
      get: () => undefined,
      put: async () => {},
      update: async () => {},
      delete: async () => {},
    },
    settings: {},
    context: {},
    setContext: async () => {},
    secrets: {
      get: () => {
        throw new Error('no secrets in this test')
      },
    },
  }
}

function worker(
  overrides: Partial<RefreshWorkerSpec> & { id: string; run: RefreshWorkerSpec['run'] },
): RefreshWorkerSpec {
  return {
    every: '5m',
    warmup: false,
    mountedOnly: true,
    context: stubIo,
    ...overrides,
  }
}

describe('interval parsing', () => {
  it('parses s/m/h and falls back to a minute', () => {
    expect(parseEvery('5s')).toBe(5_000)
    expect(parseEvery('2m')).toBe(120_000)
    expect(parseEvery('1h')).toBe(3_600_000)
    expect(parseEvery('nonsense')).toBe(60_000)
  })

  it('floors a zero cadence instead of arming a busy loop', () => {
    // `'0s'` is grammatical, so it reached the scheduler and armed a 0 ms
    // rearm — a tick that re-fires in the same macrotask. The floor applies to
    // every spelling of nothing, and to the adaptive `nextRun` an app returns
    // as well as the `every` it declared.
    expect(parseEvery('0s')).toBe(1_000)
    expect(parseEvery('0m')).toBe(1_000)
    expect(parseEvery('0h')).toBe(1_000)
    expect(parseEvery('1s')).toBe(1_000)
  })

  it('gives a params bag one identity regardless of key order', () => {
    expect(paramsKeyOf({ a: 1, b: 2 })).toBe(paramsKeyOf({ b: 2, a: 1 }))
    expect(paramsKeyOf({ a: 1 })).not.toBe(paramsKeyOf({ a: 2 }))
  })
})

describe('refresh scheduler', () => {
  it('runs a warmup task once at start, mounted or not', async () => {
    const clock = manualClock()
    let runs = 0
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => false,
      onComplete: () => {},
    })
    scheduler.add(worker({ id: 'seed', warmup: true, run: async () => void runs++ }))
    scheduler.start()
    await settle()

    expect(runs).toBe(1)
    // …and exactly once: the follow-up tick is gated on the mounted set.
    clock.fire()
    await settle()
    expect(runs).toBe(1)
  })

  it('does not tick while nothing is mounted, but stays armed', async () => {
    const clock = manualClock()
    let mounted = false
    let runs = 0
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => mounted,
      onComplete: () => {},
    })
    scheduler.add(worker({ id: 'poll', run: async () => void runs++ }))
    scheduler.start()

    expect(clock.fire()).toBe(1)
    await settle()
    expect(runs).toBe(0)

    mounted = true
    expect(clock.fire()).toBe(1)
    await settle()
    expect(runs).toBe(1)
  })

  it('joins an in-flight run instead of starting a second one', async () => {
    const clock = manualClock()
    let started = 0
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    scheduler.add(
      worker({
        id: 'slow',
        run: async () => {
          started += 1
          await gate
        },
      }),
    )
    scheduler.start()

    const first = scheduler.invoke('slow')
    const second = scheduler.invoke('slow')
    expect(started).toBe(1)
    expect(second).toBe(first)

    release()
    await Promise.all([first, second])
    expect(started).toBe(1)
  })

  it('drain() waits for work that is already running', async () => {
    const clock = manualClock()
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    scheduler.add(
      worker({
        id: 'slow',
        run: async () => {
          order.push('start')
          await gate
          order.push('end')
        },
      }),
    )
    scheduler.start()
    void scheduler.invoke('slow')
    await settle()

    const drained = scheduler.drain().then(() => order.push('drained'))
    release()
    await drained

    expect(order).toEqual(['start', 'end', 'drained'])
  })

  it('drain() waits for the run of a worker that was removed mid-flight', async () => {
    const clock = manualClock()
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    scheduler.add(
      worker({
        id: 'game:1',
        faceId: 'game',
        run: async () => {
          order.push('start')
          await gate
          order.push('end')
        },
      }),
    )
    scheduler.start()
    void scheduler.invoke('game:1')
    await settle()

    // The last device on this (face, params) navigated away. `remove` aborts
    // the run, but abort is cooperative: a task that ignores the signal writes
    // anyway, and the app's database must not close under it. In-flight runs
    // used to be tracked only on the worker's own state, and `remove` had just
    // deleted that state — so `drain()` had nothing left to look at.
    scheduler.remove('game:1')
    expect(scheduler.has('game:1')).toBe(false)

    const drained = scheduler.drain().then(() => order.push('drained'))
    release()
    await drained

    expect(order).toEqual(['start', 'end', 'drained'])
  })

  it('never arms a timer on a worker that has been replaced under its id', async () => {
    const clock = manualClock()
    const runs: string[] = []
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    const slow = worker({
      id: 'board:x',
      faceId: 'board',
      run: async () => {
        runs.push('first')
        await gate
      },
    })
    scheduler.add(slow)
    scheduler.start()
    expect(clock.pending).toHaveLength(1)

    // The tick is now inside `invoke`, parked on the gate, with its rearm still
    // to come in the `finally`.
    clock.fire()
    await settle()
    expect(runs).toEqual(['first'])
    expect(clock.pending).toHaveLength(0)

    // A face param changed: the reconcile tears this worker down and puts a
    // fresh one in its place — same id, different WorkerState.
    scheduler.remove('board:x')
    scheduler.add(
      worker({
        id: 'board:x',
        faceId: 'board',
        run: async () => void runs.push('second'),
      }),
    )
    expect(clock.pending).toHaveLength(1)

    release()
    await settle()

    // The dead state's `finally` must not have armed a second timer for the id.
    expect(clock.pending).toHaveLength(1)

    // The replacement is unaffected — it ticks, and it rearms.
    clock.fire()
    await settle()
    expect(runs).toEqual(['first', 'second'])
    expect(clock.pending).toHaveLength(1)

    // …and every timer that exists belongs to a worker `stop()` can reach.
    scheduler.stop()
    expect(clock.pending).toHaveLength(0)
  })

  it('honours a nextRun override on success only', async () => {
    const clock = manualClock()
    let fail = false
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    scheduler.add(
      worker({
        id: 'adaptive',
        every: '1h',
        run: async () => {
          if (fail) throw new Error('upstream down')
          return { nextRun: '5s' }
        },
      }),
    )
    scheduler.start()
    expect(clock.pending[0]?.delayMs).toBe(3_600_000)

    clock.fire()
    await settle()
    expect(clock.pending[0]?.delayMs).toBe(5_000)

    // A failure must not inherit the fast cadence — that is how a broken
    // upstream turns into a hot loop.
    fail = true
    clock.fire()
    await settle()
    expect(clock.pending[0]?.delayMs).toBe(3_600_000)
  })

  it('hands each run a live signal, and the worker its own params', async () => {
    const clock = manualClock()
    const seen: Array<{ params: unknown; aborted: boolean; hasDb: boolean }> = []
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    scheduler.add(
      worker({
        id: 'board:x',
        faceId: 'board',
        params: { league: 'nba' },
        run: async (ctx) => {
          seen.push({
            params: ctx.params,
            aborted: ctx.signal.aborted,
            hasDb: 'db' in ctx,
          })
        },
      }),
    )
    scheduler.start()
    await scheduler.invoke('board:x')

    // `params` is the WORKER's, `signal` is this RUN's, and the app's I/O
    // bundle came through untouched.
    expect(seen).toEqual([{ params: { league: 'nba' }, aborted: false, hasDb: true }])
  })

  it('aborts the run of a worker nobody is watching any more', async () => {
    const clock = manualClock()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let abortedMidRun: boolean | undefined
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    scheduler.add(
      worker({
        id: 'game:1',
        faceId: 'game',
        run: async (ctx) => {
          await gate
          abortedMidRun = ctx.signal.aborted
        },
      }),
    )
    scheduler.start()
    const run = scheduler.invoke('game:1')
    await settle()

    // The last device on this (face, params) navigated away.
    scheduler.remove('game:1')
    release()
    await run

    expect(abortedMidRun).toBe(true)
  })

  it('leaves an in-flight run alone when the scheduler merely stops', async () => {
    const clock = manualClock()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let abortedMidRun: boolean | undefined
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    scheduler.add(
      worker({
        id: 'seed',
        run: async (ctx) => {
          await gate
          abortedMidRun = ctx.signal.aborted
        },
      }),
    )
    scheduler.start()
    const run = scheduler.invoke('seed')
    await settle()

    const drained = scheduler.drain()
    release()
    await Promise.all([run, drained])

    // `stop`/`drain` is the app settling: the write finishes.
    expect(abortedMidRun).toBe(false)
  })

  it('reports staleness and flips isFailing after three consecutive failures', async () => {
    const clock = manualClock()
    const scheduler = new RefreshScheduler({
      schedule: clock.schedule,
      shouldTick: () => true,
      onComplete: () => {},
    })
    scheduler.add(
      worker({
        id: 'flaky',
        run: async () => {
          throw new Error('nope')
        },
      }),
    )
    scheduler.start()

    for (let i = 0; i < 3; i += 1) await scheduler.invoke('flaky')
    const staleness = scheduler.getStaleness('flaky')
    expect(staleness?.isFailing).toBe(true)
    expect(staleness?.lastError).toBe('nope')
    expect(staleness?.fetchedAt).toBeNull()
    expect(scheduler.getStaleness('missing')).toBeNull()
  })
})

const REFRESH_BODY = `
import { defineFace, defineRefreshTask } from '@moumantai/app'
import { column, text, pathRef } from '@moumantai/app/ui'

const seed = defineRefreshTask({
  id: 'seed',
  every: '1h',
  warmup: true,
  run: async () => {
    globalThis.__mmtRefreshRuns.seed += 1
    if (globalThis.__mmtRefreshGate) await globalThis.__mmtRefreshGate
  },
})

const boardFace = defineFace({
  id: 'board',
  label: 'Board',
  position: 0,
  params: { league: { type: 'string' } },
  viewToolDescription: 'Show the board for one league.',
  components: [column('root', ['line']), text('line', pathRef('/line'))],
  resolve: ({ params }) => ({ line: String(params.league ?? 'all') }),
  refresh: {
    every: '1h',
    warmup: false,
    run: async () => {
      globalThis.__mmtRefreshRuns.board += 1
    },
  },
})
`

declare global {
  // eslint-disable-next-line no-var
  var __mmtRefreshRuns: { seed: number; board: number } | undefined
  // eslint-disable-next-line no-var
  var __mmtRefreshGate: Promise<void> | null | undefined
}

async function mountRefreshApp(): Promise<TestPlane> {
  const p = await mountPlane()
  const { url, hash } = writeArtifact(p.buildsRoot, {
    tag: 'refresh',
    body: REFRESH_BODY,
    spec: `{ tools: [], faces: [boardFace], refreshTasks: [seed] }`,
  })
  await p.ctx.plugin(AppRow, rowConfig({ appId: 'scores', artifact: url, artifactHash: hash }))
  return p
}

describe('refresh runtime', () => {
  it('runs warmup once on activation, with nothing mounted', async () => {
    plane = await mountRefreshApp()
    const lease = await plane.ctx.mmtActivator.lease('scores', 'view')
    await waitFor(() => globalThis.__mmtRefreshRuns!.seed === 1)
    lease.release()

    expect(globalThis.__mmtRefreshRuns).toEqual({ seed: 1, board: 0 })
  })

  it('spawns a face-bound worker per (face, params) a device is viewing', async () => {
    plane = await mountRefreshApp()
    const lease = await plane.ctx.mmtActivator.lease('scores', 'view')
    await settle()

    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:scores' })
    await settle()
    const scheduler = plane.ctx.mmtRefresh.scheduler('scores')
    expect(scheduler?.ids().filter((id) => id.includes(':'))).toEqual([`board:${paramsKeyOf({})}`])

    await plane.ctx.mmtFaces.setParams('phone-1', 'scores', 'board', { league: 'nba' })
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:scores' })
    await settle()

    // The old bucket is gone; nobody is viewing `{}` any more.
    expect(scheduler?.ids().filter((id) => id.includes(':'))).toEqual([
      `board:${paramsKeyOf({ league: 'nba' })}`,
    ])
    lease.release()
  })

  it('the app/updating drain waits for an in-flight run', async () => {
    plane = await mountRefreshApp()
    let release!: () => void
    globalThis.__mmtRefreshGate = new Promise<void>((r) => {
      release = r
    })

    const lease = await plane.ctx.mmtActivator.lease('scores', 'view')
    await waitFor(() => globalThis.__mmtRefreshRuns!.seed === 1)
    lease.release()

    const order: string[] = []
    const drain = plane.ctx
      .parallel('moumantai/app/updating', { appId: 'scores', generation: 1 })
      .then(() => order.push('drained'))
    await settle()
    expect(order).toEqual([])

    order.push('released')
    release()
    await drain
    expect(order).toEqual(['released', 'drained'])
  })

  it('the row disposer drains in-flight work instead of abandoning it', async () => {
    // The refresh row is mounted by hand here rather than by `mountPlane`,
    // because the thing under test is ITS disposer: tearing down the whole
    // plane would prove nothing, since the app's own data plane blocks on the
    // same run through `ActiveApp.track`.
    plane = await mountPlane({ refresh: false })
    const { url, hash } = writeArtifact(plane.buildsRoot, {
      tag: 'refresh',
      body: REFRESH_BODY,
      spec: `{ tools: [], faces: [boardFace], refreshTasks: [seed] }`,
    })
    await plane.ctx.plugin(
      AppRow,
      rowConfig({ appId: 'scores', artifact: url, artifactHash: hash }),
    )
    const row = await plane.ctx.plugin(RefreshRuntime)
    await row.await()

    let release!: () => void
    globalThis.__mmtRefreshGate = new Promise<void>((r) => {
      release = r
    })
    const lease = await plane.ctx.mmtActivator.lease('scores', 'view')
    await waitFor(() => globalThis.__mmtRefreshRuns!.seed === 1)
    lease.release()

    const order: string[] = []
    const teardown = row.dispose().then(() => order.push('disposed'))
    await settle()
    // The disposer used to `stop()` and return: the row was gone while the
    // warmup task was still mid-write.
    expect(order).toEqual([])

    order.push('released')
    release()
    await teardown
    expect(order).toEqual(['released', 'disposed'])
  })

  it('stops scheduling when the app disposes', async () => {
    plane = await mountRefreshApp()
    const lease = await plane.ctx.mmtActivator.lease('scores', 'view')
    await waitFor(() => plane!.ctx.mmtRefresh.scheduler('scores') !== undefined)
    lease.release()

    plane.ctx.emit('moumantai/app/disposing', { appId: 'scores', generation: 1 })
    expect(plane.ctx.mmtRefresh.scheduler('scores')).toBeUndefined()
  })
})

/**
 * v1 let a refresh task report a `fingerprint` of what it fetched and skipped
 * the completion callback when two runs in a row reported the same one. v2
 * dropped it, so an unchanged upstream re-resolved every mounted face and
 * broadcast a `faceUpdate` byte-identical to the one the device already had.
 */
describe('refresh fingerprint short-circuit', () => {
  /** A scheduler that counts completions, plus the runner it drives. */
  function counting(run: RefreshWorkerSpec['run']) {
    let completions = 0
    const scheduler = new RefreshScheduler({
      schedule: manualClock().schedule,
      shouldTick: () => true,
      onComplete: () => void completions++,
    })
    scheduler.add(worker({ id: 'board', run }))
    return { scheduler, completions: () => completions }
  }

  it('skips the completion callback while the fingerprint is unchanged', async () => {
    const { scheduler, completions } = counting(async () => ({ fingerprint: 'A' }))

    // First run has nothing to compare against, so it always notifies.
    await scheduler.invoke('board')
    expect(completions()).toBe(1)

    await scheduler.invoke('board')
    await scheduler.invoke('board')
    expect(completions()).toBe(1)
  })

  it('notifies again as soon as the fingerprint changes', async () => {
    let current = 'A'
    const { scheduler, completions } = counting(async () => ({ fingerprint: current }))

    await scheduler.invoke('board')
    await scheduler.invoke('board')
    expect(completions()).toBe(1)

    current = 'B'
    await scheduler.invoke('board')
    expect(completions()).toBe(2)

    // …and back to suppressing once it settles on the new value.
    await scheduler.invoke('board')
    expect(completions()).toBe(2)
  })

  it('notifies on every run when the task reports no fingerprint', async () => {
    const { scheduler, completions } = counting(async () => {})

    await scheduler.invoke('board')
    await scheduler.invoke('board')
    await scheduler.invoke('board')
    expect(completions()).toBe(3)
  })

  it('does not let an adaptive-cadence result suppress anything on its own', async () => {
    const { scheduler, completions } = counting(async () => ({ nextRun: '30s' }))

    await scheduler.invoke('board')
    await scheduler.invoke('board')
    expect(completions()).toBe(2)
  })

  it('keeps the comparison per worker, not per scheduler', async () => {
    const completed: string[] = []
    const scheduler = new RefreshScheduler({
      schedule: manualClock().schedule,
      shouldTick: () => true,
      onComplete: (spec) => void completed.push(spec.id),
    })
    // Two workers whose data happens to hash the same must not mute each other.
    scheduler.add(worker({ id: 'left', run: async () => ({ fingerprint: 'same' }) }))
    scheduler.add(worker({ id: 'right', run: async () => ({ fingerprint: 'same' }) }))

    await scheduler.invoke('left')
    await scheduler.invoke('right')
    expect(completed).toEqual(['left', 'right'])

    await scheduler.invoke('left')
    await scheduler.invoke('right')
    expect(completed).toEqual(['left', 'right'])
  })
})
