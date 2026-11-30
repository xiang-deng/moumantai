/**
 * A bounded wait that cleans up after itself.
 *
 * `Promise.race([work, timeout])` reads the same but leaves the loser armed:
 * every wait that did not need its timer would still hold a live one on the
 * fiber, keeping the timer set (and the event loop) busy long after the work
 * settled, and leaving a dispose in that window timers that belong to nothing.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer'

/**
 * Whether `work` settled — fulfilled or rejected — within `ms` and before
 * `signal` aborted. The timer and the abort listener are removed as soon as
 * the race is decided.
 *
 * @param ctx - the context whose `timeout` arms the timer.
 * @returns `true` when the work won.
 */
export function settlesWithin(
  ctx: Context,
  work: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let cancel: (() => void) | undefined
    let settled = false
    const done = (inTime: boolean): void => {
      if (settled) return
      settled = true
      cancel?.()
      signal?.removeEventListener('abort', onAbort)
      resolve(inTime)
    }
    const onAbort = (): void => done(false)
    if (signal?.aborted === true) {
      done(false)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    cancel = ctx.timeout(() => done(false), ms)
    work.then(
      () => done(true),
      () => done(true),
    )
  })
}
