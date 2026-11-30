/**
 * `mmtDevices` — the device allowlist and the enrollment window.
 *
 * Pairing is **closed by default**, and the rule that makes that survivable is
 * v1's reject-and-forget: an unknown device is recorded as `pending` only while
 * an enrollment window is open. Outside a window it is refused and NO row is
 * written, so a host on a hostile LAN cannot be made to accumulate rows by
 * whatever is port-scanning it.
 *
 * The window is one expiry instant in the control domain rather than v1's
 * `<home>/pairing-window` file: the host is the only writer now (the CLI asks
 * it over the admin API), so there is no cross-process state left to keep on
 * disk — and no filesystem hot-path cache to invalidate.
 *
 * This row belongs to the MINI-APP plane's persistence layer, not to the shell:
 * the device server and the admin realm both read it, and neither may own it.
 *
 * @module @moumantai/runtime/devices
 */
import { Context, Service } from '@deepseek-ai/cordis'
import type { z } from 'zod'
import type { ControlDomainHandle } from '../control-store.ts'
import type { deviceProfileSchema, deviceSchema } from '../domains/index.ts'
import { deviceCode, matchDevice } from './code.ts'
import { DeviceCodeAmbiguousError, DeviceUnknownError } from './errors.ts'
import { pruneVictims, type PruneSelector } from './prune.ts'
import {
  DevicesRowConfig,
  MAX_WINDOW_MINUTES,
  MIN_WINDOW_MINUTES,
  type DevicesRowConfigValue,
} from './window.ts'

export { deviceCode, matchDevice, DEVICE_CODE_LENGTH } from './code.ts'
export { DeviceCodeAmbiguousError, DeviceUnknownError } from './errors.ts'
export { pruneVictims, DEFAULT_PRUNE_DAYS } from './prune.ts'
export type { PruneSelector } from './prune.ts'
export {
  DEFAULT_WINDOW_MINUTES,
  DEVICES_NAMESPACE,
  DevicesRowConfig,
  DevicesSettingsSchema,
  MAX_WINDOW_MINUTES,
  MIN_WINDOW_MINUTES,
} from './window.ts'
export type { DevicesRowConfigValue, DevicesSettings } from './window.ts'

/** One known device, as the control domain stores it. */
export type DeviceRow = z.infer<typeof deviceSchema>

/** What a device declared about its screen. */
export type DeviceProfileRow = z.infer<typeof deviceProfileSchema>

/** Pairing state of one device. */
export type DeviceState = DeviceRow['state']

/**
 * What the connection gate decided.
 *
 * `pending` and `rejected` both refuse the socket; they differ in whether a row
 * was written, which is the whole point of the enrollment window.
 */
export type GateVerdict = 'approved' | 'pending' | 'rejected'

/** What a handshake tells the store about the device. */
export interface DeviceSeen {
  deviceId: string
  profile?: DeviceProfileRow
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtDevices: MmtDevices
  }
}

/** The single record key the enrollment window lives under. */
const WINDOW_KEY = 'window'

export class MmtDevices extends Service {
  static inject = ['mmtControlStore']
  static Config = DevicesRowConfig

  private readonly control: ControlDomainHandle
  private readonly config: DevicesRowConfigValue

  constructor(ctx: Context, config?: DevicesRowConfigValue) {
    super(ctx, 'mmtDevices')
    this.control = ctx.mmtControlStore.domain
    this.config = config ?? DevicesRowConfig({})
  }

  /**
   * How long `device pair` opens the enrollment window for when it is given no
   * `--minutes`.
   *
   * Read per call from the volatile Cordis config reference, so an operator's
   * edit via `ctx.settings` or the profile patch is in force for the next
   * `device pair` with no restart.
   */
  get defaultWindowMinutes(): number {
    return this.config.defaultWindowMinutes.get()
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /** Every known device, oldest first seen first. */
  list(): DeviceRow[] {
    return [...this.rows().values()].sort((a, b) => a.firstSeenAt - b.firstSeenAt)
  }

  /** One device by its full id. */
  get(deviceId: string): DeviceRow | undefined {
    return this.control.table('devices').get(deviceId)
  }

  /**
   * Resolve a `<code|device-id>` token to exactly one row.
   *
   * @param token - a full device id, or the four-character code.
   * @returns the row.
   * @throws {DeviceUnknownError} when nothing matches.
   * @throws {DeviceCodeAmbiguousError} when a code matches more than one row.
   */
  resolve(token: string): DeviceRow {
    const matches = matchDevice(this.rows().keys(), token)
    if (matches.length === 0) throw new DeviceUnknownError(token)
    if (matches.length > 1) throw new DeviceCodeAmbiguousError(token, matches)
    return this.control.table('devices').get(matches[0]!)!
  }

  /** The four-character code for a device id. */
  code(deviceId: string): string {
    return deviceCode(deviceId)
  }

  // -------------------------------------------------------------------------
  // The connection gate
  // -------------------------------------------------------------------------

  /**
   * Decide one handshake, and record what the decision allows.
   *
   * `approved` refreshes `lastSeenAt` and the cached profile. `pending` writes
   * (or keeps) a pending row, which is what makes the device show up in
   * `moumantai device list` with a code to approve. `rejected` writes NOTHING —
   * an unknown device outside an enrollment window leaves no trace.
   *
   * @param seen - the device id and what it declared about itself.
   * @param pairingRequired - the device server's `pairingRequired` config.
   * @param now - injectable clock.
   * @returns the verdict; only `approved` may proceed.
   */
  async gate(seen: DeviceSeen, pairingRequired: boolean, now = Date.now()): Promise<GateVerdict> {
    const existing = this.get(seen.deviceId)

    if (!pairingRequired) {
      // Pairing off: every device is admitted, and it is recorded as approved so
      // turning pairing back on does not lock out the devices already in use.
      await this.upsert(seen, existing, 'approved', now)
      return 'approved'
    }

    if (existing?.state === 'approved') {
      await this.upsert(seen, existing, 'approved', now)
      return 'approved'
    }
    if (existing?.state === 'revoked') {
      // Keep the row (label, focus, history) but refuse and do not resurrect it
      // as pending: revocation is an operator decision, not a stale flag.
      await this.upsert(seen, existing, 'revoked', now)
      return 'rejected'
    }
    if (this.windowUntil(now) === null) return 'rejected'

    await this.upsert(seen, existing, 'pending', now)
    return 'pending'
  }

  /**
   * Record what a device is looking at, so a reconnect bootstraps the same
   * screen without the client having to remember (server-SSOT, v1 parity).
   *
   * @param deviceId - the device.
   * @param focus - the scope and optional face it reported.
   * @param now - injectable clock.
   */
  async noteFocus(
    deviceId: string,
    focus: { scope: string; faceId?: string },
    now = Date.now(),
  ): Promise<void> {
    const row = this.get(deviceId)
    if (row === undefined) return
    await this.control.table('devices').put(deviceId, {
      ...row,
      lastActiveScope: focus.scope,
      ...(focus.faceId === undefined ? {} : { lastActiveFace: focus.faceId }),
      lastSeenAt: now,
    })
  }

  // -------------------------------------------------------------------------
  // Operator commands
  // -------------------------------------------------------------------------

  /**
   * Approve a device the host has heard from.
   *
   * The token must MATCH an existing row. It used to fall back to treating an
   * unmatched token as a device id and writing a permanent `approved` row for
   * it, which turned a typo (`device approve AB1`) into an allowlist entry for
   * a device that does not exist and can never be told apart from a real one —
   * and `revoke`, `rename` and `forget` all refuse an unmatched token, so it
   * was not even consistent. There is no pre-approval path: the enrollment
   * window is how a device the host has never seen becomes approvable, and it
   * records the `pending` row this call then flips (v1's `cmdDeviceApprove`
   * refuses an unmatched token too).
   *
   * @param token - full device id, or the four-character code.
   * @param name - optional label.
   * @returns the stored row.
   * @throws {DeviceUnknownError} when nothing matches.
   * @throws {DeviceCodeAmbiguousError} when a code matches more than one row.
   */
  async approve(token: string, name?: string): Promise<DeviceRow> {
    return this.patch(token, (row) => ({
      ...row,
      state: 'approved',
      ...(name === undefined ? {} : { label: name }),
    }))
  }

  /** Revoke a device: the row stays, the next connect is refused. */
  async revoke(token: string): Promise<DeviceRow> {
    return this.patch(token, (row) => ({ ...row, state: 'revoked' }))
  }

  /** Rename a device. */
  async rename(token: string, name: string): Promise<DeviceRow> {
    return this.patch(token, (row) => ({ ...row, label: name }))
  }

  /**
   * Delete the row outright. The device returns as `pending` if it reconnects
   * during an enrollment window, and is refused silently outside one.
   *
   * @param token - full device id, or the four-character code.
   * @returns whether a row was removed.
   * @throws {DeviceCodeAmbiguousError} when a code matches more than one row.
   */
  async forget(token: string): Promise<boolean> {
    const matches = matchDevice(this.rows().keys(), token)
    if (matches.length > 1) throw new DeviceCodeAmbiguousError(token, matches)
    if (matches.length === 0) return false
    await this.control.table('devices').delete(matches[0]!)
    return true
  }

  /**
   * Drop device rows.
   *
   * The predicate lives in `./prune.ts` and is shared with the CLI, which
   * previews the count before it asks the user to confirm — a confirmation that
   * counts differently from the delete is worse than none.
   *
   * @param selector - `all`, `unpaired`, and/or `olderThanDays`; empty means
   *   "aged out", which is what housekeeping wants.
   * @param now - injectable clock.
   * @returns how many rows were removed.
   */
  async prune(selector: PruneSelector = {}, now = Date.now()): Promise<number> {
    const victims = pruneVictims(this.list(), selector, now)
    for (const row of victims) await this.control.table('devices').delete(row.deviceId)
    return victims.length
  }

  // -------------------------------------------------------------------------
  // The enrollment window
  // -------------------------------------------------------------------------

  /**
   * Open the window for `minutes`; `0` or less closes it.
   *
   * `minutes` is clamped to {@link MAX_WINDOW_MINUTES} (one day). An enrollment
   * window is the one interval in which an unknown device on the LAN can write
   * a row here, so `--minutes 999999` is not an operator preference, it is
   * pairing permanently open — and a `NaN` or an `Infinity` from a hand-rolled
   * parser would store an invalid instant that `windowUntil` then reads as
   * "closed", silently.
   *
   * @param minutes - how long unknown devices may register as pending.
   * @param now - injectable clock.
   * @returns the expiry instant, or `null` when the call closed the window.
   */
  async openWindow(minutes: number, now = Date.now()): Promise<Date | null> {
    if (!Number.isFinite(minutes) || minutes <= 0) {
      await this.closeWindow()
      return null
    }
    const bounded = Math.min(Math.max(Math.round(minutes), MIN_WINDOW_MINUTES), MAX_WINDOW_MINUTES)
    const until = new Date(now + bounded * 60_000)
    await this.control.table('pairing_window').put(WINDOW_KEY, { until: until.toISOString() })
    return until
  }

  /** Close the window now (idempotent). */
  async closeWindow(): Promise<void> {
    await this.control.table('pairing_window').delete(WINDOW_KEY)
  }

  /**
   * The expiry while a window is open.
   *
   * @param now - injectable clock.
   * @returns the expiry, or `null` when no window is open or it has passed.
   */
  windowUntil(now = Date.now()): Date | null {
    const row = this.control.table('pairing_window').get(WINDOW_KEY)
    if (row === undefined) return null
    const until = new Date(row.until)
    if (Number.isNaN(until.getTime()) || until.getTime() <= now) return null
    return until
  }

  // -------------------------------------------------------------------------

  private rows(): Map<string, DeviceRow> {
    return new Map(this.control.table('devices').entries())
  }

  private async upsert(
    seen: DeviceSeen,
    existing: DeviceRow | undefined,
    state: DeviceState,
    now: number,
  ): Promise<DeviceRow> {
    const next: DeviceRow = {
      deviceId: seen.deviceId,
      state,
      label: existing?.label ?? '',
      ...(existing?.lastActiveScope === undefined
        ? {}
        : { lastActiveScope: existing.lastActiveScope }),
      ...(existing?.lastActiveFace === undefined
        ? {}
        : { lastActiveFace: existing.lastActiveFace }),
      ...(seen.profile === undefined
        ? existing?.cachedProfile === undefined
          ? {}
          : { cachedProfile: existing.cachedProfile }
        : { cachedProfile: seen.profile }),
      firstSeenAt: existing?.firstSeenAt ?? now,
      lastSeenAt: now,
    }
    await this.control.table('devices').put(seen.deviceId, next)
    return next
  }

  private async patch(token: string, mutate: (row: DeviceRow) => DeviceRow): Promise<DeviceRow> {
    const row = this.resolve(token)
    const next = mutate(row)
    await this.control.table('devices').put(next.deviceId, next)
    return next
  }
}

export default MmtDevices
