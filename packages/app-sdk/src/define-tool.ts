import type { z } from 'zod'
import type { AppIo } from './app-io.ts'
import { UnrepresentableSchemaError, zodToJsonSchema } from './zod-json-schema.ts'

/**
 * The prefix the framework mints `view_<faceId>` tools under.
 *
 * Here because this is where an authored name is refused. The agent plane's
 * synthesizer (`@moumantai/dsh`'s `synthesize`) mirrors the same literal and
 * mints the names; this end guards them.
 */
export const VIEW_TOOL_PREFIX = 'view_'

/**
 * The other name the framework synthesizes onto an app agent's own layer.
 *
 * `update_context` writes one field of the app's LLM-visible context. It was
 * documented as reserved and enforced nowhere: an app that authored the name
 * installed cleanly and then threw `already registered in this scope` the first
 * time its agent was set up — after which that app's chat could not be opened
 * again, from a message naming neither the app nor the tool.
 */
export const UPDATE_CONTEXT_TOOL = 'update_context'

/**
 * Why a tool may not be called `name`, or `undefined` when it may.
 *
 * @param name - the authored tool name.
 * @returns the reason, phrased for the author.
 */
export function reservedToolName(name: string): string | undefined {
  if (name.startsWith(VIEW_TOOL_PREFIX)) {
    return (
      `"${VIEW_TOOL_PREFIX}" is reserved: the framework synthesizes one ${VIEW_TOOL_PREFIX}<faceId> ` +
      'tool per face, and a tool of the same name collides with it'
    )
  }
  if (name === UPDATE_CONTEXT_TOOL) {
    return (
      `"${UPDATE_CONTEXT_TOOL}" is reserved: the framework synthesizes it for every app that ` +
      'declares a `context` schema, and registering both fails the agent setup with ' +
      '"already registered in this scope" — which takes this app’s chat down for good'
    )
  }
  return undefined
}

export type ToolInvocationUi = 'direct' | 'agent' | 'forbidden'

export interface ToolInvocation {
  model?: boolean
  ui?: ToolInvocationUi
}

/**
 * What a tool's `execute` receives: the app's whole I/O surface ({@link AppIo})
 * plus the two things only a *call* has — who is asking.
 */
export interface ToolContext extends AppIo {
  /** Chat scope the call arrived on: `'home'` or `'app:<appId>'`. */
  scope: string
  /** The device that tapped, when the call came from a UI action. */
  originDeviceId?: string
}

export interface ToolResult {
  result: unknown
  error?: string
  missing?: { fields: string[]; provided: Record<string, unknown> }
}

export interface ToolDefinition<I extends z.ZodType = z.ZodType> {
  name: string
  description: string
  invocation: { model: boolean; ui: ToolInvocationUi }
  input: I
  /**
   * Cooperative deadline for one call, in milliseconds. Omitted means the
   * host's default (two minutes). Declaring it asserts the body observes
   * `ctx.signal` — the host arms the deadline on that signal and reports the
   * expiry as a tool error, but it cannot interrupt code that ignores it.
   */
  timeoutMs?: number
  execute: (ctx: ToolContext, args: z.infer<I>) => Promise<ToolResult>
}

export function defineTool<I extends z.ZodType>(spec: {
  name: string
  description: string
  input: I
  execute: ToolDefinition<I>['execute']
  invocation?: ToolInvocation
  timeoutMs?: number
}): ToolDefinition<I> {
  if (!spec.name) throw new Error('defineTool: name is required')
  if (!spec.description) throw new Error('defineTool: description is required')
  if (!spec.input) throw new Error('defineTool: input is required')
  if (typeof spec.execute !== 'function') throw new Error('defineTool: execute is required')
  const reserved = reservedToolName(spec.name)
  if (reserved !== undefined) throw new Error(`defineTool(${spec.name}): ${reserved}`)
  // The arguments a model sends are JSON. A construct with no JSON form is not
  // a hint the projection can drop — it is a gate nothing can pass, so the tool
  // would install, appear in the model's tool list, and fail every call inside
  // the author's own `safeParse`. Projecting here costs one walk per tool at
  // import and moves that discovery to the line that wrote it.
  try {
    zodToJsonSchema(spec.input)
  } catch (error) {
    if (error instanceof UnrepresentableSchemaError) {
      throw new Error(`defineTool(${spec.name}): input ${error.message}`)
    }
    throw error
  }
  if (spec.timeoutMs !== undefined && (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0)) {
    throw new Error(
      `defineTool(${spec.name}): timeoutMs must be a positive finite number of milliseconds`,
    )
  }
  return Object.freeze({
    name: spec.name,
    description: spec.description,
    input: spec.input,
    execute: spec.execute,
    ...(spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs }),
    invocation: {
      model: spec.invocation?.model ?? true,
      ui: spec.invocation?.ui ?? 'forbidden',
    },
  })
}
