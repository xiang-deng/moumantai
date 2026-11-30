/**
 * JSON Schema → form fields.
 *
 * `UiActionResult` with `status = MISSING_INPUTS` carries the tool's own
 * parameter schema (`jsonSchema`) plus the subset of names that were absent
 * (`fields`). That is everything a client needs to build the modal without a
 * round trip, so this module turns the schema into a flat field list and back
 * into typed values.
 *
 * Deliberately shallow: only the top-level `properties` of an object schema are
 * rendered. A tool that needs a nested object is an escalation to the agent,
 * not a form — the sheet always offers "Ask the agent" for exactly that case.
 */

/** One renderable form control derived from a schema property. */
export interface SchemaField {
  /** Property name — the key the tool expects. */
  key: string
  /** Human label; the schema `title` when present, else the key humanized. */
  label: string
  /** The schema `description`, shown as helper text. */
  description?: string
  /** Which control to render. */
  kind: 'string' | 'number' | 'integer' | 'boolean' | 'enum'
  /** Allowed values when `kind === 'enum'`. */
  enumValues?: string[]
  /** Whether the schema lists this property in `required`. */
  required: boolean
}

interface JsonSchemaNode {
  type?: string | string[]
  title?: string
  description?: string
  enum?: unknown[]
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  anyOf?: JsonSchemaNode[]
  oneOf?: JsonSchemaNode[]
}

/** `total_amount` / `totalAmount` → `Total amount`. */
function humanize(key: string): string {
  const spaced = key.replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase()
}

/** The first concrete type of a node, unwrapping nullable unions. */
function nodeType(node: JsonSchemaNode): string | undefined {
  const branches = node.anyOf ?? node.oneOf
  if (branches) {
    for (const branch of branches) {
      const t = nodeType(branch)
      if (t !== undefined && t !== 'null') return t
    }
  }
  if (Array.isArray(node.type)) return node.type.find((t) => t !== 'null')
  return node.type
}

function kindOf(node: JsonSchemaNode): SchemaField['kind'] {
  const values = node.enum ?? node.anyOf?.flatMap((b) => b.enum ?? []) ?? []
  if (values.length > 0 && values.every((v) => typeof v === 'string')) return 'enum'
  switch (nodeType(node)) {
    case 'boolean':
      return 'boolean'
    case 'integer':
      return 'integer'
    case 'number':
      return 'number'
    default:
      return 'string'
  }
}

/**
 * Flatten a tool's JSON Schema into form fields.
 *
 * @param jsonSchema - the serialized schema from `UiActionResult.jsonSchema`.
 * @param only - restrict the result to these property names, in this order
 *   (the server's `fields` list). Omit for every property.
 * @returns the fields to render; empty when the schema is unusable.
 */
export function fieldsFromJsonSchema(jsonSchema: string, only?: readonly string[]): SchemaField[] {
  let root: JsonSchemaNode
  try {
    root = JSON.parse(jsonSchema) as JsonSchemaNode
  } catch {
    return []
  }
  const properties = root.properties
  if (!properties || typeof properties !== 'object') return []
  const required = new Set(root.required ?? [])
  const keys =
    only && only.length > 0 ? only.filter((k) => k in properties) : Object.keys(properties)
  return keys.map((key) => {
    const node = properties[key] ?? {}
    const values = node.enum ?? node.anyOf?.flatMap((b) => b.enum ?? []) ?? []
    const kind = kindOf(node)
    return {
      key,
      label: node.title ?? humanize(key),
      ...(node.description === undefined ? {} : { description: node.description }),
      kind,
      ...(kind === 'enum'
        ? { enumValues: values.filter((v): v is string => typeof v === 'string') }
        : {}),
      required: required.has(key),
    }
  })
}

/**
 * Coerce one raw control value to the type the schema declares.
 *
 * @param field - the field the value came from.
 * @param raw - the control's value (`string` for text/enum, `boolean` for a checkbox).
 * @returns the typed value, or `undefined` when the control is empty (the tool
 *   should see "absent", not `''` or `NaN`).
 */
export function coerceFieldValue(field: SchemaField, raw: string | boolean): unknown {
  if (typeof raw === 'boolean') return raw
  if (raw === '') return undefined
  if (field.kind === 'number' || field.kind === 'integer') {
    const n = field.kind === 'integer' ? Number.parseInt(raw, 10) : Number.parseFloat(raw)
    return Number.isFinite(n) ? n : undefined
  }
  return raw
}
