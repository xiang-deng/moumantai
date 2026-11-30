/**
 * Stage validation: everything that must be true about a candidate build BEFORE
 * a row is written, so a bad app never becomes a mounted generation.
 *
 * The checks are the ones a running app would otherwise fail at silently:
 *
 *  - the artifact really exports a `defineApp()` spec, and no tool claims the
 *    framework's reserved `view_` prefix — both enforced by `loadSpec`, which
 *    throws rather than collecting, because neither can be worked around;
 *  - every tool's input projects onto the JSON Schema subset DSH's tool registry
 *    enforces. This is the one check that would otherwise fail LATE and far from
 *    its cause: `tools.register()` does not assert `parameters`, so an
 *    unrepresentable author schema reaches the model as a broken tool
 *    declaration, or throws inside PTC-mode type rendering on some later turn.
 *    Asserting it here names the tool and refuses the install;
 *  - tool and face ids are unique;
 *  - every declared `secret` can become the credential reference
 *    `MOUMANTAI_<APP>_<NAME>`. A name outside the reference grammar has no
 *    reference to miss, so readiness would report it permanently unset and
 *    activation would die inside DSH's `credentialRef` — neither of which names
 *    the author's typo;
 *  - every face's component graph passes the SDK's own validator — a dangling id
 *    reference renders blank rather than erroring at runtime. The validator's
 *    WARNINGS (an unknown image fit, a compact face that will not fit a watch)
 *    are collected too and returned for the installer to print: they are
 *    authoring guidance, so they must reach the author, and they must never
 *    refuse an install;
 *  - every action in every face names a tool that exists and is `ui: 'direct'`.
 *    An action pointing at a model-only tool is a tap that can never run.
 *
 * The migration half runs elsewhere ({@link AppDatabases.migrateCopy}) because it
 * needs the live database; this module never touches app data.
 *
 * @module @moumantai/runtime/app/validate
 */
import { MoumantaiRuntimeError } from '../errors.ts'
import { assertSupportedJsonSchema, JsonSchemaError } from '@deepseek-ai/dsh-tools'
import { isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import { credentialName } from '../capabilities/index.ts'
import { isObjectJsonSchema, zodToJsonSchema } from '@moumantai/app'
import { loadSpec } from '@moumantai/app-tools'
import { validateFaceComponents } from '@moumantai/app/face-validation'
import type { AppSpec, ToolDefinition } from '@moumantai/app'
import type { ComponentDef, Action } from '@moumantai/protocol/generated/moumantai/v1'

/** The reserved prefix the framework mints `view_<faceId>` tools under. */
export const VIEW_TOOL_PREFIX = 'view_'

/** A candidate build that must not be installed, with every reason listed. */
export class AppValidationError extends MoumantaiRuntimeError {
  readonly code = 'APP_INVALID'
  constructor(
    readonly appId: string,
    readonly problems: readonly string[],
  ) {
    super(`app "${appId}" failed validation:\n  - ${problems.join('\n  - ')}`)
    this.name = 'AppValidationError'
  }
}

/**
 * Every `Action` reachable from a face's component graph.
 *
 * Walks values generically rather than case-by-case: an action is any object
 * carrying a string `tool`, and components nest actions under several different
 * field names (`action`, `actions`, `trailingContent`, …). A generic walk cannot
 * go stale as the component set grows, which is exactly the failure mode a
 * hand-written case dispatch has here.
 *
 * @param components - the face's components.
 * @returns each action found, in traversal order.
 */
export function collectActions(components: readonly ComponentDef[]): Action[] {
  const out: Action[] = []
  const seen = new Set<unknown>()
  const walk = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    const record = value as Record<string, unknown>
    if (typeof record.tool === 'string' && !('component' in record))
      out.push(record as unknown as Action)
    for (const item of Object.values(record)) walk(item)
  }
  walk(components as unknown)
  return out
}

/** What a validated candidate carries forward. */
interface ValidatedApp {
  spec: AppSpec
  /** Tool names the app registers. */
  toolNames: string[]
  /** Face ids the app registers. */
  faceIds: string[]
  /**
   * Secret names the app declares, normalized to an array. The installer writes
   * these onto the install record so the directory can report readiness without
   * importing the artifact again.
   */
  secrets: string[]
  /**
   * Non-fatal findings, one line each, in face order. Printed by the installer;
   * never a reason to refuse a build.
   */
  warnings: string[]
}

/**
 * Import a built artifact and check everything that does not need a database.
 *
 * @param appId - the app id, for the failure message.
 * @param artifact - the artifact's `file://` URL or absolute path.
 * @returns the loaded spec with its tool and face ids, and any warnings.
 * @throws {AppValidationError} listing every problem found.
 */
export async function stageValidate(appId: string, artifact: string): Promise<ValidatedApp> {
  const problems: string[] = []
  const warnings: string[] = []
  let spec: AppSpec
  try {
    spec = await loadSpec(artifact)
  } catch (err) {
    throw new AppValidationError(appId, [err instanceof Error ? err.message : String(err)])
  }

  const toolNames = spec.tools.map((t) => t.name)
  const directTools = new Set(
    spec.tools.filter((t) => t.invocation?.ui === 'direct').map((t) => t.name),
  )
  const knownTools = new Set(toolNames)

  // The reserved `view_` prefix is NOT re-checked here. `loadSpec` above
  // refuses it — it is a load-time invariant, since such a tool would collide
  // with a synthesized `view_<faceId>` the moment the agent registers it — and
  // it throws, so a duplicate check on this side was unreachable code with a
  // second wording for one rule.
  for (const [name, count] of countBy(toolNames)) {
    if (count > 1) problems.push(`tool "${name}" is registered ${count} times`)
  }
  for (const tool of spec.tools) problems.push(...inputSchemaProblems(tool))

  // A declared secret becomes the credential reference `MOUMANTAI_<APP>_<NAME>`,
  // and that name has to be a POSIX identifier or `credentialRef()` throws. The
  // failure is otherwise LATE and opaque: readiness cannot resolve the name and
  // activation dies inside `resolveSecrets` with a TypeError from a DSH
  // internal, long after the author could connect it to `secrets: ['api-key']`.
  const secrets = [...(spec.secrets ?? [])]
  for (const [secret, count] of countBy(secrets)) {
    if (count > 1) problems.push(`secret "${secret}" is declared ${count} times`)
  }
  for (const secret of new Set(secrets)) {
    const ref = credentialName(appId, secret)
    if (!isCredentialRefName(ref)) {
      problems.push(
        `secret "${secret}" resolves through "${ref}", which is not a valid credential ` +
          'reference — a secret name may hold only letters, digits and underscores',
      )
    }
  }

  // A face may ship one entry per size class (same `id`, different `kind`) —
  // those are variants, not duplicates, so uniqueness is per (id, kind).
  const faceIds = [...new Set(spec.faces.map((f) => f.id))]
  const variantKeys = spec.faces.map((f) => `${f.id}#${f.kind ?? 'default'}`)
  for (const [key, count] of countBy(variantKeys)) {
    if (count > 1) {
      const [id, kind] = key.split('#')
      problems.push(`face "${id}" (${kind}) is registered ${count} times`)
    }
  }

  // A face registered under exactly one size class and no default is served to
  // EVERY size class by that one variant (`selectForSize` falls back to the first
  // registration) — a silent layout downgrade, never an error. Say so at install.
  const kindsById = new Map<string, Set<string>>()
  for (const face of spec.faces) {
    const kinds = kindsById.get(face.id) ?? new Set<string>()
    kinds.add(face.kind ?? 'default')
    kindsById.set(face.id, kinds)
  }
  for (const [id, kinds] of kindsById) {
    if (!kinds.has('default') && kinds.size === 1) {
      const [only] = kinds
      warnings.push(
        `face "${id}": single-variant — only the ${only} layout is registered; every other size class renders it`,
      )
    }
  }

  for (const face of spec.faces) {
    for (const issue of validateFaceComponents(face)) {
      const line = `face "${face.id}": ${issue.code} — ${issue.message}`
      if (issue.level === 'error') problems.push(line)
      else warnings.push(line)
    }
    if (face.params && !face.viewToolDescription) {
      problems.push(`face "${face.id}" declares params but no viewToolDescription`)
    }
    for (const action of collectActions(face.components)) {
      if (action.tool.startsWith(VIEW_TOOL_PREFIX)) continue // framework navigation
      if (!knownTools.has(action.tool)) {
        problems.push(`face "${face.id}" has an action naming unknown tool "${action.tool}"`)
      } else if (!directTools.has(action.tool)) {
        problems.push(
          `face "${face.id}" has an action naming "${action.tool}", which is not ui: 'direct'`,
        )
      }
    }
  }

  if (problems.length) throw new AppValidationError(appId, problems)
  return { spec, toolNames, faceIds, secrets, warnings }
}

/**
 * Whether one tool's `input` survives the trip to DSH's tool registry.
 *
 * Two failures, both the author's to fix:
 *
 *  - the projection keeps a structural keyword the enforced subset rejects
 *    (`allOf` from `z.intersection`, `prefixItems` from `z.tuple`, a schema-valued
 *    `additionalProperties` from `z.record`, `$ref` from a recursive schema);
 *  - the input is not an object at all, so the tool has no named arguments.
 *
 * Value refinements (`z.string().email()`, `z.number().min(1)`) are NOT failures:
 * the projection drops them and the author's Zod still enforces them on every
 * call. See `@moumantai/app`'s `zod-json-schema` for that split.
 *
 * @param tool - one tool from the loaded spec.
 * @returns one problem line per violation; empty when the schema is fine.
 */
function inputSchemaProblems(tool: ToolDefinition): string[] {
  let schema: Record<string, unknown>
  try {
    schema = zodToJsonSchema(tool.input)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return [`tool "${tool.name}" has an input schema that cannot be projected: ${detail}`]
  }
  try {
    assertSupportedJsonSchema(schema)
  } catch (err) {
    if (err instanceof JsonSchemaError) {
      return err.violations.map((v) => `tool "${tool.name}" input schema: ${v}`)
    }
    throw err
  }
  if (!isObjectJsonSchema(schema)) {
    return [
      `tool "${tool.name}" input must be an object schema (tool arguments are named); got ${JSON.stringify(schema.type ?? 'an untyped schema')}`,
    ]
  }
  return []
}

function countBy(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}
