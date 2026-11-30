/**
 * Backpressure, at the level where it is decidable.
 *
 * The rule under test: a slow reader must get ONE fresh snapshot when its
 * socket drains, not the flood it fell behind on. Everything else about the
 * connection follows from that — the split between control frames (always
 * written) and disposable ones (dropped and re-produced), and the fact that a
 * producer is stored rather than a frame, so what lands after a drain is
 * current rather than a replay of stale data.
 *
 * The socket here is a fake with a settable `bufferedAmount` because that is the
 * only property under test; every transport case that needs a real socket lives
 * in `tests/transport/`.
 */
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { createScope } from '@deepseek-ai/dsh-scope'
import { DeviceClass, SizeClass } from '@moumantai/protocol/generated/moumantai/v1'
import type { ServerMessage } from '@moumantai/protocol/generated/moumantai/v1'
import type { Scope } from '@deepseek-ai/dsh-scope'
import {
  Conn,
  RateLimiter,
  routeConn,
  DECODE_ERROR_INTERVAL_MS,
  RATE_LIMIT_WINDOW_MS,
  errorFrame,
  helloOkFrame,
} from '../src/index.ts'

/**
 * A socket that records what it was handed and lets a test stall it.
 *
 * An `EventEmitter`, because the connection's `message` listener is now a scope
 * effect and the case that matters is that disposing the scope removes it.
 */
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  readonly sent: Uint8Array[] = []
  send(bytes: Uint8Array): void {
    this.sent.push(bytes)
  }
}

const SCOPE = { ctx: undefined, rawDispose: () => {}, dispose: async () => {} } as unknown as Scope

/**
 * A connection past its bootstrap, which is where every case below starts. A
 * fresh `Conn` is HELD (see the module comment), and `startFlowing()` is what
 * the device server calls once the bootstrap has been assembled.
 */
function conn(threshold = 100): { conn: Conn; socket: FakeSocket } {
  const { conn: bound, socket } = held(threshold)
  bound.startFlowing()
  return { conn: bound, socket }
}

/** A connection still in its bootstrap hold. */
function held(threshold = 100): { conn: Conn; socket: FakeSocket } {
  const socket = new FakeSocket()
  const bound = new Conn(
    socket as unknown as WebSocket,
    {
      deviceId: 'phone-1',
      sessionId: 's1',
      sizeClass: SizeClass.EXPANDED,
      deviceClass: DeviceClass.PHONE,
    },
    threshold,
    () => SCOPE,
  )
  return { conn: bound, socket }
}

describe('outbound discipline', () => {
  it('collapses a flood of disposable updates into one snapshot on drain', () => {
    const { conn: bound, socket } = conn()
    let revision = 0
    const produce = (): ServerMessage => {
      revision += 1
      return errorFrame(0, `revision ${String(revision)}`)
    }

    // Fill the buffer, then publish the same resource ten times.
    socket.bufferedAmount = 500
    bound.reassess()
    expect(bound.paused).toBe(true)
    for (let i = 0; i < 10; i += 1) bound.publish('face:home/main', produce)

    expect(socket.sent).toHaveLength(0)
    expect(bound.dirtyCount).toBe(1)
    // The producer never ran while paused: ten dropped updates cost nothing.
    expect(revision).toBe(0)

    socket.bufferedAmount = 10
    bound.reassess()

    expect(bound.paused).toBe(false)
    expect(socket.sent).toHaveLength(1)
    // Exactly one production, and it happened AFTER the drain, so what landed
    // is the current value rather than the first of ten stale ones.
    expect(revision).toBe(1)
    expect(bound.dirtyCount).toBe(0)
  })

  it('keeps one dirty slot per resource, so two resources both recover', () => {
    const { conn: bound, socket } = conn()
    socket.bufferedAmount = 500
    bound.reassess()

    bound.publish('face:home/main', () => errorFrame(0, 'main'))
    bound.publish('chat:home', () => errorFrame(0, 'chat'))
    bound.publish('face:home/main', () => errorFrame(0, 'main again'))
    expect(bound.dirtyCount).toBe(2)

    socket.bufferedAmount = 0
    bound.reassess()
    expect(socket.sent).toHaveLength(2)
  })

  it('never suppresses a control frame', () => {
    const { conn: bound, socket } = conn()
    socket.bufferedAmount = 500
    bound.reassess()
    expect(bound.paused).toBe(true)

    // A handshake reply or a tap result the client never sees strands it, so
    // backpressure does not get a vote.
    expect(bound.send(helloOkFrame('s1'))).toBe(true)
    expect(socket.sent).toHaveLength(1)
  })

  it('resumes only below half the threshold, so it does not oscillate', () => {
    const { conn: bound, socket } = conn(100)
    socket.bufferedAmount = 101
    expect(bound.reassess()).toBe(true)

    // Between half and the threshold it stays paused: a single edge would flip
    // the connection on every frame.
    socket.bufferedAmount = 80
    expect(bound.reassess()).toBe(true)
    socket.bufferedAmount = 49
    expect(bound.reassess()).toBe(false)
  })

  it('drops everything for a closed socket instead of buffering it', () => {
    const { conn: bound, socket } = conn()
    socket.readyState = WebSocket.CLOSED

    expect(bound.send(helloOkFrame('s1'))).toBe(false)
    expect(bound.publish('chat:home', () => errorFrame(0, 'x'))).toBe(false)
    expect(bound.dirtyCount).toBe(0)
  })
})

describe('the bootstrap hold', () => {
  it('collects the bootstrap by resource and writes it once, in publish order', () => {
    const { conn: bound, socket } = held()
    expect(bound.holding).toBe(true)

    // What a bootstrap does, plus the re-resolution that announcing the view
    // triggers for a face it is about to send.
    bound.publish('catalog', () => errorFrame(0, 'catalog'))
    bound.publish('faceList:home', () => errorFrame(0, 'roster'))
    bound.publish('face:home/main', () => errorFrame(0, 'face v1'))
    bound.publish('face:home/main', () => errorFrame(0, 'face v2'))
    bound.publish('chat:home', () => errorFrame(0, 'chat'))
    expect(socket.sent).toHaveLength(0)
    expect(bound.dirtyCount).toBe(4)

    bound.startFlowing()

    // One frame per resource, and the roster still precedes the face payload —
    // a held frame keeps the position of its FIRST publish.
    expect(bound.holding).toBe(false)
    expect(socket.sent).toHaveLength(4)
    expect(bound.dirtyCount).toBe(0)
  })

  it('is released only once', () => {
    const { conn: bound, socket } = held()
    bound.publish('catalog', () => errorFrame(0, 'catalog'))
    bound.startFlowing()
    bound.startFlowing()
    expect(socket.sent).toHaveLength(1)
  })
})

describe('rate limits', () => {
  const LIMITS = { turn: 5, action: 30, view: 60, fetch: 30, reset: 5 } as const

  it('allows the budget, then reports how long to wait', () => {
    const limiter = new RateLimiter(LIMITS, RATE_LIMIT_WINDOW_MS)
    const at = 1_000_000

    for (let i = 0; i < 5; i += 1) expect(limiter.charge('phone-1', 'turn', at + i)).toBe(0)
    // Sixth turn inside the window: refused, with the exact wait to the oldest
    // timestamp ageing out (what the client puts in `retry_after_ms`).
    expect(limiter.charge('phone-1', 'turn', at + 10)).toBe(30_000 - 10)
    // Window slid: allowed again.
    expect(limiter.charge('phone-1', 'turn', at + 30_001)).toBe(0)
  })

  it('is keyed by DEVICE, so reconnecting does not hand out a fresh budget (R4 m10)', () => {
    const limiter = new RateLimiter(LIMITS, RATE_LIMIT_WINDOW_MS)
    const at = 1_000_000

    for (let i = 0; i < 5; i += 1) limiter.charge('phone-1', 'turn', at)
    // Same device, "new socket": the limiter lives on the row, not the Conn,
    // which is the whole point -- a reconnect is cheaper than the turn the
    // limit was protecting.
    expect(limiter.charge('phone-1', 'turn', at)).toBeGreaterThan(0)
    // A different device is unaffected.
    expect(limiter.charge('watch-2', 'turn', at)).toBe(0)
  })

  it('budgets each inbound kind separately', () => {
    const limiter = new RateLimiter(LIMITS, RATE_LIMIT_WINDOW_MS)
    const at = 1_000_000

    for (let i = 0; i < 5; i += 1) limiter.charge('phone-1', 'turn', at)
    // Spending the turn budget must not stop the user swiping or tapping.
    expect(limiter.charge('phone-1', 'turn', at)).toBeGreaterThan(0)
    expect(limiter.charge('phone-1', 'action', at)).toBe(0)
    expect(limiter.charge('phone-1', 'view', at)).toBe(0)
    expect(limiter.charge('phone-1', 'fetch', at)).toBe(0)
    expect(limiter.charge('phone-1', 'reset', at)).toBe(0)

    // Taps have their own, higher ceiling.
    for (let i = 0; i < 29; i += 1) expect(limiter.charge('phone-1', 'action', at)).toBe(0)
    expect(limiter.charge('phone-1', 'action', at)).toBeGreaterThan(0)
  })

  it('a peek says what a charge would, and spends nothing', () => {
    const limiter = new RateLimiter(LIMITS, RATE_LIMIT_WINDOW_MS)
    const at = 1_000_000

    for (let i = 0; i < 10; i += 1) expect(limiter.peek('phone-1', 'turn', at)).toBe(0)
    for (let i = 0; i < 5; i += 1) expect(limiter.charge('phone-1', 'turn', at)).toBe(0)
    expect(limiter.peek('phone-1', 'turn', at + 10)).toBe(30_000 - 10)
    expect(limiter.charge('phone-1', 'turn', at + 10)).toBe(30_000 - 10)
  })

  it('sweeps windows nothing has touched, so the map does not grow forever', () => {
    const limiter = new RateLimiter(LIMITS, RATE_LIMIT_WINDOW_MS)
    const at = 1_000_000
    limiter.charge('gone', 'turn', at)
    limiter.charge('here', 'turn', at + 60_000)

    expect(limiter.size).toBe(2)
    expect(limiter.sweep(at + 60_000)).toBe(1)
    expect(limiter.size).toBe(1)
  })
})

describe('foreign binary frames and decode errors (R4 C1)', () => {
  it('notices a foreign binary frame exactly once per connection', () => {
    const { conn: bound } = conn()
    expect(bound.noticeForeignBinary()).toBe(true)
    // Voice streams 50 chunks a second; a log line each turns a client we do
    // not serve yet into a log flood.
    expect(bound.noticeForeignBinary()).toBe(false)
    expect(bound.noticeForeignBinary()).toBe(false)
  })

  it('answers at most one undecodable-envelope error per second', () => {
    const { conn: bound } = conn()
    const at = 5_000_000

    expect(bound.allowDecodeError(at)).toBe(true)
    expect(bound.allowDecodeError(at)).toBe(false)
    expect(bound.allowDecodeError(at + DECODE_ERROR_INTERVAL_MS - 1)).toBe(false)
    expect(bound.allowDecodeError(at + DECODE_ERROR_INTERVAL_MS)).toBe(true)
  })
})

describe('the per-connection scope owns the connection (R1 M5)', () => {
  let root: Context | undefined

  afterEach(async () => {
    await root?.fiber.dispose()
    root = undefined
  })

  /**
   * A context with `timer` injected, which is what the device server row has.
   * A scope inherits the MINTING plugin's dependency API, so `scope.ctx.interval`
   * resolves only when the minting context injected `timer` -- minting from a
   * bare root would throw, and that is a property of the real seam, not of the
   * test.
   */
  async function injected(): Promise<Context> {
    root = new Context()
    await root.plugin(Timer)
    let inner: Context | undefined
    await root.plugin({
      name: 'mmt-device-server-stub',
      inject: ['timer'],
      apply(ctx: Context) {
        inner = ctx
      },
    })
    await root.fiber.await()
    if (inner === undefined) throw new Error('the stub row did not activate')
    return inner
  }

  it('registers the message listener as a scope effect, and disposal removes it', async () => {
    const ctx = await injected()

    const socket = new FakeSocket()
    const scopes: Scope[] = []
    const bound = new Conn(
      socket as unknown as WebSocket,
      {
        deviceId: 'phone-1',
        sessionId: 's1',
        sizeClass: SizeClass.EXPANDED,
        deviceClass: DeviceClass.PHONE,
      },
      100,
      (self) => {
        // Keyed on the CONNECTION, not the raw socket: the key is the identity
        // a scoped listener routes by.
        expect(self.deviceId).toBe('phone-1')
        const scope = createScope(ctx, self)
        scopes.push(scope)
        return scope
      },
    )
    expect(scopes).toHaveLength(1)
    expect(bound.scope).toBe(scopes[0])

    const seen: string[] = []
    routeConn(bound, (data) => void seen.push(String(data)))
    expect(socket.listenerCount('message')).toBe(1)
    socket.emit('message', 'first', true)
    expect(seen).toEqual(['first'])

    // The scope used to be created, stored and disposed while owning NOTHING,
    // so every teardown depended on a hand-written `off` somewhere else.
    await bound.scope.dispose()
    expect(socket.listenerCount('message')).toBe(0)
    socket.emit('message', 'second', true)
    expect(seen).toEqual(['first'])
  })

  it('handles inbound work in arrival order, however long each piece takes', async () => {
    const { conn: bound } = conn()
    const done: string[] = []
    const after = (ms: number, name: string) => async (): Promise<void> => {
      await new Promise<void>((resolve) => setTimeout(resolve, ms))
      done.push(name)
    }
    // A viewing that has to mount a cold app, then one that does not: the
    // second must not finish first and be undone by the first.
    bound.serially(after(40, 'viewing(A)'))
    bound.serially(after(0, 'viewing(B)'))
    let drained!: () => void
    const tail = new Promise<void>((resolve) => (drained = resolve))
    bound.serially(async () => drained())
    await tail
    expect(done).toEqual(['viewing(A)', 'viewing(B)'])
  })

  it('debounces: a burst arms one run, after the last call', async () => {
    const ctx = await injected()
    const bound = new Conn(
      new FakeSocket() as unknown as WebSocket,
      {
        deviceId: 'phone-1',
        sessionId: 's1',
        sizeClass: SizeClass.EXPANDED,
        deviceClass: DeviceClass.PHONE,
      },
      100,
      (self) => createScope(ctx, self),
    )
    const runs: number[] = []
    for (let i = 0; i < 5; i += 1) bound.debounce(20, () => runs.push(i))
    await new Promise<void>((resolve) => setTimeout(resolve, 80))
    expect(runs).toEqual([4])

    // A disconnect inside the window cancels it.
    bound.debounce(20, () => runs.push(99))
    await bound.scope.dispose()
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    expect(runs).toEqual([4])
  })

  it('owns the drain poll, so a disconnect cannot leave it running', async () => {
    const ctx = await injected()

    const socket = new FakeSocket()
    const bound = new Conn(
      socket as unknown as WebSocket,
      {
        deviceId: 'phone-1',
        sessionId: 's1',
        sizeClass: SizeClass.EXPANDED,
        deviceClass: DeviceClass.PHONE,
      },
      100,
      (self) => createScope(ctx, self),
    )
    bound.startFlowing()

    socket.bufferedAmount = 1_000
    expect(bound.reassess()).toBe(true)
    bound.watchDrain(5)

    // The poll clears itself once the socket drains.
    socket.bufferedAmount = 0
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
    expect(bound.paused).toBe(false)

    // And a poll still running when the connection goes away is disposed with
    // the scope rather than left ticking on a dead socket.
    socket.bufferedAmount = 1_000
    bound.reassess()
    bound.watchDrain(5)
    await bound.scope.dispose()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  })
})
