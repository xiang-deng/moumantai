/**
 * The per-agent tap queue.
 *
 * DSH provides no back-pressure of its own: `commands.execute` takes no turn
 * lock and interleaves its two log events straight into an open turn (P12,
 * confirmed from source). Serializing taps against a running turn is therefore
 * Moumantai's job, and this is where it lives — a FIFO per chat scope, bounded,
 * with a cancellation hook for the app-update drain.
 *
 * Bounded because the alternative is worse: a user tapping a busy app would
 * otherwise accumulate an unbounded backlog that all fires at once when the
 * turn ends. The (queueDepth)th outstanding tap is refused with `busy`, which
 * the client shows as "try again", instead of being silently deferred.
 */

/** One tap's place in line. */
export interface QueueSlot {
  /** The app the tap belongs to; the update drain cancels by app. */
  readonly appId: string
  /** True once this slot's task has started. */
  running: boolean
  /** Set by an app update that arrived while this slot was still waiting. */
  cancelled: boolean
}

export class UiActionQueue {
  private readonly chains = new Map<string, Promise<void>>()
  private readonly slots = new Map<string, Set<QueueSlot>>()

  constructor(private readonly depth: number) {}

  /** Outstanding taps on a scope, the running one included. */
  size(scope: string): number {
    return this.slots.get(scope)?.size ?? 0
  }

  /**
   * Queue one tap behind every earlier tap on the same scope.
   *
   * @returns the task's result, or `undefined` when the queue is full — the
   *   caller turns that into `busy`.
   */
  run<T>(
    scope: string,
    appId: string,
    task: (slot: QueueSlot) => Promise<T>,
  ): Promise<T> | undefined {
    const slots = this.slots.get(scope) ?? new Set<QueueSlot>()
    if (slots.size >= this.depth) return undefined
    this.slots.set(scope, slots)
    const slot: QueueSlot = { appId, running: false, cancelled: false }
    slots.add(slot)

    const start = () => {
      slot.running = true
      return task(slot)
    }
    const previous = this.chains.get(scope) ?? Promise.resolve()
    const result = previous.then(start, start).finally(() => {
      slots.delete(slot)
      if (slots.size === 0) this.slots.delete(scope)
    })
    const settled = result.then(
      () => undefined,
      () => undefined,
    )
    this.chains.set(scope, settled)
    void settled.then(() => {
      if (this.chains.get(scope) === settled) this.chains.delete(scope)
    })
    return result
  }

  /**
   * Refuse every *waiting* tap for one app and wait for the one already
   * running. This is the `moumantai/app/updating` drain: the generation under
   * a queued tap is about to be replaced, so running it would target the old
   * artifact, while the in-flight one has already committed to it.
   */
  async cancelApp(appId: string): Promise<void> {
    const affected: Array<Promise<void>> = []
    for (const [scope, slots] of this.slots) {
      let touched = false
      for (const slot of slots) {
        if (slot.appId !== appId) continue
        touched = true
        if (!slot.running) slot.cancelled = true
      }
      // Only this app's queues are drained. Waiting on every scope would make
      // one app's update hang on an unrelated app's open turn.
      const chain = touched ? this.chains.get(scope) : undefined
      if (chain) affected.push(chain)
    }
    await Promise.all(affected)
  }

  /** Wait for everything currently queued. Used by the service disposer. */
  async drain(): Promise<void> {
    await Promise.all([...this.chains.values()])
  }
}
