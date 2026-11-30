/**
 * One device connection: its identity, what it is looking at, and its outbound
 * discipline.
 *
 * **Backpressure is the reason this is a class.** Every frame the shell sends
 * is one of two kinds:
 *
 *   - **Control** — a handshake reply, a tap result, an error, a navigate.
 *     There is exactly one of each and losing it would strand the client, so it
 *     is always written.
 *   - **Disposable** — a face update, a chat delta, a catalog republish. It is
 *     the CURRENT value of something the server can re-read at will, so under
 *     backpressure it is dropped and its *key* remembered. When the socket
 *     drains, each dirty key is re-produced once, which is why a slow reader
 *     gets one fresh snapshot instead of the flood it fell behind on.
 *
 * The producer is stored, not the frame: re-sending a frame captured minutes
 * ago would paint stale data, and holding a queue of them would trade a socket
 * buffer for a heap one.
 *
 * The same mechanism carries the bootstrap. A new connection starts HELD, so
 * every disposable frame the bootstrap produces is collected by key and written
 * once, in publish order, when {@link Conn.startFlowing} releases it. That is
 * not an optimization: telling the planes what the device is looking at makes
 * the faces runtime re-resolve and announce the very faces the bootstrap is
 * about to send, and without the hold each of them would go out twice.
 *
 * @module @moumantai/device-server/connection
 */
import type { RawData } from 'ws'
import { WebSocket } from 'ws'
import { SizeClass, DeviceClass, VoiceStateValue } from '@moumantai/protocol/generated/moumantai/v1'
import type { ServerMessage } from '@moumantai/protocol/generated/moumantai/v1'
import type { Scope } from '@deepseek-ai/dsh-scope'
import { encode } from './wire.ts'

/** Builds the current value of a disposable resource. */
export type FrameProducer = () => ServerMessage | undefined

/** Minimum gap between two "undecodable envelope" error frames on one socket. */
export const DECODE_ERROR_INTERVAL_MS = 1_000

/** What one connected device is. */
export interface ConnIdentity {
  deviceId: string
  sessionId: string
  sizeClass: SizeClass
  deviceClass: DeviceClass
}

export class Conn {
  readonly deviceId: string
  readonly sessionId: string
  readonly sizeClass: SizeClass
  readonly deviceClass: DeviceClass

  /** `'home'` or `'app:<appId>'` — the scope this device says it is showing. */
  viewScope = 'home'
  /** The face inside `viewScope`, when the client tracks faces. */
  faceId: string | undefined
  /**
   * The drafts this device opted in to previewing. Per connection and never
   * persisted: a reconnecting client replays its opt-ins, and a preview must
   * not outlive the socket that asked for it. The drafts plane decides which
   * of them, if any, serves a given app (`previewInstance`).
   */
  readonly previews = new Set<string>()
  /**
   * Chat scopes this device asked for beside the one it views — a draft's dev
   * thread (`edit:<draftId>`), which no device ever views. Filled by a
   * `ProjectionSnapshotRequest` for it (and by the device's own dev input), so
   * a dev thread reaches only the clients that render one.
   */
  readonly chatScopes = new Set<string>()
  /**
   * Where this device's voice pipeline stands, as the shell last told it.
   *
   * The relay keeps its own copy keyed by session id — this is the shell's
   * projection of it, so "the watch is listening while the phone is thinking"
   * is checkable without reaching inside the relay. Two devices are
   * independent: voice is per connection, never per scope.
   */
  voiceState: VoiceStateValue = VoiceStateValue.IDLE
  /** True while the outbound buffer is over the threshold. */
  paused = false
  /** True until the bootstrap has been assembled (see the module comment). */
  private held = true

  /** Disposable resources dropped while paused, by key. */
  private readonly dirty = new Map<string, FrameProducer>()
  /** Re-entrancy guard: a flush writes, and a write re-assesses. */
  private flushing = false
  /** Whether a non-protobuf binary frame has already been logged (see the shell). */
  private binaryNoticed = false
  /** When the last "undecodable envelope" error frame went out. */
  private lastDecodeError = 0
  /** The live drain poll, while this connection is behind. */
  private drainPoll: (() => void) | undefined
  /** The tail of this connection's inbound work (see {@link serially}). */
  private inbound: Promise<void> = Promise.resolve()
  /** The armed neighbour warm-up, while a scope change is settling (see {@link debounce}). */
  private settling: (() => void) | undefined

  /**
   * The per-connection Cordis scope. Every effect this connection owns — its
   * `message` listener, its drain poll — is registered through `scope.ctx`, so
   * `scope.dispose()` is the ONE teardown and nothing can be left behind by a
   * path that forgot to unregister. The scope is keyed on the `Conn` rather
   * than on the raw socket, so a scoped event can name the connection.
   */
  readonly scope: Scope

  constructor(
    readonly ws: WebSocket,
    identity: ConnIdentity,
    private readonly thresholdBytes: number,
    mintScope: (conn: Conn) => Scope,
  ) {
    this.deviceId = identity.deviceId
    this.sessionId = identity.sessionId
    this.sizeClass = identity.sizeClass
    this.deviceClass = identity.deviceClass
    this.scope = mintScope(this)
  }

  /**
   * Run `task` once everything that arrived on this socket before it has been
   * handled.
   *
   * One socket is one conversation, and its frames mean something in order: a
   * `viewing(B)` after a `viewing(A)` leaves the device on B, and a caption sent
   * after its photo enters the inbox after it. Handled as they arrive,
   * whichever handler awaited less would finish first.
   *
   * @param task - the frame's handling; it must not reject.
   */
  serially(task: () => Promise<void>): void {
    this.inbound = this.inbound.then(task)
  }

  /**
   * Arm `run` after `ms`, replacing whatever was armed before — the neighbour
   * warm-up after a scope change, so a swipe through five apps warms the
   * neighbours of the one it stopped on. Owned by this connection's scope, so
   * a disconnect inside the window cancels it.
   *
   * @param ms - the quiet period.
   * @param run - what to do once it passes.
   */
  debounce(ms: number, run: () => void): void {
    this.settling?.()
    this.settling = this.scope.ctx.timeout(() => {
      this.settling = undefined
      run()
    }, ms)
  }

  /** Whether the socket can still take bytes. */
  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN
  }

  /**
   * Write a control frame. Always sent: an un-encodable frame is dropped with a
   * `false` return so the caller can log it, but backpressure never suppresses
   * one.
   *
   * @param msg - the frame.
   * @returns whether bytes were handed to the socket.
   */
  send(msg: ServerMessage): boolean {
    if (!this.open) return false
    const bytes = encode(msg)
    if (bytes === null) return false
    this.ws.send(bytes)
    this.reassess()
    return true
  }

  /**
   * Write bytes that are not a `ServerMessage` — today, a TTS audio chunk in
   * the `BinaryFrameType` envelope.
   *
   * Control discipline, not disposable: a chunk is one slice of a stream the
   * client is reassembling, so dropping it under backpressure and re-producing
   * "the current value" later would hand the device a gap it cannot hear the
   * difference between and silence.
   *
   * @param bytes - the encoded frame.
   * @returns whether bytes were handed to the socket.
   */
  sendBytes(bytes: Uint8Array): boolean {
    if (!this.open) return false
    this.ws.send(bytes)
    this.reassess()
    return true
  }

  /**
   * Write a disposable frame, or remember to re-produce it on drain.
   *
   * @param key - resource identity (`chat:app:spend-tracker`, `face:home/launcher`).
   * @param produce - builds the resource's current value.
   * @returns whether bytes were handed to the socket now.
   */
  publish(key: string, produce: FrameProducer): boolean {
    if (!this.open) return false
    if (this.held || this.paused) {
      // One slot per resource: N updates to the same thing collapse to the
      // newest producer, which runs when the connection is writable again.
      this.dirty.set(key, produce)
      return false
    }
    const msg = produce()
    if (msg === undefined) return false
    return this.send(msg)
  }

  /**
   * Re-check the outbound buffer and, if the socket has drained, re-produce
   * every resource that was dropped while it was full.
   *
   * The hysteresis (pause above the threshold, resume below half) is v1's: a
   * single threshold makes a connection oscillate on every frame.
   *
   * @returns whether this connection is still paused.
   */
  reassess(): boolean {
    const buffered = this.ws.bufferedAmount
    if (!this.paused && buffered > this.thresholdBytes) {
      this.paused = true
      return true
    }
    if (this.paused && buffered < this.thresholdBytes / 2) {
      this.paused = false
      this.flushDirty()
      return false
    }
    return this.paused
  }

  /** How many disposable resources are waiting for a drain. */
  get dirtyCount(): number {
    return this.dirty.size
  }

  /** True while the bootstrap is still being assembled. */
  get holding(): boolean {
    return this.held
  }

  /**
   * Release the bootstrap hold and write everything it collected, once per
   * resource, in the order it was published.
   */
  startFlowing(): void {
    if (!this.held) return
    this.held = false
    this.flushDirty()
  }

  /**
   * Whether this is the FIRST `BinaryFrameType` frame on this connection the
   * shell dropped — an image attachment (not served yet), or an audio chunk
   * whose header names an encoding the host does not accept.
   *
   * A client that got its audio header wrong repeats it at capture rate;
   * logging each one turns that into a log flood, so the shell logs the first
   * and drops the rest in silence.
   *
   * @returns `true` exactly once per connection.
   */
  noticeForeignBinary(): boolean {
    if (this.binaryNoticed) return false
    this.binaryNoticed = true
    return true
  }

  /**
   * Whether an "undecodable envelope" error frame may be sent now.
   *
   * One per second per connection: a client with a framing bug sends the same
   * bad frame at its own rate, and answering each one turns our outbound buffer
   * into the mirror of its bug.
   *
   * @param now - injectable clock.
   * @returns whether to answer this one.
   */
  allowDecodeError(now = Date.now()): boolean {
    if (now - this.lastDecodeError < DECODE_ERROR_INTERVAL_MS) return false
    this.lastDecodeError = now
    return true
  }

  /**
   * Keep re-checking a paused connection until it drains.
   *
   * A write is what normally re-assesses the buffer, but a connection that fell
   * behind stops being written to by definition, so nothing would ever notice
   * it recovered. The poll is owned by this connection's scope, so it cannot
   * outlive the socket.
   *
   * @param intervalMs - how often to re-check.
   */
  watchDrain(intervalMs: number): void {
    if (!this.paused || this.drainPoll !== undefined) return
    this.drainPoll = this.scope.ctx.interval(() => {
      if (this.reassess() && this.open) return
      this.drainPoll?.()
      this.drainPoll = undefined
    }, intervalMs)
  }

  private flushDirty(): void {
    if (this.flushing || this.held) return
    this.flushing = true
    try {
      const pending = [...this.dirty]
      this.dirty.clear()
      for (const [key, produce] of pending) {
        // A flush that re-fills the buffer re-pauses; whatever is left keeps
        // waiting rather than being dropped on the floor.
        if (this.paused) {
          this.dirty.set(key, produce)
          continue
        }
        const msg = produce()
        if (msg !== undefined) this.send(msg)
      }
    } finally {
      this.flushing = false
    }
  }
}

/**
 * Route this connection's inbound frames, through the connection's own scope.
 *
 * The listener is a scope EFFECT rather than a bare `ws.on`, which is what
 * makes the teardown structural: `conn.scope.dispose()` removes it, and there
 * is no second path that has to remember to.
 *
 * @param conn - the bound connection.
 * @param route - what to do with one frame.
 */
export function routeConn(conn: Conn, route: (data: RawData, isBinary: boolean) => void): void {
  conn.scope.ctx.effect(() => {
    conn.ws.on('message', route)
    return () => {
      conn.ws.off('message', route)
    }
  }, `conn.${conn.deviceId}.message`)
}
