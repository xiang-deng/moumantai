/**
 * Reading a Moumantai Cordis patch file as data.
 *
 * `packages/dsh-kernel/cordis.patch.yml` and `packages/dsh-plugin/cordis.patch.yml`
 * are the composition. Gates that assert things about them used to string-match
 * the file, which made every one of them comment-blind: a `# NEUTRALISED` in
 * front of a row, or a decision moved into a comment, passed silently. This
 * parses instead, with `js-yaml` — the same parser `cordis-plugin-include` and
 * `dsh-app-boot` use to read these files at boot, so a file this module accepts
 * is a file the loader accepts.
 *
 * The one thing the loader does that a plain `load()` cannot is the `!!js` tag,
 * which the include plugin evaluates against a scope holding `dshHomePath`.
 * A gate must not evaluate anything, so the tag is constructed as
 * `{ js: '<expression text>' }`: an assertion about a `!!js` row is an assertion
 * about the expression, which is what the decision actually is
 * (`dshHomePath('moumantai/presets')`, not whatever that resolves to today).
 *
 * @module scripts/lib/patch-yaml
 */
import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'

/** A `!!js <expr>` scalar, kept as its source text. */
export class JsExpression {
  /** @param {string} expression */
  constructor(expression) {
    this.js = expression
  }
  toString() {
    return `!!js ${this.js}`
  }
}

const JS_TAG = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: () => true,
  construct: (data) => new JsExpression(String(data ?? '').trim()),
  instanceOf: JsExpression,
  represent: (value) => value.js,
})

const PATCH_SCHEMA = yaml.DEFAULT_SCHEMA.extend([JS_TAG])

/**
 * Parse a patch file into the `PatchOptions[]` shape the loader receives.
 *
 * @param {string} file - path to a `cordis.patch.yml`.
 * @returns {Array<Record<string, unknown>>} the patch ops, in file order.
 */
export function loadPatchFile(file) {
  const parsed = yaml.load(readFileSync(file, 'utf8'), { schema: PATCH_SCHEMA, filename: file })
  if (parsed === null || parsed === undefined) return []
  if (!Array.isArray(parsed)) throw new Error(`${file}: expected a list of patch ops`)
  return parsed
}

/**
 * Flatten every row a patch stack inserts, including group children.
 *
 * A `group: true` row carries its children in `config` (P13), and the loader
 * gives them ids in the parent's tree — so a gate that only walked the top
 * level would miss `mmt-admin-web` and `mmt-admin-api` entirely.
 *
 * @param {Array<Record<string, unknown>>} patches - ops from {@link loadPatchFile}.
 * @returns {Map<string, Record<string, unknown>>} row id → row options.
 */
export function rowsOf(patches) {
  const rows = new Map()
  /** @param {unknown[]} entries */
  const visit = (entries) => {
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      const row = /** @type {Record<string, unknown>} */ (entry)
      if (typeof row.id === 'string') rows.set(row.id, row)
      if (Array.isArray(row.config)) visit(row.config)
    }
  }
  for (const patch of patches) {
    if (Array.isArray(patch.insert)) visit(patch.insert)
  }
  return rows
}

/**
 * Read a nested value out of a row, e.g. `at(row, 'config', 'provider')`.
 *
 * @param {unknown} value - the row (or any nested object).
 * @param {...(string|number)} path - keys to follow.
 * @returns {unknown} the value, or `undefined` at the first missing step.
 */
export function at(value, ...path) {
  let current = value
  for (const key of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = /** @type {Record<string|number, unknown>} */ (current)[key]
  }
  return current
}
