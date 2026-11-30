/**
 * The device server's row config types and defaults.
 *
 * There is deliberately no `host` or `port` here. The socket belongs to the
 * `dsh-host-webserver` row (`mmt-web`) and the device server rides it through
 * `registerUpgrade`, so two rows can no longer disagree about which port is
 * live — which is exactly the bug the old `Number(process.env.MOUMANTAI_PORT ??
 * config.port ?? 3000) || 3000` line hid: `port: 0` (an OS-assigned port) fell
 * through the `||` and silently became 3000.
 *
 * The live Cordis validation schema (`DeviceServerRowConfig`, exported as
 * `Config`) lives in `./settings.ts` in Schemastery so the row schema and
 * volatile `dsh-settings` projection have one single source of truth.
 *
 * @module @moumantai/device-server/config
 */

/** v1's handshake budget: one round trip on a bad LAN, not more. */
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000

/** v1's sliding rate-limit window for user turns. */
export const RATE_LIMIT_WINDOW_MS = 30_000

/**
 * The subset of the row config an OPERATOR turns, exposed as volatile fields
 * on the `mmt-device-server` row in `@deepseek-ai/dsh-settings` (decision D1).
 *
 * Every key here is read at the moment it is used — per upgrade, per
 * handshake, per frame — so a live edit via `ctx.settings` or the profile
 * `cordis.patch.yml` takes effect on the next connection with no restart.
 * Everything else on {@link DeviceServerConfig} is read once at construction
 * (`maxPayload` is a `WebSocketServer` argument, `path` is an upgrade route) or
 * is a per-invocation switch rather than a preference (`devMode`).
 */
export interface DeviceServerKnobs {
  /** Gate connections on the device allowlist. */
  pairingRequired: boolean
  /** Browser origins allowed to open the device socket. */
  allowedOrigins: string[]
  /** How long a socket may stay unbound before it is closed. */
  handshakeTimeoutMs: number
  /** How many sockets may be mid-handshake at once. */
  maxUnauthenticatedSockets: number
  /** Cap on a pre-handshake frame. */
  maxHelloBytes: number
  /** How many frames may queue behind an in-flight pairing gate. */
  maxPreAuthFrames: number
  /** How many bytes those queued frames may total. */
  maxPreAuthBytes: number
  /** Per-device budgets over {@link RATE_LIMIT_WINDOW_MS}. */
  rateLimit: {
    turnsPer30s: number
    actionsPer30s: number
    viewsPer30s: number
    fetchesPer30s: number
    resetsPer30s: number
  }
}

/**
 * The one defaults table.
 *
 * Both Schemastery schemas in `./settings.ts` (`DeviceServerRowConfig` and
 * `DeviceServerSettingsSchema`) read it so resetting a field in the settings
 * layer always lands on the exact same value as an untouched row.
 */
export const DEVICE_SERVER_DEFAULTS: DeviceServerKnobs = {
  pairingRequired: true,
  allowedOrigins: [],
  handshakeTimeoutMs: DEFAULT_HANDSHAKE_TIMEOUT_MS,
  maxUnauthenticatedSockets: 64,
  maxHelloBytes: 256 * 1024,
  maxPreAuthFrames: 8,
  maxPreAuthBytes: 256 * 1024,
  rateLimit: {
    turnsPer30s: 5,
    actionsPer30s: 30,
    viewsPer30s: 60,
    fetchesPer30s: 30,
    resetsPer30s: 5,
  },
}

/** Plain (non-volatile) row config shape for `mmt-device-server`. */
export interface DeviceServerConfig extends DeviceServerKnobs {
  /** Upgrade path on the root web server (`/` default; `/ws` registered beside it). */
  path: string
  /** Send `dev_mode_enabled` in the handshake reply (`MOUMANTAI_DEV=1`). */
  devMode: boolean
  /** How long a chat lease waits for claim / dispose waits for sockets to close. */
  idleWaitMs: number
  /** Hard cap `ws` enforces on an inbound frame. */
  maxPayload: number
  /** Outbound buffer over which disposable frames are dropped and marked dirty. */
  backpressureThresholdBytes: number
  /** How long after a scope change the neighbouring apps' faces are warmed. */
  neighbourDebounceMs: number
}
