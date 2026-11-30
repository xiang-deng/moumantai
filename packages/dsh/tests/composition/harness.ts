/**
 * Shared helpers for the agent-plane composition tests.
 *
 * Not a `.test.ts` file, so vitest does not collect it (`packages/**\/tests/**\/*.test.ts`).
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { turnEndingOf, waitFor, type TestHost, type TurnEnding } from '@moumantai/test-support'
import '@moumantai/dsh'
import type { EditWorld } from '@moumantai/dsh'

/**
 * Stand in for the drafts plane's edit world, so an `edit:` scope opens.
 *
 * These tests use `edit:<id>` as the scope that needs no installed app; the
 * real world is `packages/drafts`', which a default boot does not mount.
 *
 * @param bind - what the world composes; nothing by default.
 * @param restarted - told when the agent plane starts a draft's conversation over.
 * @returns the registration's disposer.
 */
export function stubEditWorld(
  host: TestHost,
  bind: EditWorld['bind'] = async () => {},
  dir: EditWorld['dir'] = (draftId) => path.join(host.home, 'stub-drafts', draftId),
  restarted: EditWorld['restarted'] = async () => {},
): () => void {
  return host.ctx.mmtAgentBinding.registerEditWorld({
    bind,
    dir: (draftId) => {
      const target = dir(draftId)
      mkdirSync(target, { recursive: true })
      return target
    },
    restarted,
  })
}

/** One user turn on a scope, awaited to quiescence. */
export async function say(
  host: TestHost,
  scope: string,
  text: string,
  options: { requestId?: string; deviceId?: string } = {},
): Promise<string> {
  const requestId = options.requestId ?? crypto.randomUUID()
  const handle = await host.ctx.mmtAppAgents.getOrResume(scope)
  handle.agent.followup(
    createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'moumantai',
        channel: 'chat',
        requestId,
        ...(options.deviceId === undefined ? {} : { deviceId: options.deviceId }),
      },
    }),
  )
  await handle.agent.whenIdle()
  return requestId
}

/** The visible chat rows for a scope, as `role:text`. */
export function rows(host: TestHost, scope: string): string[] {
  return host.ctx.mmtChat.snapshot(scope).payload.messages.map((m) => `${m.role}:${m.text}`)
}

/**
 * How the turn that ran `requestId` ended, once it has — read from the session
 * log of whichever live agent ran it.
 */
export async function settledTurn(host: TestHost, requestId: string): Promise<TurnEnding> {
  return waitFor(() => {
    for (const scope of host.ctx.mmtAppAgents.listLive()) {
      const session = host.ctx.mmtAppAgents.peek(scope)?.agent.session
      const ending = turnEndingOf(session, requestId)
      if (ending !== undefined) return ending
    }
    return undefined
  }, 30_000)
}
