/**
 * Composition-gate diagnostic row.
 *
 * Mounted last by `scripts/verify-dsh-composition.ts` through
 * `dsh --profile moumantai-test --patch <diag.yml>`. It waits for the loader
 * tree to stop moving, prints one `MMT_DIAG {json}` line naming every entry and
 * its fiber state, then exits the host so the gate never leaves a process
 * behind.
 *
 * Plain ESM on purpose: it is junction-linked into the profile's node_modules
 * and imported by the loader under plain Node, with no build step of its own.
 */

/** `FiberState` is a const enum in cordis — mirror the numeric values here. */
const STATE_NAMES = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading']

const POLL_MS = 250
/** Consecutive identical snapshots required before the tree counts as settled. */
const STABLE_POLLS = 4
const MIN_SETTLE_MS = 1_000
const MAX_SETTLE_MS = 45_000

export const name = 'mmt-diag'
export const inject = { loader: { required: true }, mmtAgentRealm: { required: false } }

function snapshot(ctx) {
  const rows = []
  const collect = (loader) => {
    if (!loader) return
    for (const entry of loader.entries()) {
      rows.push({
        id: entry.id,
        name: entry.options?.name ?? '(unnamed)',
        state: entry.disabled ? 'disabled' : (STATE_NAMES[entry.fiber?.state] ?? 'unmounted'),
      })
    }
  }
  collect(ctx.loader)
  collect(ctx.mmtAgentRealm?.ctx?.loader)
  return rows
}

/** True once no entry is still pending or loading. */
function quiescent(rows) {
  return rows.every((r) => r.state !== 'pending' && r.state !== 'loading')
}

async function settle(ctx) {
  const started = Date.now()
  let previous = ''
  let stable = 0
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS))
    const rows = snapshot(ctx)
    const key = JSON.stringify(rows)
    stable = key === previous ? stable + 1 : 0
    previous = key
    const elapsed = Date.now() - started
    if (elapsed >= MAX_SETTLE_MS) return { rows, settled: false }
    if (elapsed >= MIN_SETTLE_MS && stable >= STABLE_POLLS && quiescent(rows)) {
      return { rows, settled: true }
    }
  }
}

export function apply(ctx) {
  // Never await inside `apply`: this row is itself a loader entry, so the tree
  // cannot finish loading until this fiber goes ACTIVE.
  void (async () => {
    try {
      const { rows, settled } = await settle(ctx)
      console.log(`MMT_DIAG ${JSON.stringify({ settled, fibers: rows })}`)
    } catch (error) {
      console.log(
        `MMT_DIAG ${JSON.stringify({ settled: false, error: String(error), fibers: [] })}`,
      )
    }
    // Flush before the host dies — stdout to a pipe is async on Windows.
    setTimeout(() => process.exit(0), 100)
  })()
}
