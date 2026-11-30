import { resolvePointer } from './data-model.js'

/**
 * Walk a Struct-shaped action `args` payload and substitute every `{ path: "..." }`
 * placeholder against `$form`, list `itemScope`, and face `data`.
 */
export function resolveActionArgs(
  value: unknown,
  data: Record<string, unknown>,
  form: Record<string, unknown>,
  itemScope?: Record<string, unknown>,
): unknown {
  if (value === null || value === undefined) return value
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => resolveActionArgs(v, data, form, itemScope))

  const v = value as Record<string, unknown>
  if ('path' in v && typeof v['path'] === 'string' && Object.keys(v).length === 1) {
    return resolveActionPath(v['path'], data, form, itemScope)
  }
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v)) {
    out[k] = resolveActionArgs(val, data, form, itemScope)
  }
  return out
}

export function resolveActionPath(
  path: string,
  data: Record<string, unknown>,
  form: Record<string, unknown>,
  itemScope?: Record<string, unknown>,
): unknown {
  if (path.startsWith('/$form/')) {
    return form[path.slice('/$form/'.length)]
  }
  if (path.startsWith('/')) {
    return resolvePointer(data, path)
  }
  if (itemScope) {
    const key = path.startsWith('$.') ? path.slice(2) : path
    return itemScope[key]
  }
  return undefined
}
