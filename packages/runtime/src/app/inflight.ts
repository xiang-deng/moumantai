/**
 * In-flight work an app's teardown must outlive.
 *
 * A data plane's disposer closes a sqlite handle. On Windows a handle that is
 * still open when the installer renames the file is a hard `EBUSY`, not a
 * transient one (P10), so "close the db" has to mean "close it *after* the last
 * write settles" — and nothing else in the plane knows what is currently
 * writing. Every async producer that touches the app's database therefore hands
 * its promise to `track`, and the disposer drains the set before closing.
 *
 * Deliberately not an `AbortController`: this is not cancellation. A tool call
 * that has already written half a transaction must be allowed to finish it; the
 * cancellation path is `RefreshContext.signal` and the tool's own `exec.signal`,
 * which are about not STARTING more work.
 *
 * @module @moumantai/runtime/app/inflight
 */

/** A tracker handed to one app generation. */
export interface Inflight {
  /**
   * Keep a promise alive across disposal.
   * @param promise - work that touches the app's data.
   * @returns the same promise, so callers can wrap in place.
   */
  track<T>(promise: Promise<T>): Promise<T>
  /** Resolve once nothing is in flight. Re-checks: a run may enqueue another. */
  settle(): Promise<void>
  /** How much work is outstanding. For tests and diagnostics. */
  readonly size: number
}

/** A fresh tracker. One per app generation — never shared across a swap. */
export function createInflight(): Inflight {
  const pending = new Set<Promise<unknown>>()
  return {
    track<T>(promise: Promise<T>): Promise<T> {
      // `finally` returns a NEW promise, and that is the one the set must hold:
      // deleting the original would leave the settled-callback's copy tracked
      // forever, which is the classic version of this leak.
      const tracked = promise.finally(() => {
        pending.delete(tracked)
      })
      pending.add(tracked)
      return tracked
    },
    async settle(): Promise<void> {
      while (pending.size) await Promise.allSettled([...pending])
    },
    get size(): number {
      return pending.size
    },
  }
}
