/**
 * One FIFO per key: a key's work starts once all its earlier work has settled,
 * fulfilled or rejected, and different keys never wait on each other.
 *
 * @module @moumantai/runtime/app/keyed-fifo
 */

/** What {@link createKeyedFifo} returns. */
export interface KeyedFifo {
  /**
   * Queue `work` behind everything already queued on `key`.
   * @returns what `work` returns; its rejection is the caller's and never stalls the queue.
   */
  run<T>(key: string, work: () => Promise<T>): Promise<T>
  /** Whether anything is queued or running on `key`. */
  has(key: string): boolean
  /** Every key with work queued or running. */
  keys(): IterableIterator<string>
}

/** An empty set of queues. */
export function createKeyedFifo(): KeyedFifo {
  const tails = new Map<string, Promise<void>>()
  return {
    run<T>(key: string, work: () => Promise<T>): Promise<T> {
      const run = (tails.get(key) ?? Promise.resolve()).then(work)
      const tail = run.then(
        () => undefined,
        () => undefined,
      )
      tails.set(key, tail)
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key)
      })
      return run
    },
    has: (key) => tails.has(key),
    keys: () => tails.keys(),
  }
}
