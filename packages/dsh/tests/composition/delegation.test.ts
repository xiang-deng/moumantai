/**
 * Delegation (T3.11) on a real Loader-booted host with the scripted LLM.
 *
 * The target scope is Home's own (`appIdToScope('home') === 'home'`): lane G
 * has no installer, so Home is the one app whose data plane is warm without
 * one. That exercises every part of the mechanism under test — followup with a
 * relay source, claim correlation by MESSAGE identity, the bounded waits, the
 * per-turn summary, and the inbox pull-back on abort.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { bootTestHost, type TestHost } from '@moumantai/test-support'
import type { DelegationCompleted, DelegationDiscarded } from '@moumantai/dsh'
import { rows } from './harness.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

const call = {
  requestId: 'call-1',
  homeSessionId: 'home-session',
  homeMessageId: 'home-message',
}

describe('delegation', () => {
  it('runs a delegated turn and summarizes exactly that turn', async () => {
    host = await bootTestHost({ reply: 'you have 3 unread notes' })
    const outcome = (await host.ctx.mmtDelegation.delegate({
      appId: 'home',
      text: 'how many notes do I have?',
      ...call,
    })) as DelegationCompleted

    expect(outcome.discarded).toBeFalsy()
    expect(outcome.appId).toBe('home')
    expect(outcome.turn).toBe(1)
    expect(outcome.summary).toBe('you have 3 unread notes')
    expect(outcome.messageIds).toHaveLength(1)
    expect(outcome.sessionId).toBe(String(host.ctx.mmtAppAgents.peek('home')?.agent.id))

    // The delegated exchange is in the target's own log, marked as relayed.
    const window = host.ctx.mmtChat.snapshot('home').payload.messages
    expect(window.map((m) => `${m.role}:${m.text}`)).toEqual([
      'user:how many notes do I have?',
      'assistant:you have 3 unread notes',
    ])
    expect(window[0]!.source).toBe('home')
    expect(window[0]!.clientCommandId).toBe('call-1')
  }, 180_000)

  it('summarizes only the delegated turn, not the whole conversation', async () => {
    host = await bootTestHost()
    const { ctx } = host
    ctx.mmtTestLlm.scriptNext(['answer for turn one', 'answer for turn two'])

    const first = (await ctx.mmtDelegation.delegate({
      appId: 'home',
      text: 'first question',
      ...call,
      requestId: 'call-1',
    })) as DelegationCompleted
    const second = (await ctx.mmtDelegation.delegate({
      appId: 'home',
      text: 'second question',
      ...call,
      requestId: 'call-2',
    })) as DelegationCompleted

    expect(first.summary).toBe('answer for turn one')
    expect(second.summary).toBe('answer for turn two')
    expect(second.turn).toBe(first.turn + 1)
    expect(second.messageIds).not.toEqual(first.messageIds)
  }, 180_000)

  it('an aborted call is discarded and leaves no answer behind', async () => {
    host = await bootTestHost({ reply: 'should never be summarized' })
    const controller = new AbortController()
    controller.abort()

    const outcome = (await host.ctx.mmtDelegation.delegate({
      appId: 'home',
      text: 'cancel me',
      ...call,
      signal: controller.signal,
    })) as DelegationDiscarded

    expect(outcome.discarded).toBe(true)
    expect(outcome.reason).toBe('aborted')
    expect(outcome).not.toHaveProperty('summary')
    expect(outcome.cancelled).toBe(false)

    // Nothing was sent at all: no lease was taken and no agent was opened for
    // work whose answer nobody is waiting for.
    expect(host.ctx.mmtAppAgents.peek('home')).toBeUndefined()
    expect(rows(host, 'home')).toEqual([])
  }, 180_000)

  it('an abort at the moment of claim cancels the app’s turn too', async () => {
    host = await bootTestHost({
      patch: [
        { id: 'mmt-test-llm', config: { provider: 'mock', reply: 'too late', delayMs: 1_000 } },
      ],
    })
    const { ctx } = host
    const handle = await ctx.mmtAppAgents.getOrResume('home')
    const controller = new AbortController()
    // Registered before `delegate` adds its own, so it runs first: the abort
    // lands in the same dispatch as the claim.
    const off = handle.agent.ctx.on('agent/inbox/claimed', () => controller.abort(), {
      prepend: true,
    })
    try {
      const outcome = (await ctx.mmtDelegation.delegate({
        appId: 'home',
        text: 'abort me mid-flight',
        ...call,
        signal: controller.signal,
      })) as DelegationDiscarded

      expect(outcome.discarded).toBe(true)
      expect(outcome.reason).toBe('aborted')
      // Already claimed, so it could not be pulled back out: its turn was
      // cancelled instead, since nobody is waiting for its answer.
      expect(outcome.cancelled).toBe(true)
    } finally {
      off()
    }
    await handle.agent.whenIdle()
    // Cancelled inside its claim, the turn closed before the message entered
    // the log: no request row, and above all no answer nobody asked for.
    expect(rows(host, 'home')).toEqual([])
    expect(host.ctx.mmtChat.snapshot('home').payload.turnStatus).toBe('aborted')
  }, 180_000)

  it('a wait that times out after the claim cancels the app’s turn', async () => {
    host = await bootTestHost({
      patch: [
        { id: 'mmt-test-llm', config: { provider: 'mock', reply: 'too late', delayMs: 3_000 } },
      ],
    })
    const outcome = (await host.ctx.mmtDelegation.delegate({
      appId: 'home',
      text: 'slow question',
      ...call,
      turnTimeoutMs: 200,
    })) as DelegationDiscarded

    expect(outcome).toEqual({
      discarded: true,
      appId: 'home',
      reason: 'turn-timeout',
      cancelled: true,
    })
    await host.ctx.mmtAppAgents.peek('home')?.agent.whenIdle()
    expect(rows(host, 'home')).toEqual(['user:slow question'])
  }, 180_000)

  it('an app turn that fails is reported as a failure, not an empty answer', async () => {
    host = await bootTestHost()
    host.ctx.mmtTestLlm.scriptNext([
      { error: { message: 'subscription budget exhausted', code: 'INSUFFICIENT_QUOTA' } },
    ])
    const outcome = await host.ctx.mmtDelegation.delegate({
      appId: 'home',
      text: 'how much did I spend?',
      ...call,
    })

    expect(outcome).toEqual({ discarded: true, appId: 'home', reason: 'failed', cancelled: false })
  }, 180_000)

  it('Home cannot talk_to_app itself', async () => {
    host = await bootTestHost({ reply: 'should never run' })
    const { ctx, agentCtx } = host
    const handle = await ctx.mmtAppAgents.getOrResume('home')

    const batch = await agentCtx.tools.execute({
      agent: handle.agent,
      calls: [
        {
          type: 'tool-call',
          id: 'call-self' as ToolCallId,
          name: 'talk_to_app',
          arguments: JSON.stringify({ app_id: 'home', message: 'hello me' }),
        },
      ],
      signal: new AbortController().signal,
    })
    const result = batch.results[0]!.result

    // Asking itself would wait on an inbox its own running turn cannot drain.
    expect(result.isError).toBe(true)
    if (result.isError) expect(result.error.info?.code).toBe('MOUMANTAI_SELF_DELEGATION')
    expect(rows(host, 'home')).toEqual([])
  }, 180_000)

  it('refuses to delegate to an app that is not installed', async () => {
    host = await bootTestHost()
    await expect(
      host.ctx.mmtDelegation.delegate({ appId: 'not-installed', text: 'hi', ...call }),
    ).rejects.toThrow()
  }, 180_000)
})
