/**
 * Which device rows a prune deletes.
 *
 * A pure predicate, in its own module, because it has TWO callers that must not
 * disagree: {@link MmtDevices.prune} deletes with it, and `moumantai device
 * prune` previews the count with it before asking the user to confirm. A
 * confirmation that says "delete 3 devices" and then deletes 11 is worse than
 * no confirmation at all.
 *
 * @module @moumantai/runtime/devices/prune
 */
import type { z } from 'zod'
import type { deviceSchema } from '../domains/index.ts'

type DeviceRow = z.infer<typeof deviceSchema>

/** Default retention when a prune names no selector at all. */
export const DEFAULT_PRUNE_DAYS = 30

/**
 * What to prune. v1's three flags, and at least one of them is meaningful:
 * an empty selector falls back to "aged out", which is what the periodic
 * housekeeping call wants.
 */
export interface PruneSelector {
  /** Every row, approved ones included. The explicit wipe. */
  all?: boolean
  /** Every row that is not `approved` (pending and revoked), regardless of age. */
  unpaired?: boolean
  /** Rows not seen for this many days. */
  olderThanDays?: number
}

/**
 * The rows a prune would delete.
 *
 * Approved devices are never pruned by AGE: a watch that spends a month in a
 * drawer must not silently need re-approval. `all` is the one selector that
 * takes them, and it exists precisely so that wiping the allowlist is a thing
 * the user has to ask for by name.
 *
 * @param rows - every known device.
 * @param selector - what to prune.
 * @param now - injectable clock.
 * @returns the victims, in input order.
 */
export function pruneVictims(
  rows: readonly DeviceRow[],
  selector: PruneSelector = {},
  now = Date.now(),
): DeviceRow[] {
  if (selector.all === true) return [...rows]
  const wantUnpaired = selector.unpaired === true
  const days = selector.olderThanDays ?? (wantUnpaired ? undefined : DEFAULT_PRUNE_DAYS)
  const cutoff = days === undefined ? undefined : now - days * 24 * 60 * 60 * 1000
  return rows.filter((row) => {
    if (row.state === 'approved') return false
    if (wantUnpaired) return true
    return cutoff !== undefined && row.lastSeenAt < cutoff
  })
}
