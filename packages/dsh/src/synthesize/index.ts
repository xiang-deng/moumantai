/**
 * Tools the framework synthesizes for an app agent.
 *
 * Two of them, both registered on the agent's own layer beside the app's
 * authored tools:
 *
 *  - `view_<faceId>` — put the user on one face, and steer its view-state if it
 *    has any. **Every** face gets one, parameterized or not (v1 did too): the
 *    tool is the model's only way to change what the person is looking at, and a
 *    face with no filters is exactly the case where "show me the summary" has
 *    nothing else to say. For a face that declares `params` the parameters are
 *    the real JSON Schema of `defineFace({ params })` and the description states
 *    the face's own `paramsMerge` contract, because that is the one thing the
 *    model cannot infer from the schema: whether a call replaces the whole bag
 *    or composes with what is already set. For a paramless face the schema is an
 *    empty object and the call is pure navigation.
 *  - `update_context` — write one field of the app's LLM-visible context. Its
 *    `field` enum and per-field types come from the app's `context` Zod schema,
 *    and the value is validated against that field before it is stored.
 *
 * These live in the agent plane because they are `ToolDefinition`s for the
 * model; the face specs they read stay in `@moumantai/runtime` and arrive
 * through the leased `ActiveApp.faceRegistry`. `view_` is a reserved tool-name
 * prefix — `scripts/check-package-boundaries.mjs` allows this module alone to
 * mint one.
 */
import type { FaceDefinition, ToolParameter } from '@moumantai/app'
import type { AppSpec } from '@moumantai/app'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode, ParameterJsonSchema } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { originForCallId, type ToolOrigin } from '../tool-origin.ts'

/**
 * The reserved prefix. The value is mirrored by `VIEW_TOOL_PREFIX` in
 * `@moumantai/app`'s `define-tool`, which is where an app author's own tool is
 * refused for claiming it — this module mints the names, that one guards them.
 */
const VIEW_PREFIX = 'view_'

/**
 * `ToolSchema.parameters` is the open `Record<string, unknown>` an adapter
 * forwards to a provider; the enforced-subset node types are the same data with
 * a closed shape. One conversion, here, rather than a cast at each call site.
 */
function asParameters(schema: JsonSchemaNode): Record<string, unknown> {
  return { ...schema } as Record<string, unknown>
}

/** The synthesized tool name for one face. */
export function viewToolNameFor(faceId: string): string {
  return `${VIEW_PREFIX}${faceId}`
}

/** Whether a tool name is reserved for the synthesizer. */
export function isViewToolName(name: string): boolean {
  return name.startsWith(VIEW_PREFIX)
}

/**
 * The one exact name an app tool may not take.
 *
 * "May not" is now enforced rather than merely documented: `defineTool` in
 * `@moumantai/app` refuses it, mirroring this constant the way it mirrors
 * {@link VIEW_PREFIX}. Before that, an app was free to author the name — it
 * installed cleanly and then threw `already registered in this scope` the first
 * time its agent layer was set up, from a message naming neither the app nor
 * the tool, after which that app's chat could not be opened again.
 */
export const UPDATE_CONTEXT_TOOL = 'update_context'

/** A view call that arrived with no device to attribute it to. */
export class NoViewingDeviceError extends HarnessError {
  constructor(faceId: string) {
    super(
      `cannot change the view of "${faceId}": no device is currently viewing this app, so there is nothing to steer`,
      'MOUMANTAI_NO_VIEWING_DEVICE',
    )
    this.name = 'NoViewingDeviceError'
  }
}

/**
 * Writing one app's device-scoped face view-state.
 *
 * Merging, validation and the refresh that follows all belong to the face
 * runtime (`mmtFaces.setParams`), which owns the stored bag and its version —
 * the synthesizer's half of the contract is the model-facing *schema*, not a
 * second implementation of the merge rule.
 */
export interface FaceViewPort {
  /** The device the call acts for (a tap's, or the turn's), or `undefined`. */
  deviceId(origin: ToolOrigin): string | undefined
  /** Apply the call's arguments and return the effective bag. */
  write(
    deviceId: string,
    faceId: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>>
  /**
   * Put `deviceId` on this app's `faceId`.
   *
   * The shell owns the switch: this raises
   * `moumantai/navigate/requested { deviceId, appId, faceId }`, the same event
   * Home's launcher uses, and the device server answers it with a `Navigate`
   * wire message. v1 called `transport.setDeviceFocus` from inside the synth
   * tool for the same reason — a `view_` call that only rewrote stored params
   * left the user staring at the face they were already on.
   */
  navigate(deviceId: string, faceId: string): void
}

/**
 * Whether a face has view-state a `view_` call can steer.
 *
 * NOT the same question as "does this face get a `view_` tool" — every face
 * does. This one decides whether that tool takes arguments, carries a merge
 * note, and writes through `mmtFaces.setParams` (which refuses a paramless
 * face outright).
 */
export function isSteerable(face: FaceDefinition): boolean {
  return face.params !== undefined && Object.keys(face.params).length > 0
}

// ---------------------------------------------------------------------------
// view_<faceId>
// ---------------------------------------------------------------------------

/**
 * The JSON Schema for a face's view-state.
 *
 * In `merge` mode every property is optional and additionally accepts `null` —
 * that is the per-dimension reset — so the schema mirrors the semantics rather
 * than only the description. A paramless face falls out as the empty object
 * schema, which is exactly the no-arg navigation tool v1 synthesized.
 */
export function viewParamsSchema(face: FaceDefinition): ParameterJsonSchema {
  const merge = face.paramsMerge === 'merge'
  const properties: Record<string, JsonSchemaNode> = {}
  const required: string[] = []
  for (const [key, param] of Object.entries(face.params ?? {})) {
    properties[key] = paramSchema(param, merge)
    if (!merge && param.required) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  }
}

function paramSchema(param: ToolParameter, merge: boolean): JsonSchemaNode {
  const base: JsonSchemaNode = {
    type: param.type,
    ...(param.description ? { description: param.description } : {}),
  }
  if (!merge) return base
  return {
    oneOf: [base, { type: 'null', description: 'clear this filter' }],
    ...(param.description ? { description: param.description } : {}),
  }
}

/** The merge contract, spelled out for the model in the tool description. */
export function viewMergeNote(face: FaceDefinition): string {
  if (!isSteerable(face)) {
    return 'This face has no view-state; calling this switches the user’s screen to it.'
  }
  return face.paramsMerge === 'merge'
    ? 'Each call MERGES with the current view: fields you omit keep their value, and passing null for a field clears that one filter.'
    : 'Each call REPLACES the whole view-state: pass every field you want set, because fields you omit fall back to their defaults.'
}

/**
 * Build `view_<faceId>` for one face.
 *
 * Parameterized or not: the difference is the schema and whether the call also
 * writes view-state. Both navigate.
 */
export function synthesizeViewTool(face: FaceDefinition, port: FaceViewPort): ToolDefinition {
  const name = viewToolNameFor(face.id)
  const description = [face.viewToolDescription, viewMergeNote(face)].filter(Boolean).join(' ')
  return {
    name,
    description,
    parameters: asParameters(viewParamsSchema(face)),
    output: {
      schema: {
        type: 'object',
        properties: {
          faceId: { type: 'string' },
          params: { type: 'object', additionalProperties: true },
        },
        required: ['faceId', 'params'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args, exec) {
      const deviceId = port.deviceId(originForCallId(String(exec.callId)))
      if (!deviceId) throw new NoViewingDeviceError(face.id)
      // `setParams` refuses a face that declares none, so a paramless view call
      // is navigation only — there is no bag to write.
      const params = isSteerable(face)
        ? await port.write(deviceId, face.id, (args ?? {}) as Record<string, unknown>)
        : {}
      port.navigate(deviceId, face.id)
      return { faceId: face.id, params: params as JsonValue }
    },
  }
}

// ---------------------------------------------------------------------------
// update_context
// ---------------------------------------------------------------------------

/** A `update_context` call naming a field the app never declared. */
export class UnknownContextFieldError extends HarnessError {
  constructor(field: string, known: readonly string[]) {
    super(
      `"${field}" is not an app preference; the app declares ${known.join(', ') || 'none'}`,
      'MOUMANTAI_UNKNOWN_CONTEXT_FIELD',
    )
    this.name = 'UnknownContextFieldError'
  }
}

/** A `update_context` value the field's own schema rejects. */
export class InvalidContextValueError extends HarnessError {
  constructor(field: string, violations: readonly string[]) {
    super(
      `"${field}" rejected that value: ${violations.join('; ')}`,
      'MOUMANTAI_INVALID_CONTEXT_VALUE',
    )
    this.name = 'InvalidContextValueError'
  }
}

/** A Zod object schema reduced to what the synthesizer reads off it. */
interface ContextShape {
  [field: string]: {
    safeParse(value: unknown): { success: boolean; error?: { issues: Array<{ message: string }> } }
  }
}

/**
 * The declared context fields of an app spec, in declaration order.
 * An app with no `context` schema (or a non-object one) declares none, and no
 * `update_context` tool is synthesized for it.
 */
export function contextFields(spec: Pick<AppSpec, 'context'>): string[] {
  return Object.keys(contextShape(spec) ?? {})
}

function contextShape(spec: Pick<AppSpec, 'context'>): ContextShape | undefined {
  const shape = (spec.context as unknown as { shape?: unknown } | undefined)?.shape
  if (!shape || typeof shape !== 'object') return undefined
  return shape as ContextShape
}

/** Writing one field of the app's LLM-visible context. */
export interface ContextWritePort {
  set(field: string, value: unknown): Promise<void>
}

/**
 * Build `update_context`, or `null` for an app that declares no context schema.
 */
export function synthesizeUpdateContextTool(
  spec: Pick<AppSpec, 'context'>,
  port: ContextWritePort,
): ToolDefinition | null {
  const shape = contextShape(spec)
  const fields = Object.keys(shape ?? {})
  if (!shape || fields.length === 0) return null
  return {
    name: UPDATE_CONTEXT_TOOL,
    description:
      'Record a durable app preference the user stated, so later turns and face resolvers see it. ' +
      `Fields: ${fields.join(', ')}.`,
    parameters: {
      type: 'object',
      properties: {
        field: { type: 'string', enum: fields, description: 'The preference to write.' },
        value: { description: 'The new value; it must satisfy the field’s declared type.' },
      },
      required: ['field', 'value'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { field: { type: 'string' } },
        required: ['field'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args) {
      const { field, value } = (args ?? {}) as { field?: string; value?: unknown }
      const declared = field ? shape[field] : undefined
      if (!field || !declared) throw new UnknownContextFieldError(String(field), fields)
      const parsed = declared.safeParse(value)
      if (!parsed.success) {
        throw new InvalidContextValueError(
          field,
          parsed.error?.issues.map((i) => i.message) ?? ['invalid value'],
        )
      }
      await port.set(field, value)
      return { field }
    },
  }
}
