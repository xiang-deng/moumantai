/**
 * Tap idempotency: one `clientCommandId`, one execution.
 *
 * Every shipped client (PWA, Android, Wear, ESP32) mints a new
 * `clientCommandId` for each tap, and again for each resend it offers — a
 * "Retry", an "Ask agent", a missing-inputs modal filled in. So the same id
 * arriving twice is one delivery seen twice: a frame the transport sent again,
 * a replay after a reconnect. Running it twice would spend a real tool call,
 * and the tools a tap reaches are the write path — "add expense" twice is two
 * rows. This ledger is the one place a tap is deduplicated, for live apps
 * (`mmtUiActions`) and draft previews (`mmtDrafts`) alike, per scope, and it
 * outlives the connection the tap came on.
 *
 * **The rule.** A tap still running is joined, so a duplicate mid-run gets the
 * original's answer. Once it settles, only an execution that reached the tool
 * is remembered — `ok` and `error`. `busy`, `missing_inputs` and `escalated`
 * ran nothing, and the client's next attempt after one of them carries a new
 * id anyway; remembering them would only keep a stale answer around
 * (`escalated` is in any case blocked by the per-scope pending-question gate).
 * A tap that rejects is forgotten too, so a retry may try again.
 *
 * @module @moumantai/dsh/ui-actions/ledger
 */
import type { UiActionResult, UiActionStatus } from './types.ts'

/** Outcomes that mean the tool ran; a repeat must not run it again. */
const REMEMBERED: ReadonlySet<UiActionStatus> = new Set<UiActionStatus>(['ok', 'error'])

/** Taps remembered per chat scope. One agent's worth of retry window. */
export const TAP_LEDGER_CAPACITY = 64

/**
 * Per-scope LRU of tap outcomes.
 *
 * A `Map` iterates in insertion order, which is all an LRU needs: a hit is
 * re-inserted at the end, and eviction takes the first key. Bounded per scope
 * rather than globally so a chatty app cannot evict another app's window.
 */
export class TapLedger {
  private readonly byScope = new Map<string, Map<string, Promise<UiActionResult>>>()

  constructor(private readonly capacity: number = TAP_LEDGER_CAPACITY) {}

  /** Outstanding plus remembered taps for a scope. For tests and diagnostics. */
  size(scope: string): number {
    return this.byScope.get(scope)?.size ?? 0
  }

  /**
   * Run a tap once: the answer the ledger holds for its id, or `run()`'s.
   *
   * @param scope - the chat scope (or preview instance) the tap is for.
   * @param clientCommandId - the client's id for this tap; `''` is never deduplicated.
   * @param run - the execution, started only for an id the ledger does not hold.
   * @returns the tap's result.
   */
  once(
    scope: string,
    clientCommandId: string,
    run: () => Promise<UiActionResult>,
  ): Promise<UiActionResult> {
    return this.lookup(scope, clientCommandId) ?? this.remember(scope, clientCommandId, run())
  }

  /**
   * The recorded (or in-flight) answer for a tap id.
   *
   * @param scope - the chat scope.
   * @param clientCommandId - the client's id for this tap.
   * @returns the promise the first caller got, or `undefined` for a new tap.
   */
  lookup(scope: string, clientCommandId: string): Promise<UiActionResult> | undefined {
    if (clientCommandId === '') return undefined
    const scoped = this.byScope.get(scope)
    const hit = scoped?.get(clientCommandId)
    if (hit === undefined || scoped === undefined) return undefined
    // Refresh recency.
    scoped.delete(clientCommandId)
    scoped.set(clientCommandId, hit)
    return hit
  }

  /**
   * Record one tap's execution, and forget it again unless it reached the tool.
   *
   * @param scope - the chat scope.
   * @param clientCommandId - the client's id for this tap.
   * @param work - the in-flight execution.
   * @returns `work`, so a caller can record and return in one expression.
   */
  remember(
    scope: string,
    clientCommandId: string,
    work: Promise<UiActionResult>,
  ): Promise<UiActionResult> {
    if (clientCommandId === '') return work
    const scoped = this.byScope.get(scope) ?? new Map<string, Promise<UiActionResult>>()
    this.byScope.set(scope, scoped)
    scoped.set(clientCommandId, work)
    while (scoped.size > this.capacity) {
      const oldest = scoped.keys().next()
      if (oldest.done === true) break
      scoped.delete(oldest.value)
    }
    work.then(
      (result) => {
        if (!REMEMBERED.has(result.status)) this.forget(scope, clientCommandId, work)
      },
      // `invoke` is documented never to throw, but a rejection here must not
      // leave a poisoned entry that answers every retry with the same failure.
      () => {
        this.forget(scope, clientCommandId, work)
      },
    )
    return work
  }

  /** Drop one entry, but only if it is still the one we recorded. */
  private forget(scope: string, clientCommandId: string, work: Promise<UiActionResult>): void {
    const scoped = this.byScope.get(scope)
    if (scoped?.get(clientCommandId) !== work) return
    scoped.delete(clientCommandId)
    if (scoped.size === 0) this.byScope.delete(scope)
  }

  /** Forget a whole scope (its app was updated or removed). */
  clear(scope: string): void {
    this.byScope.delete(scope)
  }

  /** Forget everything (service teardown). */
  clearAll(): void {
    this.byScope.clear()
  }
}
