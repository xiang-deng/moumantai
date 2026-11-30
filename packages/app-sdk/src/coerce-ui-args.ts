import type { ToolParameter } from './types.ts'

export type CoerceOutcome =
  | { kind: 'ok'; args: Record<string, unknown> }
  | { kind: 'missing'; missing: string[]; provided: Record<string, unknown> }
  | { kind: 'error'; error: string }

/**
 * UI `$form` values are widget-natural (strings from text fields). Coerce to
 * declared tool-param types. LLM-direct callers fold `missing` into an error.
 */
export function coerceUiArgs(
  schema: Record<string, ToolParameter>,
  args: Record<string, unknown>,
): CoerceOutcome {
  const out: Record<string, unknown> = { ...args }
  const missing: string[] = []

  for (const [name, param] of Object.entries(schema)) {
    if (!param.required) continue
    const value = out[name]
    if (value === undefined || value === null) {
      missing.push(name)
      continue
    }
    if (typeof value === 'string' && value === '') missing.push(name)
  }
  if (missing.length > 0) {
    const provided: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(out)) {
      if (missing.includes(k)) continue
      if (v === undefined || v === null) continue
      if (typeof v === 'string' && v === '') continue
      provided[k] = v
    }
    return { kind: 'missing', missing, provided }
  }

  for (const [name, param] of Object.entries(schema)) {
    const value = out[name]
    if (value === undefined || value === null) continue

    if (param.type === 'number') {
      if (typeof value === 'number') continue
      if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value)
        if (Number.isFinite(n)) {
          out[name] = n
          continue
        }
      }
      return { kind: 'error', error: `Parameter "${name}" must be a number, got ${typeof value}` }
    }
    if (param.type === 'boolean') {
      if (typeof value === 'boolean') continue
      if (typeof value === 'string') {
        if (value === 'true') {
          out[name] = true
          continue
        }
        if (value === 'false') {
          out[name] = false
          continue
        }
      }
      return { kind: 'error', error: `Parameter "${name}" must be a boolean, got ${typeof value}` }
    }
    if (param.type === 'string' && typeof value !== 'string') {
      return { kind: 'error', error: `Parameter "${name}" must be a string, got ${typeof value}` }
    }
  }
  return { kind: 'ok', args: out }
}

/** LLM-direct path: missing required fields become a normal error string. */
export function coerceUiArgsOrError(
  schema: Record<string, ToolParameter>,
  args: Record<string, unknown>,
): { args?: Record<string, unknown>; error?: string } {
  const outcome = coerceUiArgs(schema, args)
  if (outcome.kind === 'ok') return { args: outcome.args }
  if (outcome.kind === 'missing') {
    const first = outcome.missing[0]
    return { error: `Missing required parameter: "${first}"` }
  }
  return { error: outcome.error }
}
