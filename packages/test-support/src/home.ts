import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Every temp home this process created, so a suite can sweep on exit. */
const created = new Set<string>()

/**
 * A fresh `$DSH_HOME` under the OS temp dir. Nothing is written into it; the
 * caller (usually {@link removeHome}) owns removal.
 * @returns the absolute home path.
 */
export function tempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mmt-home-'))
  created.add(dir)
  return dir
}

/**
 * Remove a temp home, tolerating the handles Windows keeps briefly after a
 * sqlite or JSON domain closes.
 *
 * The retries WAIT. A tight loop of five `rmSync` calls retried inside one
 * microtask-free burst — the handle Windows is about to release had no chance to
 * be released between attempts, so the loop's only effect was to throw the same
 * error five times and then swallow it. A synchronous sleep is the price of
 * keeping this callable from a synchronous `afterEach`.
 *
 * A final failure is LOGGED rather than silent: a leaked temp home is a leaked
 * sqlite handle, which is the exact condition that makes the NEXT test's
 * artifact swap fail with `EBUSY` (P10) somewhere else entirely.
 *
 * @param home - the directory to remove.
 */
export function removeHome(home: string): void {
  let last: unknown
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(home, { recursive: true, force: true })
      created.delete(home)
      return
    } catch (error) {
      last = error
      sleepSync(RM_RETRY_MS)
    }
  }
  created.delete(home)
  console.warn(
    `[test-support] could not remove temp home ${home} after 5 attempts: ${
      last instanceof Error ? last.message : String(last)
    }. A handle is still open — expect EBUSY in an unrelated test.`,
  )
}

/** Remove every home {@link tempHome} made that is still there — an `afterEach` sweep. */
export function removeHomes(): void {
  for (const home of [...created]) removeHome(home)
}

/** Delay between `removeHome` attempts. */
const RM_RETRY_MS = 50

/**
 * Block the thread for `ms`.
 *
 * `Atomics.wait` on a throwaway shared buffer: the only way to sleep without
 * becoming async, which `removeHome` must not, because it is called from
 * synchronous `afterEach` hooks all over the suite.
 */
function sleepSync(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, ms)
}

/** Create `dir` and every missing parent. */
export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * Poll `fn` until it returns a truthy value.
 * @param fn - the condition; may be async.
 * @param timeoutMs - how long to keep polling.
 * @param stepMs - delay between attempts.
 * @returns the first truthy value.
 * @throws when the condition never became true.
 */
export async function waitFor<T>(
  fn: () => T | Promise<T>,
  timeoutMs = 5_000,
  stepMs = 10,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try {
      const value = await fn()
      if (value) return value as NonNullable<T>
      last = value
    } catch (error) {
      last = error
    }
    if (Date.now() >= deadline) {
      const detail = last instanceof Error ? `: ${last.message}` : ''
      throw new Error(`waitFor timed out after ${String(timeoutMs)}ms${detail}`)
    }
    await new Promise((r) => setTimeout(r, stepMs))
  }
}
