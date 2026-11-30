/**
 * App tool → DSH tool.
 *
 * One Moumantai `defineTool()` becomes one `ToolDefinition` registered on the
 * agent's OWN layer inside `setup(agentCtx)` (P7: own-layer registrations are
 * structurally exempt from `tools.restrict`). The adapter owns four things the
 * author never sees:
 *
 *  1. **Schema.** `parameters` is the real JSON Schema projection of the
 *     author's Zod input — one canonical converter, `@moumantai/app`'s
 *     `zodToJsonSchema`. `output.schema` is a real declaration too; an app tool
 *     may return any lossless-JSON value, which is the annotation-only node
 *     the enforced subset defines for exactly that.
 *  2. **Validation.** Arguments are parsed with the author's own Zod before the
 *     body runs. A failure never reaches the author: it becomes a DSH error
 *     result naming the offending paths, so a model that guessed the shape gets
 *     a correction instead of the app getting raw input.
 *  3. **Outcome mapping.** `{ error }` is a declared failure → `isError`.
 *     `{ missing }` is a failure that says so; on a tap it is also reported to
 *     the source, because the tap escalates to the agent to collect the values.
 *  4. **Announcement.** Every settled run emits `moumantai/tool/executed` so the
 *     face runtime can invalidate what the run may have changed.
 */
import { zodToJsonSchema } from '@moumantai/app'
import type { ToolContext, ToolDefinition as AppTool, ToolResult } from '@moumantai/app'
import type { Context } from '@deepseek-ai/cordis'
import { scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ResolvedToolSet, ToolDefinition, ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ActiveApp } from '@moumantai/runtime'
import type {} from '@moumantai/runtime'
import { originForCallId, type ToolOrigin } from './tool-origin.ts'

/** Scopes currently executing a direct UI tap (admits `invocation.model: false` tools). */
const tapActiveScopes = new WeakSet<ScopeKey>()

/** Whether `scope` is currently inside a UI-tap dispatch. */
export function isTapActive(scope: ScopeKey | undefined): boolean {
  return scope !== undefined && tapActiveScopes.has(scope)
}

/**
 * Resolve a step-admitted `ResolvedToolSet` for a UI tap on `agentCtx`,
 * admitting `invocation.model: false` tools for the duration of `run` only.
 */
export async function withTapToolSet<T>(
  agentCtx: Context,
  agent: Agent | undefined,
  signal: AbortSignal,
  run: (toolSet: ResolvedToolSet | undefined) => Promise<T>,
): Promise<T> {
  const scope = scopeOf(agentCtx) ?? (agent as ScopeKey | undefined)
  if (agent === undefined || scope === undefined) return await run(undefined)
  tapActiveScopes.add(scope)
  let toolSet: ResolvedToolSet | undefined
  try {
    toolSet = await agentCtx.tools.resolve({
      agent,
      modelSelection: { provider: '', model: '' },
      signal,
    })
  } finally {
    tapActiveScopes.delete(scope)
  }
  try {
    return await run(toolSet)
  } finally {
    toolSet.dispose()
  }
}

/** An app tool called with arguments its own schema rejects. */
export class AppToolArgsError extends HarnessError {
  constructor(
    toolName: string,
    readonly violations: string[],
  ) {
    super(
      `tool "${toolName}" rejected its arguments: ${violations.join('; ')}`,
      'MOUMANTAI_TOOL_ARGS',
    )
    this.name = 'AppToolArgsError'
  }
}

/** An app tool that reported missing inputs on a path that cannot collect them. */
export class AppToolMissingInputsError extends HarnessError {
  constructor(
    toolName: string,
    readonly fields: readonly string[],
  ) {
    super(
      `tool "${toolName}" needs values for ${fields.join(', ')}; ask the user for them, then call it again`,
      'MOUMANTAI_TOOL_MISSING_INPUTS',
    )
    this.name = 'AppToolMissingInputsError'
  }
}

/** An app tool that returned `{ error }`. */
export class AppToolFailure extends HarnessError {
  constructor(toolName: string, message: string) {
    super(message, 'MOUMANTAI_TOOL_FAILED')
    this.name = 'AppToolFailure'
    this.toolName = toolName
  }
  readonly toolName: string
}

/**
 * Everything a `ToolContext` needs that is not on `ActiveApp`: the chat scope,
 * the capability facades, the context writer, and the device a tap came from.
 */
export interface ToolContextSource {
  scope: string
  http?: ToolContext['http']
  cacheAsset?: ToolContext['cacheAsset']
  secrets: ToolContext['secrets']
  setContext(field: string, value: unknown): Promise<void>
  /**
   * The device a run acts for: the tapping device for a tap, the device whose
   * message opened the turn for the model — each captured when that work was
   * dispatched, so a screen that looks at the app meanwhile cannot take it.
   */
  deviceId(origin: ToolOrigin): string | undefined
  /**
   * A tap's tool answered `{ missing }`. Only the tap's own path can collect
   * the values (by asking the agent, v1's escalation), so it is told here.
   */
  missingInputs?(fields: readonly string[]): void
}

/**
 * An app tool's canonical output: any lossless JSON value.
 *
 * The enforced JSON Schema subset spells "unconstrained JSON" as a node with no
 * `type` and no `oneOf` — annotations only. An app author's `result` is exactly
 * that: a row, a list, a count, or `null`.
 */
export const APP_TOOL_OUTPUT_SCHEMA: JsonSchemaNode = {
  description: 'The app tool’s result value.',
}

/**
 * Deadline for an app tool that declares none. Two minutes, v1's number.
 *
 * Enforcement is `@deepseek-ai/dsh-tool-call-timeout-policy`, which the kernel
 * mounts: declaring `timeoutMs` on the registered definition is the whole
 * integration. The policy arms the deadline on `exec.signal` — the same signal
 * this adapter hands the author as `ctx.signal` — and substitutes a
 * `TOOL_TIMEOUT` error result when its own timer wins.
 *
 * Deliberately NOT a `Promise.race` in this adapter. The policy is documented
 * as cooperative "without racing or abandoning the tool promise", and for good
 * reason: abandoning a half-written transaction to answer the model early
 * yields a tool that reports failure and then succeeds. A body that ignores its
 * signal therefore runs to completion — which is also why every such body is
 * tracked (`ActiveApp.track`), so the database outlives it.
 */
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000

/** Project one app tool onto the DSH registry contract. */
export function adaptAppTool(
  ctx: Context,
  app: ActiveApp,
  tool: AppTool,
  source: ToolContextSource,
): ToolDefinition {
  return {
    name: tool.name,
    description: tool.description,
    parameters: zodToJsonSchema(tool.input),
    timeoutMs: tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    output: {
      schema: APP_TOOL_OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value ?? null) }]
      },
      presentationMeta(_args, value): JsonValue {
        return value
      },
    },
    execute: (args, exec) => executeAppTool(ctx, app, tool, source, args, exec),
  }
}

/**
 * One run of an app tool against an open app: build its `ToolContext`, run it
 * tracked, announce it. The registered definition's body, and the whole of a
 * draft preview's tap, which runs against its shadow instance with no agent and
 * so no registry to dispatch through.
 *
 * @param exec - the call id (its prefix is the run's `origin`) and cancellation.
 * @throws what {@link runAppTool} throws.
 */
export async function executeAppTool(
  ctx: Context,
  app: ActiveApp,
  tool: AppTool,
  source: ToolContextSource,
  args: unknown,
  exec: { callId: string; signal: AbortSignal },
): Promise<JsonValue> {
  const origin = originForCallId(String(exec.callId))
  const deviceId = source.deviceId(origin)
  let isError = true
  try {
    // `app.track` keeps the app's sqlite handle open until this call really
    // settles. Without it a dispose racing an in-flight tool closes the
    // database mid-write, which on Windows is a hard `EBUSY` on the next
    // artifact swap (P10) rather than something that retries away.
    const value = await app.track(
      runAppTool(tool, args, {
        db: app.db as ToolContext['db'],
        kv: app.kv,
        settings: app.settings,
        context: app.context,
        setContext: source.setContext,
        secrets: source.secrets,
        ...(source.http ? { http: source.http } : {}),
        ...(source.cacheAsset ? { cacheAsset: source.cacheAsset } : {}),
        scope: source.scope,
        ...(deviceId ? { originDeviceId: deviceId } : {}),
        signal: exec.signal,
      }),
    )
    isError = false
    return value
  } catch (error) {
    if (origin === 'ui' && error instanceof AppToolMissingInputsError) {
      source.missingInputs?.(error.fields)
    }
    throw error
  } finally {
    ctx.emit('moumantai/tool/executed', {
      appId: app.appId,
      toolName: tool.name,
      origin,
      ...(deviceId ? { deviceId } : {}),
      isError,
    })
  }
}

/**
 * Validate, run, and normalize one app tool. Exported for the UI-action path,
 * which pre-validates with the same Zod before it ever opens a command.
 *
 * @throws {AppToolArgsError} the author's schema rejected the arguments.
 * @throws {AppToolMissingInputsError} the author reported missing inputs.
 * @throws {AppToolFailure} the author returned `{ error }`.
 */
export async function runAppTool(
  tool: AppTool,
  args: unknown,
  toolCtx: ToolContext,
): Promise<JsonValue> {
  const parsed = parseAppToolArgs(tool, args)
  if (!parsed.ok) throw new AppToolArgsError(tool.name, parsed.violations)
  const out: ToolResult = await tool.execute(toolCtx, parsed.data)
  if (out?.missing) throw new AppToolMissingInputsError(tool.name, out.missing.fields)
  if (out?.error) throw new AppToolFailure(tool.name, out.error)
  return (out?.result ?? null) as JsonValue
}

/** Outcome of validating raw arguments against an app tool's own Zod schema. */
export type AppToolArgs =
  | { ok: true; data: unknown }
  | { ok: false; violations: string[]; missingRequired: string[] }

/**
 * Parse arguments with the author's Zod schema. The `violations` are the Zod
 * issues, path-qualified; `missingRequired` is the subset the UI can collect in
 * a modal (a top-level required key that was absent or undefined).
 */
export function parseAppToolArgs(tool: AppTool, args: unknown): AppToolArgs {
  const result = tool.input.safeParse(args ?? {})
  if (result.success) return { ok: true, data: result.data }
  const violations: string[] = []
  const missingRequired: string[] = []
  for (const issue of result.error.issues) {
    const path = issue.path.map((p) => String(p)).join('.')
    violations.push(path ? `${path}: ${issue.message}` : issue.message)
    const top = issue.path.length === 1 ? String(issue.path[0]) : undefined
    if (top && isMissingIssue(issue, args)) missingRequired.push(top)
  }
  return { ok: false, violations, missingRequired }
}

/**
 * Zod issue codes that a MISSING value produces, measured against zod 4.4.3:
 *
 *  - `invalid_type` — `z.string()`, `z.number()`, `z.object()`, `z.array()`
 *    ("expected string, received undefined");
 *  - `invalid_value` — `z.enum([...])` ("Invalid option");
 *  - `invalid_union` — `z.union([...])`, which is what
 *    `apps/todo`'s `reschedule_task.due_date` is;
 *  - `too_small` — a `.min(1)` string that arrived as `''`, which for a tap IS
 *    "the user has not typed anything yet".
 *
 * The last two were previously reachable only through a `/required/i` match on
 * the human-readable message — and neither zod message contains the word — so a
 * tap on a required enum or union never opened the missing-inputs modal and
 * came back as an opaque validation error instead.
 */
const MISSING_VALUE_CODES: ReadonlySet<string> = new Set([
  'invalid_type',
  'invalid_value',
  'invalid_union',
  'too_small',
])

/**
 * Whether a Zod issue means "this key was not supplied" rather than "wrong
 * value".
 *
 * Two conditions, and both are needed: the issue's code has to be one a missing
 * value produces, AND the key has to be genuinely absent in the arguments. The
 * second is what separates "you did not fill this in" from "what you filled in
 * is the wrong type" — the same code covers both.
 */
function isMissingIssue(issue: { code?: string }, args: unknown): boolean {
  const record = (args ?? {}) as Record<string, unknown>
  const path = (issue as { path?: PropertyKey[] }).path ?? []
  const key = path.length === 1 ? String(path[0]) : undefined
  if (key === undefined) return false
  const value = record[key]
  const supplied = key in record && value !== undefined && value !== ''
  if (supplied) return false
  return issue.code !== undefined && MISSING_VALUE_CODES.has(issue.code)
}

/**
 * Register an app's tools plus any synthesized extras on the agent's own layer.
 *
 * Every tool is registered, including `invocation.model === false` ones: a UI
 * tap dispatches through the same registry, so a tool the model may not call
 * still has to be callable. Model visibility is a prompt-assembly concern —
 * see `hideToolsFromModel` in `agent-binding/`.
 *
 * @returns the disposers, in registration order.
 */
export function registerAppTools(
  agentCtx: Context,
  ctx: Context,
  app: ActiveApp,
  source: ToolContextSource,
  extras: readonly ToolDefinition[] = [],
  skip: ReadonlySet<string> = new Set(),
): Array<() => void> {
  const tools: ToolRuntime = agentCtx.tools
  const disposers: Array<() => void> = []
  for (const tool of app.toolRegistry.values()) {
    if (skip.has(tool.name)) continue
    const adapted = adaptAppTool(ctx, app, tool, source)
    disposers.push(
      tool.invocation.model === false
        ? tools.register(adapted, { when: () => isTapActive(scopeOf(agentCtx)) })
        : tools.register(adapted),
    )
  }
  for (const extra of extras) disposers.push(tools.register(extra))
  return disposers
}
