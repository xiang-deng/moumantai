/**
 * The lossless-JSON boundary for face data.
 *
 * A resolver is app-authored TypeScript, and the value it returns goes onto the
 * wire as a protobuf `Struct` — which carries JSON and nothing else. The two
 * layers disagree in a way that fails silently: `JSON.stringify(new Date())`
 * gives an ISO string, `JSON.stringify(new Map())` gives `{}`, and a `bigint`
 * throws. A resolver that reads a Drizzle `integer({ mode: 'timestamp' })`
 * column, or a `count(*)` that better-sqlite3 hands back as a `bigint`, is one
 * plausible line away from every device rendering an empty card with no error
 * anywhere.
 *
 * So the boundary is explicit, and it has three rules:
 *
 *  1. **Convert what has one obvious JSON form.** `Date` → ISO 8601 (what
 *     `JSON.stringify` would have produced anyway), `bigint` → decimal string
 *     (what it cannot produce at all), `-0` → `0`.
 *  2. **Drop what does not, and say so.** A function, a `Map`, a `NaN`: the key
 *     is removed and the loss is logged with the face and the path, because a
 *     dropped key renders as "no data" while a `{}` renders as a component
 *     bound to nothing — and only one of those is debuggable.
 *  3. **Cost nothing in the normal case.** `isJsonValue` on the whole bag first;
 *     a resolver returning plain rows never enters the walk.
 *
 * @module @moumantai/runtime/faces/json-data
 */
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** A value with no JSON form; its key is removed. */
const DROP = Symbol('drop')

/** Exotic objects that JSON projects to `{}` — worse than absent. */
const DROPPED_TAGS: ReadonlySet<string> = new Set([
  '[object Map]',
  '[object Set]',
  '[object WeakMap]',
  '[object WeakSet]',
  '[object RegExp]',
  '[object Error]',
  '[object Promise]',
  '[object ArrayBuffer]',
  '[object DataView]',
])

/** What {@link sanitizeFaceData} did, for the caller to log. */
export interface SanitizeReport {
  /** `path: reason`, one per conversion or drop, in walk order. */
  notes: string[]
}

/**
 * Project one resolver's output onto lossless JSON.
 *
 * @param data - whatever the resolver returned.
 * @returns the projected bag and a note per lossy key. `notes` is empty and
 *   `data` is the ORIGINAL reference when nothing had to change.
 */
export function sanitizeFaceData(data: Record<string, unknown>): {
  data: Record<string, JsonValue>
  report: SanitizeReport
} {
  if (isJsonValue(data)) {
    return { data: data as Record<string, JsonValue>, report: { notes: [] } }
  }
  const notes: string[] = []
  const out: Record<string, JsonValue> = {}
  for (const [key, value] of Object.entries(data)) {
    const projected = coerce(value, key, notes)
    if (projected !== DROP) out[key] = projected
  }
  return { data: out, report: { notes } }
}

/** One value, projected or dropped. */
function coerce(value: unknown, path: string, notes: string[]): JsonValue | typeof DROP {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      if (Number.isFinite(value)) return Object.is(value, -0) ? 0 : value
      notes.push(`${path}: dropped ${String(value)} (JSON has no infinity or NaN)`)
      return DROP
    case 'bigint':
      notes.push(`${path}: bigint converted to a decimal string`)
      return value.toString()
    case 'undefined':
      notes.push(`${path}: dropped undefined`)
      return DROP
    case 'function':
      notes.push(`${path}: dropped a function`)
      return DROP
    case 'symbol':
      notes.push(`${path}: dropped a symbol`)
      return DROP
    default:
      break
  }
  if (value === null) return null
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      notes.push(`${path}: dropped an invalid Date`)
      return DROP
    }
    notes.push(`${path}: Date converted to an ISO 8601 string`)
    return value.toISOString()
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const projected = coerce(item, `${path}[${String(index)}]`, notes)
      // An array element cannot be removed without shifting every index after
      // it, so it becomes `null` — which is what `JSON.stringify` does with a
      // hole or an `undefined` element.
      return projected === DROP ? null : projected
    })
  }
  const tag = Object.prototype.toString.call(value)
  if (DROPPED_TAGS.has(tag)) {
    notes.push(`${path}: dropped ${tag.slice(8, -1)} (JSON projects it to {})`)
    return DROP
  }
  const record: Record<string, JsonValue> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const projected = coerce(child, `${path}.${key}`, notes)
    if (projected !== DROP) record[key] = projected
  }
  return record
}
