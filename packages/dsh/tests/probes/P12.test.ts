/**
 * P12, as a DSH-bump tripwire.
 *
 * `dsh-commands` is the durable record behind every UI-action tap (T3.5), so
 * three facts have to keep holding across a DSH bump:
 *
 *  - `commands.execute` RETURNS a `CommandExecution` for any settled result,
 *    including a handler's declared `kind: 'error'`;
 *  - it RETURNS `undefined` for an admission miss (unknown name, bad syntax)
 *    and logs nothing for it;
 *  - it REJECTS on a thrown handler and on a pre-aborted signal, and a thrown
 *    handler has ALREADY written `command/done { kind: 'error' }`, so a caller
 *    must not write a second failure event.
 *
 * Plus the two shape rules the tap mapping depends on: names match
 * `^[a-z][a-z0-9_-]*$`, and `args` is the raw line tail.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-commands'
import { bootTestHost, type TestHost } from '@moumantai/test-support'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/** Register one command on the agent's OWN layer, the way `setup` does. */
async function registerOnAgent(
  agentCtx: Context,
  name: string,
  handler: () => unknown,
): Promise<() => void> {
  // P12: `agentCtx.commands` is not injectable without this — a scoped
  // registration needs a command-injected child of the agent context.
  let dispose: (() => void) | undefined
  await agentCtx.inject(['commands'], (scoped) => {
    dispose = scoped.commands.register({
      name,
      description: `probe ${name}`,
      handler: handler as never,
    })
  })
  return dispose ?? (() => {})
}

function commandEvents(agent: Agent): SessionEvent[] {
  return agent.session
    .snapshotEvents()
    .filter((e) => e.type === 'command/run' || e.type === 'command/done')
}

describe('P12 — command execution outcomes', () => {
  it('returns for a settled result, returns undefined for an admission miss, rejects on a throw', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    const handle = await ctx.mmtAppAgents.getOrResume('home')
    const { agent } = handle

    const offOk = await registerOnAgent(agent.ctx, 'probe-ok', () => ({
      kind: 'success',
      text: 'fine',
    }))
    const offErr = await registerOnAgent(agent.ctx, 'probe-err', () => ({
      kind: 'error',
      text: 'nope',
    }))
    const offThrow = await registerOnAgent(agent.ctx, 'probe-throw', () => {
      throw new Error('handler exploded')
    })
    try {
      // 1. settled success → returned, with a pairing id.
      const ok = await agentCtx.commands.execute(
        agent,
        '/probe-ok  {"a":1}',
        [],
        new AbortController().signal,
      )
      expect(ok?.result).toEqual({ kind: 'success', text: 'fine' })
      expect(String(ok?.commandId).length).toBeGreaterThan(0)

      // 2. a DECLARED error is still a settled result — returned, not thrown.
      const declared = await agentCtx.commands.execute(
        agent,
        '/probe-err',
        [],
        new AbortController().signal,
      )
      expect(declared?.result).toEqual({ kind: 'error', text: 'nope' })

      // 3. unknown name → undefined, and nothing logged for it.
      const before = commandEvents(agent).length
      const miss = await agentCtx.commands.execute(
        agent,
        '/no-such-command',
        [],
        new AbortController().signal,
      )
      expect(miss).toBeUndefined()
      expect(commandEvents(agent)).toHaveLength(before)

      // 4. a thrown handler rejects — and has already written command/done.
      await expect(
        agentCtx.commands.execute(agent, '/probe-throw', [], new AbortController().signal),
      ).rejects.toThrow(/exploded/)
      const done = commandEvents(agent).filter((e) => e.type === 'command/done')
      expect(done.filter((e) => e.data.kind === 'error')).toHaveLength(2)

      // 5. a pre-aborted signal rejects and writes NO events.
      const aborted = new AbortController()
      aborted.abort()
      const beforeAbort = commandEvents(agent).length
      await expect(
        agentCtx.commands.execute(agent, '/probe-ok', [], aborted.signal),
      ).rejects.toThrow()
      expect(commandEvents(agent)).toHaveLength(beforeAbort)
    } finally {
      offOk()
      offErr()
      offThrow()
    }
  }, 180_000)

  it('records the raw line tail as `args`, and only for the resolved name', async () => {
    host = await bootTestHost()
    const { ctx, agentCtx } = host
    const { agent } = await ctx.mmtAppAgents.getOrResume('home')
    const off = await registerOnAgent(agent.ctx, 'probe-args', () => ({ kind: 'success' }))
    try {
      await agentCtx.commands.execute(
        agent,
        '/probe-args {"text":"milk"}',
        [],
        new AbortController().signal,
      )
      const run = commandEvents(agent).find((e) => e.type === 'command/run')
      expect(run).toBeDefined()
      if (run?.type !== 'command/run') throw new Error('unreachable')
      expect(run.data.name).toBe('probe-args')
      expect(run.data.args).toBe(' {"text":"milk"}')
      expect(run.data.source).toEqual({ kind: 'user' })
    } finally {
      off()
    }
  }, 180_000)

  it('rejects a command name outside ^[a-z][a-z0-9_-]*$', async () => {
    host = await bootTestHost()
    const { ctx } = host
    const { agent } = await ctx.mmtAppAgents.getOrResume('home')
    await expect(
      registerOnAgent(agent.ctx, 'Probe_Bad', () => ({ kind: 'success' })),
    ).rejects.toThrow()
  }, 180_000)
})
