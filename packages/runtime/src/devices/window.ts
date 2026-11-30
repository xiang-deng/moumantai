/**
 * The enrollment window's bounds, its default, and the settings namespace that
 * publishes that default (decision D1).
 *
 * Split out of `./index.ts` so the schemastery schema can name the same bounds
 * the store clamps to without the two files importing each other: `index.ts`
 * re-exports everything here, so nothing about the package's public surface
 * moved.
 *
 * The namespace carries exactly one knob — how long `moumantai device pair`
 * leaves the window open when the operator does not say. It belongs to the host
 * rather than to the CLI because the window is host state: the CLI asks the
 * admin realm to open it, and a default baked into the client would be a second
 * opinion about a value only the host can act on. Retention is deliberately NOT
 * here: `device prune` and `db prune` take an explicit `--older-than-days`,
 * which is v1's behaviour and keeps a destructive default out of a config file.
 *
 * @module @moumantai/runtime/devices/window
 */
import z from '@deepseek-ai/schemastery'

/** Shortest enrollment window `openWindow` will open (below this, use `0`). */
export const MIN_WINDOW_MINUTES = 1

/** Longest enrollment window. Beyond a day, pairing is simply open. */
export const MAX_WINDOW_MINUTES = 1_440

/**
 * v1's enrollment window: long enough to walk over to the other device, short
 * enough that forgetting to close it is not a standing invitation to the LAN.
 */
export const DEFAULT_WINDOW_MINUTES = 5

/** The settings namespace (entry id) this module owns in the active profile. */
export const DEVICES_NAMESPACE = 'mmt-devices'

/** The operator-facing shape of the namespace. */
export interface DevicesSettings {
  /** Minutes `device pair` opens the window for when `--minutes` is omitted. */
  defaultWindowMinutes: number
}

/** Runtime schema for plain validation / unit tests. */
export const DevicesSettingsSchema: z<DevicesSettings> = z.object({
  defaultWindowMinutes: z
    .natural()
    .max(MAX_WINDOW_MINUTES)
    .default(DEFAULT_WINDOW_MINUTES)
    .description(
      'How long `moumantai device pair` leaves the enrollment window open when it is given no ' +
        '--minutes. 0 means the window is not opened at all unless the command names a length.',
    ),
})

/** Row Config schema projected into `ctx.settings` by `@deepseek-ai/dsh-settings`. */
export const DevicesRowConfig = z.object({
  defaultWindowMinutes: z
    .natural()
    .max(MAX_WINDOW_MINUTES)
    .default(DEFAULT_WINDOW_MINUTES)
    .volatile()
    .description(
      'How long `moumantai device pair` leaves the enrollment window open when it is given no ' +
        '--minutes. 0 means the window is not opened at all unless the command names a length.',
    ),
})

export type DevicesRowConfigValue = ReturnType<typeof DevicesRowConfig>
