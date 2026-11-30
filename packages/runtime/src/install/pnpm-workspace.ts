/**
 * The profile's `pnpm-workspace.yaml`, and the build policy Moumantai adds to it.
 *
 * `initProfile` writes exactly `packages: [.]` + `nodeLinker: hoisted` +
 * `autoInstallPeers: false` and never touches an existing file (P15/P5). pnpm
 * refuses to run a dependency's build scripts unless the package is approved,
 * and the two majors approve differently:
 *
 *  - **pnpm 11** reads only `allowBuilds` — a map of package name to `true`
 *    (run its scripts) or `false` (skip them) — and with `strictDepBuilds` on by
 *    default it FAILS the install (`ERR_PNPM_IGNORED_BUILDS`) on any build it was
 *    not told about, writing a `"set this to true or false"` placeholder for each
 *    into this file. A placeholder is neither, so it fails again next time.
 *  - **pnpm 10** reads `onlyBuiltDependencies` (and, from 10.26, `allowBuilds`
 *    too) and SILENTLY skips everything else — an app that pulls `better-sqlite3`
 *    installs with its native build skipped and fails at first open.
 *
 * So both keys are merged in before every `dsh plugin add`: {@link BUILD_POLICY}
 * into `allowBuilds`, and its `true` entries into `onlyBuiltDependencies`.
 * `strictDepBuilds` is deliberately left on: an app that brings a NEW
 * build-script dependency must fail its install loudly, naming the package
 * ({@link ignoredBuildsHint}), rather than install half-built.
 *
 * A merge, never an overwrite: the file is the user's, and a profile shared with
 * other DSH products may carry keys this host knows nothing about. An answer the
 * user already gave — any boolean, for any package — is kept; only a missing or
 * non-boolean (placeholder) value for a policy package is written. The edit goes
 * through `yaml`'s Document API — the library DSH's own settings and credentials
 * writers use — which keeps comments, key order and unknown keys, and refuses a
 * file it cannot parse rather than guessing at it.
 *
 * @module @moumantai/runtime/app/pnpm-workspace
 */
import fs from 'node:fs'
import path from 'node:path'
import { isMap, isScalar, isSeq, parseDocument, type Document, type YAMLMap } from 'yaml'

/**
 * Whether pnpm may run each build-script package in a Moumantai profile's tree.
 *
 * `better-sqlite3` and `esbuild` have no working install without their scripts.
 * `node-pty`, `koffi` and `@deepseek-ai/dsh-subprocess-local` (DSH's own tree)
 * ship prebuilds and work either way; running their scripts is what their
 * authors intend. `protobufjs` and `@google/genai` (transitive, via the model
 * providers) need nothing from theirs.
 */
export const BUILD_POLICY: Readonly<Record<string, boolean>> = {
  'better-sqlite3': true,
  esbuild: true,
  'node-pty': true,
  koffi: true,
  '@deepseek-ai/dsh-subprocess-local': true,
  protobufjs: false,
  '@google/genai': false,
}

/** The packages whose install scripts must run: {@link BUILD_POLICY}'s `true` entries. */
export const REQUIRED_BUILT_DEPENDENCIES: readonly string[] = Object.keys(BUILD_POLICY).filter(
  (name) => BUILD_POLICY[name] === true,
)

const ALLOW_BUILDS = 'allowBuilds'
const ONLY_BUILT = 'onlyBuiltDependencies'

/**
 * How the edited document is printed. `singleQuote` matches what pnpm writes
 * for a scoped key (`'@scope/name': true`); `lineWidth: 0` never folds a long
 * line it did not write, such as an `overrides` path.
 */
const PRINT = { singleQuote: true, lineWidth: 0 } as const

/** A key whose value is absent or an explicit null — a slot we may fill. */
function isEmpty(node: unknown): boolean {
  return node === undefined || node === null || (isScalar(node) && node.value === null)
}

/** Append `key: value` to the top-level map, a blank line before it unless it is the first key. */
function addTopLevel(doc: Document, root: YAMLMap, key: string, value: unknown): void {
  const keyNode = doc.createNode(key)
  if (root.items.length > 0) keyNode.spaceBefore = true
  root.set(keyNode, doc.createNode(value))
}

/**
 * Merge {@link BUILD_POLICY} into a `pnpm-workspace.yaml` body: `allowBuilds`
 * for pnpm ≥ 10.26 / 11, `onlyBuiltDependencies` for older pnpm 10.
 *
 * In `allowBuilds`, a policy package with no answer or a non-boolean one (pnpm
 * 11's placeholder) gets the policy's; every boolean already there is kept, for
 * any package. `onlyBuiltDependencies` gains the policy's `true` packages it
 * does not list. A key holding something other than a map / sequence is left
 * for pnpm to refuse in its own words.
 *
 * @param text - the current file contents (`''` for a file that does not exist).
 * @param policy - package name → whether its build scripts run.
 * @returns the new contents, or `undefined` when nothing had to change.
 * @throws when `text` is not a YAML mapping.
 */
export function mergeBuildPolicy(
  text: string,
  policy: Readonly<Record<string, boolean>> = BUILD_POLICY,
): string | undefined {
  const parsed = parseDocument(text)
  if (parsed.errors.length > 0) throw new Error(parsed.errors[0]!.message)
  // Widened from `Document.Parsed`: the edit adds nodes no parser produced.
  const doc: Document = parsed
  doc.contents ??= doc.createNode({})
  const root = doc.contents
  if (!isMap(root)) throw new Error('the document is not a mapping')
  let changed = false

  const allow = root.get(ALLOW_BUILDS, true)
  if (isEmpty(allow)) {
    if (allow === undefined) addTopLevel(doc, root, ALLOW_BUILDS, { ...policy })
    else root.set(ALLOW_BUILDS, doc.createNode({ ...policy }))
    changed = true
  } else if (isMap(allow)) {
    for (const [name, run] of Object.entries(policy)) {
      if (typeof allow.get(name) === 'boolean') continue
      allow.set(name, run)
      changed = true
    }
  }

  const required = Object.keys(policy).filter((name) => policy[name] === true)
  const only = root.get(ONLY_BUILT, true)
  if (isEmpty(only)) {
    if (only === undefined) addTopLevel(doc, root, ONLY_BUILT, required)
    else root.set(ONLY_BUILT, doc.createNode(required))
    changed = true
  } else if (isSeq(only)) {
    const listed = only.items.map((item) => (isScalar(item) ? item.value : item))
    for (const name of required) {
      if (listed.includes(name)) continue
      only.add(doc.createNode(name))
      changed = true
    }
  }

  return changed ? doc.toString(PRINT) : undefined
}

/**
 * Ensure a profile's `pnpm-workspace.yaml` carries Moumantai's build policy.
 * Idempotent, and a no-op when every answer is already there.
 *
 * @param profileDir - the profile directory.
 * @param policy - package name → whether its build scripts run.
 * @returns `true` when the file was written.
 * @throws naming the file when it is not valid YAML; it is left untouched.
 */
export function ensureBuiltDependencies(
  profileDir: string,
  policy: Readonly<Record<string, boolean>> = BUILD_POLICY,
): boolean {
  const file = path.join(profileDir, 'pnpm-workspace.yaml')
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  let next: string | undefined
  try {
    next = mergeBuildPolicy(current, policy)
  } catch (error) {
    throw new Error(
      `${file} cannot be read as YAML, so Moumantai's build-script answers could not be ` +
        `merged into it: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (next === undefined) return false
  fs.mkdirSync(profileDir, { recursive: true })
  fs.writeFileSync(file, next, 'utf8')
  return true
}

/**
 * The packages pnpm refused to build, from a failed install's output.
 *
 * pnpm 11 ends such an install with `ERR_PNPM_IGNORED_BUILDS` and one line
 * naming every `name@version` it skipped; the versions are dropped, because
 * `allowBuilds` is keyed by name.
 *
 * @param output - the install transcript.
 * @returns the package names, deduplicated, or `[]` when it is not that failure.
 */
export function ignoredBuilds(output: string): string[] {
  const line = /ERR_PNPM_IGNORED_BUILDS\]?\s*Ignored build scripts:\s*(.+)/.exec(output)?.[1]
  if (line === undefined) return []
  const names = line
    .split(',')
    .map((spec) => spec.trim().replace(/^(@?[^@\s]+)@.*$/, '$1'))
    .filter(Boolean)
  return [...new Set(names)]
}

/**
 * What to tell the user when pnpm refused a build: which packages, and where
 * to approve them.
 *
 * @param output - the install transcript.
 * @param profileDir - the profile whose `pnpm-workspace.yaml` takes the answer.
 * @returns the message, or `undefined` when the output is not that failure.
 */
export function ignoredBuildsHint(output: string, profileDir: string): string | undefined {
  const names = ignoredBuilds(output)
  if (names.length === 0) return undefined
  return (
    `pnpm refused to run the build scripts of ${names.join(', ')} (ERR_PNPM_IGNORED_BUILDS). ` +
    `Approve each under \`allowBuilds\` in ${path.join(profileDir, 'pnpm-workspace.yaml')} — ` +
    '`true` to run its install script, `false` to skip it — then install again.'
  )
}
