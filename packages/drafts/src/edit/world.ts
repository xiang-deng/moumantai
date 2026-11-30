/**
 * The edit world: everything one `edit:<draftId>` agent can see and do,
 * registered on the agent's own layer by `mmtAgentBinding` through
 * `EditWorld.bind`, after the agent joined the `mmt-edit` preset (DSH's file
 * tools) and before the binding restricts away every global. Every
 * registration here is a Cordis effect on `agentCtx`, so all of it unwinds when
 * the agent is disposed.
 *
 * - the build, review and planning tools (`./tools.ts`);
 * - the guard that confines the preset's file tools to the draft and the read
 *   roots (`./policy.ts`) — DSH confines no read, and its write fence alone
 *   would also allow temp directories and the draft's `node_modules`;
 * - the prompt section (`./prompt.ts`), re-read on every assembly;
 * - the auto-reload: when a turn that wrote to the draft goes idle, the preview
 *   is rebuilt (v1 reloaded after every turn; a read-only turn changes nothing).
 *
 * @module @moumantai/drafts/edit/world
 */
import type { Context } from '@deepseek-ai/cordis'
import path from 'node:path'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { hostModulesDir } from '../paths.ts'
import type { Draft } from '../summary.ts'
import { deniedCall, type EditRoots } from './policy.ts'
import { editPrompt } from './prompt.ts'
import { editTools, type EditHost, type EditSession } from './tools.ts'

/** The prompt band Moumantai's own sections use (the binding's `ORDER.skill`). */
const PROMPT_ORDER = 100

/** The preset's tools that change a file in the draft. */
const WRITING_TOOLS: ReadonlySet<string> = new Set(['write', 'edit'])

/** What `bind` needs from the drafts service beyond the tools' own needs. */
export interface EditWorldHost extends EditHost {
  get(draftId: string): Draft | undefined
  dir(draftId: string): string
}

/**
 * Compose one edit agent's world.
 *
 * @param ctx - the drafts service's context.
 * @param host - the drafts service.
 * @param agentCtx - the agent's own context.
 * @param draftId - the draft it edits.
 * @throws when the draft does not exist.
 */
export async function bindEditWorld(
  ctx: Context,
  host: EditWorldHost,
  agentCtx: Context,
  draftId: string,
): Promise<void> {
  if (!host.get(draftId)) throw new Error(`draft "${draftId}" not found`)
  const dir = host.dir(draftId)
  const liveDir = (): string | undefined => {
    const draft = host.get(draftId)
    return draft?.kind === 'edit' && draft.appId !== undefined
      ? ctx.mmtDirectory.get(draft.appId)?.packageDir
      : undefined
  }
  // The host's own SDK, so the agent can read the types a new app is written
  // against through its draft's `node_modules` link.
  const modules = hostModulesDir()
  const sdk = modules === undefined ? [] : [path.join(modules, '@moumantai', 'app')]
  // Read per call, so an app installed mid-session is readable.
  const roots = (): EditRoots => ({
    draft: dir,
    read: [...ctx.mmtDirectory.list().map((app) => app.packageDir), ...sdk],
  })
  const session: EditSession = { draftId, dir, baseline: liveDir, dirty: false }

  for (const definition of editTools(ctx, host, session)) agentCtx.tools.register(definition)

  // Agent-scoped and monotonic: no later listener can allow what it denies.
  agentCtx.tools.guard((exec) => deniedCall(roots(), exec.name, exec.arguments))

  agentCtx.systemPrompt.section({
    name: 'moumantai:edit',
    order: PROMPT_ORDER,
    text: () => {
      const draft = host.get(draftId)
      const live = liveDir()
      return editPrompt({
        draftId,
        kind: draft?.kind ?? 'edit',
        ...(draft?.appId === undefined ? {} : { appId: draft.appId }),
        dir,
        ...(live === undefined ? {} : { liveDir: live }),
        apps: ctx.mmtDirectory
          .list()
          .map((app) => ({ appId: app.appId, packageDir: app.packageDir })),
      })
    },
  })

  // Scope-filtered to this agent's calls. Only a call that succeeded changed
  // anything; the guard has already kept every write inside the draft.
  agentCtx.on('tools/result', (exec, result) => {
    if (!result.isError && WRITING_TOOLS.has(exec.name)) session.dirty = true
  })

  const logger = ctx.logger('mmt-drafts')
  agentCtx.on('agent/status', ({ status }) => {
    if (status !== 'idle' || !session.dirty) return
    session.dirty = false
    void host.reload(draftId).then(
      (outcome) => {
        if (!outcome.ok)
          logger.info('draft %s did not reload after a turn: %s', draftId, outcome.error)
      },
      (error: unknown) => logger.warn('draft %s reload after a turn threw: %s', draftId, error),
    )
  })
}
