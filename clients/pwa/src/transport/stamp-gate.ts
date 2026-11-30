/**
 * Stamp arbitration for the stamped server frames.
 *
 * Every projected resource carries a `Stamp` (`epoch` per server process,
 * `generation` per binding, `revision` per publication). Three verdicts:
 *
 * - `apply` — the frame is the next one; take it.
 * - `stale` — an older or already-applied revision (out-of-order delivery, or
 *   a re-broadcast after a supersede); drop it.
 * - `gap`   — revisions were skipped. A resource that publishes *deltas*
 *   (chat) must re-request a snapshot; a resource whose every frame IS a full
 *   snapshot (`AppListMsg`, `FaceUpdateMsg`) can simply apply the newer frame,
 *   because nothing was lost by missing the intermediate ones.
 *
 * A changed `epoch` or `generation` resets the sequence: the server restarted
 * or rebound the resource, so its first frame is authoritative by definition.
 *
 * `Stamp` fields are `uint64`, which protobuf-es models as `bigint`.
 */

/** The wire `Stamp`, as protobuf-es models it. */
export interface WireStamp {
  epoch: bigint
  generation: bigint
  revision: bigint
}

/** What to do with a stamped frame. */
export type StampVerdict = 'apply' | 'stale' | 'gap'

/**
 * Compare an incoming stamp against the last one applied for the resource.
 *
 * @param prev - the last applied stamp, or `undefined` if none was.
 * @param next - the incoming stamp, or `undefined` when the server sent none.
 * @returns the verdict for `next`.
 */
export function stampVerdict(
  prev: WireStamp | undefined,
  next: WireStamp | undefined,
): StampVerdict {
  // An unstamped frame cannot be arbitrated. Servers that do not stamp a
  // resource yet must keep working, so take it.
  if (next === undefined) return 'apply'
  if (prev === undefined) return 'apply'
  if (prev.epoch !== next.epoch || prev.generation !== next.generation) return 'apply'
  if (next.revision <= prev.revision) return 'stale'
  if (next.revision > prev.revision + 1n) return 'gap'
  return 'apply'
}

/**
 * Per-resource stamp memory.
 *
 * Keys are opaque resource strings (`'catalog'`, `` `face:${appId}/${faceId}` ``).
 * `admit` records the stamp for every verdict except `stale`, so a `gap` on a
 * full-snapshot resource advances the sequence rather than wedging it.
 */
export class StampGate {
  private readonly seen = new Map<string, WireStamp>()

  /**
   * Arbitrate one frame and remember its stamp unless it was stale.
   * @param key - resource key.
   * @param stamp - the frame's stamp, or `undefined` when unstamped.
   * @returns the verdict.
   */
  admit(key: string, stamp: WireStamp | undefined): StampVerdict {
    const verdict = stampVerdict(this.seen.get(key), stamp)
    if (verdict !== 'stale' && stamp !== undefined) this.seen.set(key, stamp)
    return verdict
  }

  /** The last stamp applied for `key`, if any. */
  peek(key: string): WireStamp | undefined {
    return this.seen.get(key)
  }

  /**
   * Forget everything — the app does this when it tears its transport down.
   * A plain reconnect needs no reset: a restarted host has a new `epoch`,
   * which every verdict already treats as authoritative.
   */
  reset(): void {
    this.seen.clear()
  }
}

/** Resource key for the app catalog (`AppListMsg`). */
export const CATALOG_KEY = 'catalog'

/** Resource key for one app's face (`FaceUpdateMsg`). */
export function faceKey(appId: string, faceId: string): string {
  return `face:${appId}/${faceId}`
}
