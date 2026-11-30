/**
 * The `mmt-device-server` live settings schema (decision D1).
 *
 * Every knob an operator turns on the shell is declared `.volatile()` on
 * {@link DeviceServerRowConfig} so `@deepseek-ai/dsh-settings` projects it
 * directly into a live settings form keyed by the row id (`mmt-device-server`),
 * persisted in the active profile's `cordis.patch.yml`:
 *
 *  - **Provenance.** `ctx.settings.describe()` reports the schema default, the
 *    composition `base` (the row's inherited `config:` block) and the profile
 *    override (`user`) separately, so `moumantai config show` says WHERE a
 *    value came from instead of only what it is.
 *  - **Live edit.** `@deepseek-ai/dsh-hmr` watches `cordis.patch.yml` and
 *    applies volatile edits via `loader/volatile-update`; every key here is
 *    read at the moment it is used, so turning pairing back on takes effect on
 *    the next handshake with no restart.
 *  - **One schema.** `DeviceServerRowConfig` (exported as `Config`) is the
 *    single Cordis row validator, and both it and `DeviceServerSettingsSchema`
 *    read {@link DEVICE_SERVER_DEFAULTS} so defaults can never drift.
 *
 * @module @moumantai/device-server/settings
 */
import z from '@deepseek-ai/schemastery'
import {
  DEVICE_SERVER_DEFAULTS,
  type DeviceServerConfig,
  type DeviceServerKnobs,
} from './config.ts'
import type { RateLimits } from './rate-limit.ts'

/** The settings namespace (entry id) this package owns in the active profile. */
export const DEVICE_SERVER_NAMESPACE = 'mmt-device-server'

/** The operator-facing shape of the namespace. */
export type DeviceServerSettings = DeviceServerKnobs

/**
 * A whole number of at least 1 — the row's zod `.int().positive()`. `natural()`
 * alone admits 0, which the row refuses, and a `0` here meant "time out every
 * handshake at once" or "no turns, ever" rather than a configuration error.
 */
function positive(): z<number> {
  return z.natural().min(1)
}

const RateLimitSchema = z
  .object({
    turnsPer30s: positive().default(DEVICE_SERVER_DEFAULTS.rateLimit.turnsPer30s),
    actionsPer30s: positive().default(DEVICE_SERVER_DEFAULTS.rateLimit.actionsPer30s),
    viewsPer30s: positive().default(DEVICE_SERVER_DEFAULTS.rateLimit.viewsPer30s),
    fetchesPer30s: positive().default(DEVICE_SERVER_DEFAULTS.rateLimit.fetchesPer30s),
    resetsPer30s: positive().default(DEVICE_SERVER_DEFAULTS.rateLimit.resetsPer30s),
  })
  .description('Per-device budgets over a 30 s sliding window, keyed by device id.')

/** Runtime schema for plain validation / unit tests. */
export const DeviceServerSettingsSchema: z<DeviceServerSettings> = z.object({
  pairingRequired: z
    .boolean()
    .default(DEVICE_SERVER_DEFAULTS.pairingRequired)
    .description('Refuse a device that is not on the allowlist.'),
  allowedOrigins: z
    .array(z.string())
    .default([...DEVICE_SERVER_DEFAULTS.allowedOrigins])
    .description(
      'Browser origins allowed to open the device socket. Empty means "the host the client ' +
        'already reached us on, plus loopback"; "*" turns the check off. A client with no Origin ' +
        'header is native and is always allowed.',
    ),
  handshakeTimeoutMs: positive()
    .default(DEVICE_SERVER_DEFAULTS.handshakeTimeoutMs)
    .description('How long a socket may stay unbound before it is closed.'),
  maxUnauthenticatedSockets: positive()
    .default(DEVICE_SERVER_DEFAULTS.maxUnauthenticatedSockets)
    .description('How many sockets may be mid-handshake at once.'),
  maxHelloBytes: positive()
    .default(DEVICE_SERVER_DEFAULTS.maxHelloBytes)
    .description('Largest accepted pre-handshake frame.'),
  maxPreAuthFrames: positive()
    .default(DEVICE_SERVER_DEFAULTS.maxPreAuthFrames)
    .description('How many frames may queue behind an in-flight pairing gate.'),
  maxPreAuthBytes: positive()
    .default(DEVICE_SERVER_DEFAULTS.maxPreAuthBytes)
    .description('How many bytes those queued frames may total.'),
  rateLimit: RateLimitSchema,
})

/**
 * Cordis row Config schema for `mmt-device-server`.
 *
 * Operator knobs are marked `.volatile()` so `@deepseek-ai/dsh-settings`
 * projects them directly into a live settings form keyed by the row id
 * (`mmt-device-server`), and edits apply live via `loader/volatile-update`
 * without restarting the device socket.
 */
export const DeviceServerRowConfig = z.object({
  path: z.string().pattern(/^\//).default('/'),
  devMode: z.boolean().default(false),
  idleWaitMs: positive().default(2_000),
  maxPayload: positive().default(2 * 1024 * 1024),
  backpressureThresholdBytes: positive().default(1024 * 1024),
  neighbourDebounceMs: z.natural().default(150),
  pairingRequired: z
    .boolean()
    .default(DEVICE_SERVER_DEFAULTS.pairingRequired)
    .volatile()
    .description('Refuse a device that is not on the allowlist.'),
  allowedOrigins: z
    .array(z.string())
    .default([...DEVICE_SERVER_DEFAULTS.allowedOrigins])
    .volatile()
    .description(
      'Browser origins allowed to open the device socket. Empty means "the host the client ' +
        'already reached us on, plus loopback"; "*" turns the check off. A client with no Origin ' +
        'header is native and is always allowed.',
    ),
  handshakeTimeoutMs: positive()
    .default(DEVICE_SERVER_DEFAULTS.handshakeTimeoutMs)
    .volatile()
    .description('How long a socket may stay unbound before it is closed.'),
  maxUnauthenticatedSockets: positive()
    .default(DEVICE_SERVER_DEFAULTS.maxUnauthenticatedSockets)
    .volatile()
    .description('How many sockets may be mid-handshake at once.'),
  maxHelloBytes: positive()
    .default(DEVICE_SERVER_DEFAULTS.maxHelloBytes)
    .volatile()
    .description('Largest accepted pre-handshake frame.'),
  maxPreAuthFrames: positive()
    .default(DEVICE_SERVER_DEFAULTS.maxPreAuthFrames)
    .volatile()
    .description('How many frames may queue behind an in-flight pairing gate.'),
  maxPreAuthBytes: positive()
    .default(DEVICE_SERVER_DEFAULTS.maxPreAuthBytes)
    .volatile()
    .description('How many bytes those queued frames may total.'),
  rateLimit: RateLimitSchema.volatile(),
})

export type DeviceServerRowConfigValue = ReturnType<typeof DeviceServerRowConfig>

/** Read a plain snapshot of the volatile knobs from the live row config. */
export function liveKnobsOf(config: DeviceServerRowConfigValue): DeviceServerSettings {
  const rate = config.rateLimit.get()
  return {
    pairingRequired: config.pairingRequired.get(),
    allowedOrigins: [...config.allowedOrigins.get()],
    handshakeTimeoutMs: config.handshakeTimeoutMs.get(),
    maxUnauthenticatedSockets: config.maxUnauthenticatedSockets.get(),
    maxHelloBytes: config.maxHelloBytes.get(),
    maxPreAuthFrames: config.maxPreAuthFrames.get(),
    maxPreAuthBytes: config.maxPreAuthBytes.get(),
    rateLimit: {
      turnsPer30s: rate?.turnsPer30s ?? DEVICE_SERVER_DEFAULTS.rateLimit.turnsPer30s,
      actionsPer30s: rate?.actionsPer30s ?? DEVICE_SERVER_DEFAULTS.rateLimit.actionsPer30s,
      viewsPer30s: rate?.viewsPer30s ?? DEVICE_SERVER_DEFAULTS.rateLimit.viewsPer30s,
      fetchesPer30s: rate?.fetchesPer30s ?? DEVICE_SERVER_DEFAULTS.rateLimit.fetchesPer30s,
      resetsPer30s: rate?.resetsPer30s ?? DEVICE_SERVER_DEFAULTS.rateLimit.resetsPer30s,
    },
  }
}

/**
 * Project a parsed row config onto the namespace's `base` layer.
 *
 * The row IS the composition layer: whatever `cordis.patch.yml` (or a test
 * overlay) set for these keys resolves below the user document and above the
 * schema defaults. Cordis validates the row against zod before construction, so
 * what arrives here is already complete — which is exactly what makes it a
 * usable `base`, and why an untouched key reports `base` rather than `default`
 * in `config show`.
 *
 * @param config - the parsed row config.
 * @returns the base layer for {@link DEVICE_SERVER_NAMESPACE}.
 */
export function knobsOf(config: DeviceServerConfig): DeviceServerSettings {
  return {
    pairingRequired: config.pairingRequired,
    allowedOrigins: [...config.allowedOrigins],
    handshakeTimeoutMs: config.handshakeTimeoutMs,
    maxUnauthenticatedSockets: config.maxUnauthenticatedSockets,
    maxHelloBytes: config.maxHelloBytes,
    maxPreAuthFrames: config.maxPreAuthFrames,
    maxPreAuthBytes: config.maxPreAuthBytes,
    rateLimit: { ...config.rateLimit },
  }
}

/**
 * The limiter's per-kind ceilings, from the namespace's `rateLimit` block.
 *
 * Two vocabularies meet here on purpose: the settings document names the budget
 * after what an operator recognises (`turnsPer30s`), the limiter names it after
 * the message class it charges (`turn`). One mapping, in one place.
 *
 * @param settings - the resolved namespace value.
 * @returns the allowance per {@link RateKind}.
 */
export function limitsOf(settings: DeviceServerSettings): RateLimits {
  return {
    turn: settings.rateLimit.turnsPer30s,
    action: settings.rateLimit.actionsPer30s,
    view: settings.rateLimit.viewsPer30s,
    fetch: settings.rateLimit.fetchesPer30s,
    reset: settings.rateLimit.resetsPer30s,
  }
}
