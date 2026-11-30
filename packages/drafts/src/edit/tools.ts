/**
 * The edit agent's own tools — the build, review and planning half of its
 * world. Reading, writing, editing and searching files are DSH's tools from
 * the `mmt-edit` preset (`read`, `write`, `edit`, `glob`, `grep`), confined to
 * the draft by the world's guard (`./policy.ts`).
 *
 * Each is a DSH `defineTool`, registered on the agent's own layer. Every tool
 * answers with text; a failure the model can act on — a build error, a type
 * error, a review that is not ready — is a thrown error, which the registry
 * turns into an error result carrying the message.
 *
 * @module @moumantai/drafts/edit/tools
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { migrateGenAsync, resolveDrizzleKit } from '@moumantai/app-tools'
import { TodoStatus } from '@moumantai/protocol/generated/moumantai/v1'
import type { DraftOutcome } from '../index.ts'
import type {} from '../events.ts'
import { typecheckDraft, type TypecheckResult } from './typecheck.ts'

/** What the tools need from the drafts service. */
export interface EditHost {
  /** Build + stage-validate + id rule, nothing mounted. Throws what fails. */
  validate(draftId: string): Promise<void>
  reload(draftId: string): Promise<DraftOutcome>
  markReady(draftId: string, summary: string): Promise<void>
}

/** One edit agent's draft, as its tools see it. */
export interface EditSession {
  draftId: string
  /** The draft directory. */
  dir: string
  /** The live app's source, for "what changed"; `undefined` for a new app. */
  baseline(): string | undefined
  /** A file in the draft was written since the last reload. */
  dirty: boolean
}

/** Deadline for the tools that run a subprocess (they honour the signal). */
const SUBPROCESS_TIMEOUT_MS = 300_000

/** Type errors shown before the rest are counted. */
const TYPE_ERRORS_SHOWN = 50

const TODO_STATUS = {
  pending: TodoStatus.PENDING,
  in_progress: TodoStatus.IN_PROGRESS,
  completed: TodoStatus.COMPLETED,
} as const

/** Every tool answers with one text block. */
const TEXT = {
  schema: { type: 'string' },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
} as const

/**
 * The tool set for one edit agent.
 *
 * @param ctx - the drafts service's context (for `emit`).
 * @param host - the drafts service.
 * @param session - the draft this agent edits.
 */
export function editTools(ctx: Context, host: EditHost, session: EditSession): ToolDefinition[] {
  const { draftId } = session
  const typecheck = (signal: AbortSignal): Promise<TypecheckResult> =>
    typecheckDraft(session.dir, session.baseline(), signal)

  return [
    defineTool({
      name: 'validate_app',
      description:
        'Build the draft and run the host’s install validation (manifest, faces, tools, components), without touching the preview.',
      parameters: {},
      output: TEXT,
      execute: async () => {
        await host.validate(draftId)
        return 'The draft builds and passes validation.'
      },
    }),
    defineTool({
      name: 'typecheck',
      description:
        'Run tsc over the draft and report type errors in the files you changed (errors elsewhere do not block). Skipped, not failed, when TypeScript is unavailable.',
      parameters: {},
      output: TEXT,
      timeoutMs: SUBPROCESS_TIMEOUT_MS,
      execute: async (_args, exec) => {
        const result = await typecheck(exec.signal)
        if (!result.ok) throw new Error(typeErrors(result.errors))
        return result.skipped === undefined
          ? 'No type errors in the files you changed.'
          : `Typecheck skipped: ${result.skipped}.`
      },
    }),
    defineTool({
      name: 'generate_migration',
      description:
        'Run drizzle-kit generate for the draft’s schema.ts (writing drizzle/), then reload the preview so its copy of the data is migrated.',
      parameters: {},
      output: TEXT,
      timeoutMs: SUBPROCESS_TIMEOUT_MS,
      execute: async (_args, exec) => {
        // Where it writes is not forced: drizzle-kit refuses `--out` beside a
        // config, so a draft's own `drizzle.config.*` decides — and is run.
        // That is the draft's code executing, which the spec's Constraints
        // own; the guard governs the file tools, not it.
        const bin = resolveDrizzleKit(session.dir)
        if (bin === 'npx') {
          throw new Error(
            "drizzle-kit is not installed in the app's node_modules; the user must add it to the app's devDependencies",
          )
        }
        const result = await migrateGenAsync(session.dir, {
          signal: exec.signal,
          drizzleKitBin: bin,
        })
        if (result.status !== 0 || result.failure !== undefined) {
          const why = result.failure?.message ?? `exit ${result.status}`
          throw new Error(`drizzle-kit generate failed (${why}):\n${result.output.slice(-4000)}`)
        }
        if (result.created.length === 0) return 'No schema changes: nothing to generate.'
        const files = result.created.map((file) => `drizzle/${file}`).join(', ')
        // The reload below picks up every file written so far.
        session.dirty = false
        const reloaded = await host.reload(draftId)
        if (!reloaded.ok) {
          throw new Error(`Generated ${files}, but the preview did not reload: ${reloaded.error}`)
        }
        return `Generated ${files}; the preview reloaded and its data is migrated.`
      },
    }),
    defineTool({
      name: 'request_promote_review',
      description:
        'Finish: re-run validate_app and typecheck and, if both pass, mark the draft ready for the user to review. You never promote; the user does.',
      parameters: {
        summary: {
          type: 'string',
          required: true,
          description:
            'One paragraph: what changed, new migrations, refresh tasks that call external services, secrets the user must add.',
        },
      },
      output: TEXT,
      timeoutMs: SUBPROCESS_TIMEOUT_MS,
      execute: async ({ summary }, exec) => {
        nonEmpty('summary', summary)
        try {
          await host.validate(draftId)
        } catch (error) {
          throw new Error(`Not ready — validate_app failed: ${messageOf(error)}`)
        }
        const types = await typecheck(exec.signal)
        if (!types.ok) throw new Error(`Not ready — ${typeErrors(types.errors)}`)
        // A review asked for by a turn that was cancelled or timed out is not
        // a review the agent is still standing behind.
        exec.signal.throwIfAborted()
        await host.markReady(draftId, summary)
        return 'The draft is marked ready for review. Tell the user what you changed; they will preview it and decide whether to promote it.'
      },
    }),
    defineTool({
      name: 'todo_write',
      description:
        'Replace your task list (send the full list every time). The user sees it beside the chat.',
      parameters: {
        todos: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              content: {
                type: 'string',
                required: true,
                description: 'The task, imperative ("Add the pinned column").',
              },
              status: {
                type: 'string',
                required: true,
                enum: ['pending', 'in_progress', 'completed'],
              },
              active_form: {
                type: 'string',
                required: true,
                description: 'The task while it runs ("Adding the pinned column").',
              },
            },
          },
        },
      },
      output: TEXT,
      execute: async ({ todos }) => {
        for (const [i, todo] of todos.entries()) {
          nonEmpty(`todos.${i}.content`, todo.content)
          nonEmpty(`todos.${i}.active_form`, todo.active_form)
        }
        ctx.emit('moumantai/draft/todos', {
          draftId,
          todos: todos.map((todo) => ({
            content: todo.content,
            status: TODO_STATUS[todo.status],
            activeForm: todo.active_form,
          })),
        })
        return 'Todos updated.'
      },
    }),
  ]
}

/** The schema says "a string"; an empty one is refused here, by name. */
function nonEmpty(name: string, value: string): void {
  if (value.length === 0) throw new Error(`${name} must not be empty`)
}

function typeErrors(errors: readonly string[]): string {
  const shown = errors.slice(0, TYPE_ERRORS_SHOWN).join('\n')
  const more = errors.length - TYPE_ERRORS_SHOWN
  return `type errors in the files you changed:\n${shown}${more > 0 ? `\n[truncated: ${more} more errors]` : ''}`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
