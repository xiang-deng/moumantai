/**
 * An in-memory stand-in for one `dsh-storage-domain` `Domain`.
 *
 * Not a preference: the package-boundary gate forbids `packages/runtime` from
 * value-importing `@deepseek-ai/dsh-storage` or `@deepseek-ai/dsh-storage-json`,
 * which are what a real `ctx.storageDomain` needs mounted, so a runtime test
 * cannot open a real domain today. The behaviour under test is the directory's —
 * state transitions, the SDK gate, the events it emits — and this double only
 * stands in for the medium underneath it.
 *
 * It keeps the parts of the contract those tests depend on: reads are
 * synchronous, writes resolve after the value is visible, `delete` reports
 * whether the key existed, and `update` is read-modify-write.
 *
 * TODO(lane-G): replace with `@moumantai/test-support`'s `mountRuntime(ctx)`,
 * which mounts the real storage rows on a temp `DSH_HOME`.
 */
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { DomainSpec } from '@deepseek-ai/dsh-storage-domain'

class MemoryTable {
  private readonly rows = new Map<string, unknown>()

  get(key: string): unknown {
    return this.rows.get(key)
  }

  entries(): IterableIterator<[string, unknown]> {
    return [...this.rows.entries()][Symbol.iterator]()
  }

  keys(): IterableIterator<string> {
    return [...this.rows.keys()][Symbol.iterator]()
  }

  get size(): number {
    return this.rows.size
  }

  async put(key: string, value: unknown): Promise<void> {
    this.rows.set(key, value)
  }

  async delete(key: string): Promise<boolean> {
    return this.rows.delete(key)
  }

  async update(key: string, fn: (current: unknown) => unknown): Promise<unknown> {
    if (!this.rows.has(key)) throw new Error(`missing-key: ${key}`)
    const next = fn(this.rows.get(key))
    this.rows.set(key, next)
    return next
  }
}

/**
 * Open an in-memory domain for one spec.
 *
 * @param spec - the domain spec; only its `name` is read.
 * @returns a `Domain` handle backed by maps.
 */
export function memoryDomain<S extends DomainSpec>(spec: S): Domain<S> {
  const tables = new Map<string, MemoryTable>()
  let closed = false
  const handle = {
    name: spec.name,
    global: undefined,
    table(name: string) {
      if (closed) throw new Error('domain closed')
      let table = tables.get(name)
      if (!table) tables.set(name, (table = new MemoryTable()))
      return table
    },
    async close() {
      closed = true
    },
  }
  return handle as unknown as Domain<S>
}
