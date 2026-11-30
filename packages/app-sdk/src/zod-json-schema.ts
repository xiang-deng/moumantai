/**
 * JSON Schema projection for DSH tool `parameters`.
 *
 * Zod 4 knows how to project itself (`z.toJSONSchema`), so this module does not
 * walk the schema tree — it walks the RESULT and reconciles two subsets that
 * almost, but not quite, agree:
 *
 *  - Zod emits draft 2020-12 with every refinement it can express
 *    (`minimum`, `pattern`, `format`, `minLength`, `anyOf`, …).
 *  - DSH's tool registry enforces a deliberately small subset
 *    (`@deepseek-ai/dsh-tools`' `assertSupportedJsonSchema`): one `type` or an
 *    exact-one `oneOf`, `properties`/`required`/boolean `additionalProperties`,
 *    `items`, scalar `enum`/`const`, plus annotations. **Every other keyword is
 *    rejected**, on the principle that a constraint nobody enforces is worse
 *    than no constraint.
 *
 * Three rules bridge them, and the difference between the rules is the whole
 * design:
 *
 *  1. A pure *value* refinement (numeric bounds, string length, `pattern`,
 *     `format`, …) is DROPPED. Nothing is lost that anyone was relying on: this
 *     schema is only the model's hint, and the author's own Zod is what actually
 *     admits or rejects arguments (`parseAppToolArgs` runs `safeParse` before any
 *     tool body sees them). Dropping a hint the model gets is a small cost;
 *     failing an install over `z.string().email()` would be absurd.
 *  2. A *structural* keyword the subset cannot express (`allOf`, `$ref`,
 *     `prefixItems`, `propertyNames`, a schema-valued `additionalProperties`, …)
 *     is LEFT IN PLACE so that `assertSupportedJsonSchema` rejects it. Silently
 *     flattening `z.intersection(...)` to "any JSON" would tell the model it may
 *     send anything, which is a lie the author never wrote. The install
 *     validator runs the assertion and names the tool, so the author finds out
 *     at `moumantai app install`, not from a confused model in production.
 *
 *  3. A construct with NO JSON form at all (`z.date()`, `z.bigint()`,
 *     `z.map()`, `z.set()`, …) is REFUSED. It used to be flattened to `{}` —
 *     "any JSON is fine" — which is the same lie rule 2 exists to prevent, and a
 *     worse one: the author's own Zod is still the gate, and *no* JSON value
 *     satisfies `z.date()`, so the tool shipped permanently uncallable. Every
 *     model call failed `safeParse` with a type error about a value the model
 *     had no way to send. Zod already knows which constructs these are, so this
 *     rule is one option (`unrepresentable: 'throw'`) plus a message naming the
 *     fix.
 *
 * `anyOf` is the one structural rewrite: it becomes `oneOf`, which is the
 * subset's only union form. Zod emits `anyOf` for `z.union` and `.nullable()`,
 * both of which the model reads the same way.
 *
 * @module @moumantai/app/zod-json-schema
 */
import { z } from 'zod'

/**
 * Keywords the enforced subset understands — kept verbatim.
 *
 * Mirrors `CONSTRAINT_KEYWORDS` + `ANNOTATION_KEYWORDS` in
 * `@deepseek-ai/dsh-tools`' `json-schema` module. It is a mirror rather than an
 * import because the SDK is author-facing and must not depend on DSH
 * (`sdk-no-host` in `scripts/check-package-boundaries.mjs`); the authority stays
 * DSH's own assertion, which the installer runs over this module's output.
 */
const SUBSET_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

/**
 * Value refinements dropped on projection (rule 1 above).
 *
 * Every entry constrains a value the author's Zod already checks. `$schema` is
 * here because it is a document annotation, not a constraint: the subset has no
 * dialect field and rejects the keyword.
 */
const DROPPED_REFINEMENTS: ReadonlySet<string> = new Set([
  '$schema',
  'id',
  '$id',
  // numbers
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  // strings
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'contentEncoding',
  'contentMediaType',
  // arrays
  'minItems',
  'maxItems',
  'uniqueItems',
  // objects
  'minProperties',
  'maxProperties',
])

/** A plain record, as far as JSON is concerned. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A Zod construct that has no JSON form (rule 3 above).
 *
 * Its own class so a caller can tell "the author wrote something JSON cannot
 * carry" from "the host handed us a non-Zod value": the first is an authoring
 * mistake with a named fix, the second is a bug here.
 */
export class UnrepresentableSchemaError extends Error {
  constructor(readonly reason: string) {
    super(
      `${reason} — a tool's arguments arrive as JSON, so a construct with no JSON form can ` +
        'never be satisfied: every value the model is able to send fails the author’s own ' +
        'Zod, and the tool ships permanently uncallable. Declare the JSON shape instead ' +
        '(an ISO-8601 `z.string()` for a date, a `z.string()` for a bigint, an object or ' +
        'array for a Map or Set) and convert it inside `execute`.',
    )
    this.name = 'UnrepresentableSchemaError'
  }
}

/** Zod's own wording for a construct it refuses to project. */
const UNREPRESENTABLE = /cannot be represented in JSON Schema/

/**
 * Project one Zod schema onto the JSON Schema DSH accepts.
 *
 * @param schema - the author's Zod input schema.
 * @returns a JSON Schema node. `{}` is `z.any()`/`z.unknown()` — the author
 *   really did say "any JSON" — never a construct that could not be projected.
 * @throws {UnrepresentableSchemaError} the schema contains a construct with no
 *   JSON form (`z.date()`, `z.bigint()`, `z.map()`, `z.set()`, `z.symbol()`,
 *   `z.nan()`, `z.undefined()`, `z.void()`, `z.function()`, `z.custom()` /
 *   `z.instanceof()`, and `z.coerce.date()`, which is a `z.date()` underneath).
 * @throws whatever `z.toJSONSchema` throws for a non-Zod argument — that is a
 *   programming error in the host, not an authoring mistake.
 */
export function zodToJsonSchema(schema: unknown): Record<string, unknown> {
  let raw: unknown
  try {
    raw = z.toJSONSchema(schema as z.ZodType, { io: 'input', unrepresentable: 'throw' })
  } catch (error) {
    // Zod throws a bare `Error` for both halves of `toJSONSchema`'s contract, so
    // the wording is the only discriminator there is. Anything else is rethrown
    // untouched rather than mislabelled as the author's fault.
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof Error && UNREPRESENTABLE.test(message)) {
      throw new UnrepresentableSchemaError(message)
    }
    throw error
  }
  const node = normalizeNode(raw)
  return isRecord(node) ? node : {}
}

/**
 * Whether a projected schema is an object root, which is what `parameters`
 * means: named arguments. Used by the install validator to reject a tool whose
 * `input` is, say, a bare `z.string()`.
 *
 * @param schema - a node from {@link zodToJsonSchema}.
 * @returns whether the node declares `type: 'object'`.
 */
export function isObjectJsonSchema(schema: Record<string, unknown>): boolean {
  return schema.type === 'object'
}

/** Recursively reconcile one node with the enforced subset. */
function normalizeNode(node: unknown): unknown {
  if (!isRecord(node)) return node
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (DROPPED_REFINEMENTS.has(key)) continue
    if (key === 'type' && Array.isArray(value)) {
      // Zod 4.6 emits draft 2020-12 type arrays (e.g. `["string", "null"]` for
      // `.nullable()`). DSH's enforced subset takes one scalar `type` or a
      // `oneOf` union, so expand type arrays into `oneOf`.
      applyUnion(
        out,
        value.map((t) => ({ type: t })),
      )
      continue
    }
    if (key === 'anyOf') {
      applyUnion(out, value)
      continue
    }
    if (key === 'oneOf') {
      applyUnion(out, value)
      continue
    }
    if (key === 'properties' && isRecord(value)) {
      const properties: Record<string, unknown> = {}
      for (const [name, child] of Object.entries(value)) properties[name] = normalizeNode(child)
      out.properties = properties
      continue
    }
    if (key === 'items') {
      out.items = normalizeNode(value)
      continue
    }
    if (key === 'additionalProperties') {
      // A boolean is the subset's form; anything else (a `z.record` value
      // schema) is left as-is so the assertion names it.
      out.additionalProperties = typeof value === 'boolean' ? value : normalizeNode(value)
      continue
    }
    // Subset keywords pass through; unknown STRUCTURAL keywords pass through
    // too, on purpose, so `assertSupportedJsonSchema` rejects them (rule 2).
    out[key] = SUBSET_KEYWORDS.has(key) ? value : normalizeNode(value)
  }
  return out
}

/**
 * Fold a union branch list onto `oneOf`.
 *
 * A single-branch union is not a union — Zod can emit one for a degenerate
 * `z.union([x])` — and `oneOf` requires at least two branches, so the lone
 * branch is inlined instead. Overlapping branches are left alone: `oneOf` is
 * the only union the subset has, and the registry never validates arguments
 * against `parameters` (the author's Zod does), so an overlap costs the model a
 * little clarity and nothing else.
 */
function applyUnion(out: Record<string, unknown>, value: unknown): void {
  if (!Array.isArray(value)) {
    out.oneOf = normalizeNode(value)
    return
  }
  const branches = value.map(normalizeNode)
  if (branches.length === 1) {
    const only = branches[0]
    if (isRecord(only)) {
      for (const [key, nested] of Object.entries(only)) if (!(key in out)) out[key] = nested
      return
    }
  }
  out.oneOf = branches
}
