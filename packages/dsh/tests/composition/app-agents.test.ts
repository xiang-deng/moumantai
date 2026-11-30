/**
 * App-agent residency, the cross-plane event wiring, and accepted chat
 * requests on a real Loader-booted host (T3.10, T3.4, and the v1 `stale-chatinput` /
 * `concurrent-llm-vs-user` behaviours rewritten against the new mechanics).
 *
 * Scopes used: `home` (the pinned Home agent, whose data plane the `mmt-home`
 * row mounts) and `edit:<draftId>` (which needs no installed app, only the
 * stub edit world `stubEditWorld` registers). An
 * `app:<id>` scope needs the installer, which is lane J's; the event wiring is
 * proved through `appId: 'home'`, whose scope string IS `home`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@moumantai/app'
import { DISPOSE_GRACE_MS } from '@moumantai/dsh/app-agents'
import { trackMessage, type TrackedMessage } from '@moumantai/dsh'
import { bootTestHost, waitFor, type TestHost } from '@moumantai/test-support'
import { fakeActiveApp } from '../support/host.ts'
import { rows, say, settledTurn, stubEditWorld } from './harness.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

describe('app agents', () => {
  it('evicts the least recently used agent past maxLiveAgents (T3.10)', async () => {
    host = await bootTestHost({
      reply: 'ok',
      patch: [{ id: 'mmt-app-agents', config: { maxLiveAgents: 1, agentIdleMs: 600_000 } }],
    })
    const { ctx } = host
    stubEditWorld(host)

    const first = await ctx.mmtAppAgents.getOrResume('edit:a')
    const firstSession = String(first.agent.id)
    expect(ctx.mmtAppAgents.listLive()).toEqual(['edit:a'])

    await ctx.mmtAppAgents.getOrResume('edit:b')
    // One live agent means `edit:a` had to go.
    expect(ctx.mmtAppAgents.listLive()).toEqual(['edit:b'])
    expect(ctx.mmtAppAgents.peek('edit:a')).toBeUndefined()

    // Re-opening it resumes the SAME session, not a fresh one.
    const again = await ctx.mmtAppAgents.getOrResume('edit:a')
    expect(String(again.agent.id)).toBe(firstSession)
  }, 180_000)

  it('an evicted agent keeps its history when it comes back (T3.10)', async () => {
    host = await bootTestHost({
      reply: 'remembered',
      patch: [{ id: 'mmt-app-agents', config: { maxLiveAgents: 1, agentIdleMs: 600_000 } }],
    })
    stubEditWorld(host)
    await say(host, 'edit:a', 'note this')
    expect(rows(host, 'edit:a')).toEqual(['user:note this', 'assistant:remembered'])

    await host.ctx.mmtAppAgents.getOrResume('edit:b')
    expect(host.ctx.mmtAppAgents.peek('edit:a')).toBeUndefined()
    // A device still on that screen keeps reading the last window while the
    // agent behind it is evicted — the projection outlives the handle.
    expect(rows(host, 'edit:a')).toEqual(['user:note this', 'assistant:remembered'])

    await host.ctx.mmtAppAgents.getOrResume('edit:a')
    expect(rows(host, 'edit:a')).toEqual(['user:note this', 'assistant:remembered'])
  }, 180_000)

  it('an edit session works in its draft, and one that works elsewhere is started over', async () => {
    const first = await bootTestHost({ reply: 'noted', keepHome: true })
    const home = first.home
    const before = path.join(home, 'drafts-before')
    let session: string
    const restarted: string[] = []
    const onRestart = async (draftId: string): Promise<void> => {
      restarted.push(draftId)
    }
    try {
      stubEditWorld(first, undefined, (draftId) => path.join(before, draftId), onRestart)
      await say(first, 'edit:moved', 'remember this')
      const handle = first.ctx.mmtAppAgents.peek('edit:moved')!
      expect(handle.agent.session.header.cwd).toBe(path.join(before, 'moved'))
      session = first.ctx.mmtAppAgents.conversationOf('edit:moved')
    } finally {
      await first.dispose()
    }
    // A session that is created, or resumed where it works, starts nothing over.
    expect(restarted).toEqual([])

    // The same draft, now living somewhere else — as a session created before
    // edit sessions had a cwd does. A cwd is fixed at creation, so resuming
    // would leave DSH's file tools resolving against the old place.
    host = await bootTestHost({ home })
    const after = path.join(home, 'drafts-after')
    stubEditWorld(host, undefined, (draftId) => path.join(after, draftId), onRestart)
    const handle = await host.ctx.mmtAppAgents.getOrResume('edit:moved')
    // The drafts plane hears it, so the draft's per-conversation count restarts.
    expect(restarted).toEqual(['moved'])
    expect(handle.agent.session.header.cwd).toBe(path.join(after, 'moved'))
    expect(host.ctx.mmtAppAgents.conversationOf('edit:moved')).not.toBe(session)
    expect(String(handle.agent.id)).toBe(host.ctx.mmtAppAgents.conversationOf('edit:moved'))
    // A new conversation: the old transcript is not carried into it.
    expect(rows(host, 'edit:moved')).toEqual([])
  }, 180_000)

  it('never evicts the pinned Home agent', async () => {
    host = await bootTestHost({
      patch: [{ id: 'mmt-app-agents', config: { maxLiveAgents: 1, agentIdleMs: 600_000 } }],
    })
    const { ctx } = host
    stubEditWorld(host)
    const home = await ctx.mmtAppAgents.getOrResume('home')
    await ctx.mmtAppAgents.getOrResume('edit:a')
    expect(ctx.mmtAppAgents.listLive().sort()).toEqual(['edit:a', 'home'])
    expect(ctx.mmtAppAgents.peek('home')).toBe(home)
  }, 180_000)

  it('every created agent joined its preset, and a missing preset fails loud (P1)', async () => {
    const first = await bootTestHost({ keepHome: true })
    const home = first.home
    try {
      stubEditWorld(first)
      const handle = await first.ctx.mmtAppAgents.getOrResume('home')
      expect(first.agentCtx.agentPresets.composedPreset(handle.agent.ctx)).toBe('mmt-home')
      // `mmt-edit` ships with the drafts package, so an `edit:` scope joins
      // its own preset — the fallback below never ran.
      const draft = await first.ctx.mmtAppAgents.getOrResume('edit:provisioned')
      expect(first.agentCtx.agentPresets.composedPreset(draft.agent.ctx)).toBe('mmt-edit')
    } finally {
      await first.dispose()
    }

    // A home an older `moumantai init` provisioned holds an empty, user-owned
    // `mmt-edit`. The shipped root comes first and an earlier root wins a
    // duplicate id, so it never shadows the real one: the agent still gets
    // the preset's file tools.
    const second = await bootTestHost({ home, keepHome: true })
    try {
      stubEditWorld(second)
      const stale = path.join(home, 'moumantai', 'presets', 'mmt-edit')
      mkdirSync(stale, { recursive: true })
      writeFileSync(path.join(stale, 'agent.cordis.yml'), '[]\n', 'utf8')
      const draft = await second.ctx.mmtAppAgents.getOrResume('edit:old-home')
      expect(second.agentCtx.agentPresets.composedPreset(draft.agent.ctx)).toBe('mmt-edit')
      const tools = second.agentCtx.tools.schemas(scopeOf(draft.agent.ctx)).map((tool) => tool.name)
      expect(tools).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'glob', 'grep']))
    } finally {
      await second.dispose()
    }

    // Disable the default preset, so the fallback has nowhere to land either.
    host = await bootTestHost({
      home,
      patch: [{ id: 'mmt-preset-home', disabled: true }],
    })
    const error = await host.ctx.mmtAppAgents.getOrResume('home').then(
      () => undefined,
      (e: unknown) => e,
    )
    // The refusal names the preset that was demanded, so "refused for some
    // other reason" cannot pass here.
    expect((error as Error | undefined)?.message).toContain('mmt-home')
    // dsh-agent-preset-registry only WARNS for a preset-less agent, so the
    // invariant that matters is ours: nothing was published, and nothing is live.
    expect(host.ctx.mmtAppAgents.peek('home')).toBeUndefined()
    expect(host.ctx.mmtAppAgents.listLive()).not.toContain('home')
  }, 240_000)

  it('a running turn survives the idle sweep, and is swept once it ends', async () => {
    host = await bootTestHost({
      patch: [
        { id: 'mmt-app-agents', config: { agentIdleMs: 100, sweepIntervalMs: 20 } },
        { id: 'mmt-test-llm', config: { provider: 'mock', reply: 'ok', delayMs: 1_000 } },
      ],
    })
    const { ctx } = host
    stubEditWorld(host)
    const handle = await ctx.mmtAppAgents.getOrResume('edit:long')
    handle.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'take your time' }],
        source: { kind: 'moumantai', channel: 'chat', requestId: 'req-long' },
      }),
    )
    // Many sweeps pass the idle threshold while the model is still streaming.
    await new Promise((resolve) => setTimeout(resolve, 400))
    // Compared, not printed: a handle is a Cordis context vitest cannot format.
    expect(ctx.mmtAppAgents.peek('edit:long') === handle).toBe(true)

    expect(await settledTurn(host, 'req-long')).toBe('completed')
    expect(rows(host, 'edit:long')).toEqual(['user:take your time', 'assistant:ok'])
    // Idle again, it is fair game.
    await waitFor(() => ctx.mmtAppAgents.peek('edit:long') === undefined)
  }, 180_000)

  it('LRU pressure passes over a running agent rather than waiting on it', async () => {
    host = await bootTestHost({
      patch: [
        { id: 'mmt-app-agents', config: { maxLiveAgents: 1, agentIdleMs: 600_000 } },
        { id: 'mmt-test-llm', config: { provider: 'mock', reply: 'ok', delayMs: 1_500 } },
      ],
    })
    const { ctx } = host
    stubEditWorld(host)
    const busy = await ctx.mmtAppAgents.getOrResume('edit:busy')
    busy.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'still thinking' }],
        source: { kind: 'moumantai', channel: 'chat', requestId: 'req-busy' },
      }),
    )
    expect(busy.agent.status).toBe('running')

    await ctx.mmtAppAgents.getOrResume('edit:other')
    // Over the cap while the turn lasts: the busy agent is still the live one,
    // its turn still running, and the new scope did not wait for it.
    expect(ctx.mmtAppAgents.peek('edit:busy') === busy).toBe(true)
    expect(busy.agent.status).toBe('running')
    expect(ctx.mmtAppAgents.listLive().sort()).toEqual(['edit:busy', 'edit:other'])
    expect(await settledTurn(host, 'req-busy')).toBe('completed')
  }, 180_000)

  it('a reset during an in-flight open lands after it', async () => {
    host = await bootTestHost()
    const { ctx } = host
    let release!: () => void
    const composing = new Promise<void>((resolve) => {
      release = resolve
    })
    stubEditWorld(host, () => composing)

    const opening = ctx.mmtAppAgents.getOrResume('edit:race')
    const resetting = ctx.mmtAppAgents.reset('edit:race')
    release()
    const opened = await opening
    await resetting

    // The reset ran against the agent the open produced: that conversation was
    // left, and nothing live still speaks for it.
    const current = ctx.mmtAppAgents.conversationOf('edit:race')
    expect(current).not.toBe('')
    expect(current).not.toBe(String(opened.agent.session.id))
    expect(ctx.mmtAppAgents.peek('edit:race')).toBeUndefined()
    // The next open is exactly the conversation the binding names.
    const next = await ctx.mmtAppAgents.getOrResume('edit:race')
    expect(String(next.agent.session.id)).toBe(current)
  }, 180_000)

  it('a forget during an in-flight open leaves no agent without a binding', async () => {
    host = await bootTestHost()
    const { ctx } = host
    let release!: () => void
    const composing = new Promise<void>((resolve) => {
      release = resolve
    })
    stubEditWorld(host, () => composing)

    const opening = ctx.mmtAppAgents.getOrResume('edit:gone')
    const forgetting = ctx.mmtAppAgents.forget('edit:gone')
    release()
    await opening
    await forgetting

    expect(ctx.mmtAppAgents.conversationOf('edit:gone')).toBe('')
    expect(ctx.mmtAppAgents.peek('edit:gone')).toBeUndefined()
  }, 180_000)

  it('an app agent goes with its data plane when the plane is disposed', async () => {
    host = await bootTestHost()
    const { ctx } = host
    const app = fakeActiveApp(ctx, { appId: 'evictable' })
    const unregister = ctx.mmtActivator.registerPinned(app)
    try {
      await ctx.mmtAppAgents.getOrResume('app:evictable')
      // What the data plane's disposer emits, before its database closes.
      ctx.emit('moumantai/app/disposing', { appId: 'evictable', generation: app.generation })
      await waitFor(() => ctx.mmtAppAgents.peek('app:evictable') === undefined)
    } finally {
      unregister()
    }
  }, 180_000)

  it('drains and disposes live agents on moumantai/app/updating (contract §2)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { ctx } = host
    await say(host, 'home', 'before update')
    expect(ctx.mmtAppAgents.peek('home')).toBeDefined()

    // `appIdToScope('home') === 'home'`, so the Home agent is the one this
    // awaited drain must tear down.
    await ctx.parallel('moumantai/app/updating', { appId: 'home', generation: 1 })
    expect(ctx.mmtAppAgents.peek('home')).toBeUndefined()

    ctx.emit('moumantai/app/updated', { appId: 'home', generation: 2, previousGeneration: 1 })
    // The binding row is untouched, so the history is back and the projection
    // carries the reload divider.
    const frame = ctx.mmtChat.snapshot('home')
    expect(frame.stamp.generation).toBe(2)
    expect(frame.payload.messages.some((m) => m.role === 'system')).toBe(true)
    await ctx.mmtAppAgents.getOrResume('home')
    expect(rows(host, 'home').filter((r) => r.startsWith('user:'))).toEqual(['user:before update'])
  }, 180_000)

  it('forgets the binding on moumantai/app/removed (contract §2)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { ctx } = host
    await say(host, 'home', 'hello')
    const bindings = ctx.mmtControlStore.domain.table('scope_bindings')
    expect(bindings.get('home')).toBeDefined()

    ctx.emit('moumantai/app/removed', { appId: 'home' })
    await waitFor(() => bindings.get('home') === undefined)
    expect(ctx.mmtAppAgents.peek('home')).toBeUndefined()
  }, 180_000)

  it('reset mints a new session id in the binding table (T3.10)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { ctx } = host
    await say(host, 'home', 'first')
    const bindings = ctx.mmtControlStore.domain.table('scope_bindings')
    const before = bindings.get('home')!

    await ctx.mmtAppAgents.reset('home')
    const after = bindings.get('home')!
    expect(after.dshSessionId).not.toBe(before.dshSessionId)
  }, 180_000)
})

describe('accepted chat requests (T3.4)', () => {
  it('records a chat request id once an agent claims it, and nothing else', async () => {
    host = await bootTestHost({ reply: 'done' })
    const { ctx } = host
    expect(ctx.mmtAppAgents.accepted('never-sent')).toBe(false)

    const requestId = await say(host, 'home', 'do the thing', {
      requestId: 'req-A',
      deviceId: 'dev-1',
    })
    await waitFor(() => ctx.mmtAppAgents.accepted(requestId))
    expect(await settledTurn(host, requestId)).toBe('completed')

    // A `[viewing]` note is claimed by the next step too, but it is the host
    // talking to the model: no device ever resends its id.
    ctx.emit('moumantai/view/changed', { deviceId: 'dev-1', scope: 'home', faceId: 'main' })
    await say(host, 'home', 'and now?', { requestId: 'req-B' })
    await waitFor(() => ctx.mmtAppAgents.accepted('req-B'))
    expect(ctx.mmtAppAgents.accepted('view:dev-1:main')).toBe(false)
  }, 180_000)

  it('two queued messages are followed to their OWN turns (concurrent-llm-vs-user)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { ctx } = host
    ctx.mmtTestLlm.scriptNext(['first reply', 'second reply'])
    const handle = await ctx.mmtAppAgents.getOrResume('home')

    const tracked: TrackedMessage[] = []
    for (const [requestId, text, deviceId] of [
      ['req-phone', 'from the phone', 'dev-phone'],
      ['req-watch', 'from the watch', 'dev-watch'],
    ]) {
      const message = createUserMessage({
        content: [{ type: 'text', text: text! }],
        source: { kind: 'moumantai', channel: 'chat', requestId: requestId!, deviceId },
      })
      tracked.push(trackMessage(handle.agent.ctx, (claimed) => claimed.id === message.id))
      handle.agent.followup(message)
    }
    await handle.agent.whenIdle()

    // v1 completed "whatever turn ended next", so the fast device settled the
    // slow device's request. Following each message by its own identity
    // cannot do that: each is claimed by a turn of its own, and ends with it.
    const [phone, watch] = tracked
    const turns = [await phone!.claimed, await watch!.claimed]
    expect(turns[0]).toBeDefined()
    expect(turns[1]).toBe(turns[0]! + 1)
    expect([(await phone!.ended)?.kind, (await watch!.ended)?.kind]).toEqual([
      'completed',
      'completed',
    ])
    expect(rows(host, 'home')).toEqual([
      'user:from the phone',
      'assistant:first reply',
      'user:from the watch',
      'assistant:second reply',
    ])
  }, 180_000)

  it('a followed message the agent is disposed with settles undefined', async () => {
    host = await bootTestHost({
      patch: [{ id: 'mmt-test-llm', config: { provider: 'mock', reply: 'ok', delayMs: 60_000 } }],
    })
    const { ctx } = host
    stubEditWorld(host)
    const handle = await ctx.mmtAppAgents.getOrResume('edit:gone')
    const send = (requestId: string) => {
      const message = createUserMessage({
        content: [{ type: 'text', text: requestId }],
        source: { kind: 'moumantai', channel: 'chat', requestId },
      })
      const followed = trackMessage(handle.agent.ctx, (claimed) => claimed.id === message.id)
      handle.agent.followup(message)
      return followed
    }
    const running = send('req-running')
    const queued = send('req-queued')
    await waitFor(() => handle.agent.status === 'running')

    await ctx.mmtAppAgents.reset('edit:gone')
    expect((await running.ended)?.kind).toBe('aborted')
    // Never claimed: the inbox went with the agent.
    expect(await queued.claimed).toBeUndefined()
    expect(await queued.ended).toBeUndefined()
  }, 60_000)

  it('an accepted id from the previous conversation stays accepted (stale-chatinput)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { ctx } = host
    await say(host, 'home', 'old message', { requestId: 'req-old' })
    await waitFor(() => ctx.mmtAppAgents.accepted('req-old'))

    await ctx.mmtAppAgents.reset('home')
    await say(host, 'home', 'new message', { requestId: 'req-new' })

    // The reset minted a new session, and a stale offline-queue drain of the
    // old request is still recognised as one that already ran.
    expect(ctx.mmtAppAgents.accepted('req-old')).toBe(true)
    expect(await settledTurn(host, 'req-new')).toBe('completed')
    expect(rows(host, 'home')).toEqual(['user:new message', 'assistant:ok'])
  }, 180_000)

  it('sweeps accepted ids past their TTL', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { ctx } = host
    await say(host, 'home', 'sweep me', { requestId: 'req-sweep' })
    await waitFor(() => ctx.mmtAppAgents.accepted('req-sweep'))

    // Sweep as if a day had passed.
    const removed = await ctx.mmtAppAgents.receipts.sweep(Date.now() + 25 * 60 * 60 * 1000)
    expect(removed).toBeGreaterThanOrEqual(1)
    expect(ctx.mmtAppAgents.accepted('req-sweep')).toBe(false)
  }, 180_000)
})

describe('disposal is bounded', () => {
  /**
   * An app whose one tool ignores its abort signal and does not return until
   * the test lets it — the body `whenIdle()` (and with it DSH's own
   * `handle.dispose()`) would wait on forever.
   */
  function stuckApp(current: TestHost) {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started = false
    const app = fakeActiveApp(current.ctx, {
      appId: 'stuck-app',
      tools: [
        defineTool({
          name: 'hang',
          description: 'Never looks at its signal.',
          input: z.object({}),
          invocation: { model: true, ui: 'forbidden' },
          execute: async () => {
            started = true
            await gate
            return { result: 'late' }
          },
        }),
      ],
    })
    const unpin = current.ctx.mmtActivator.registerPinned(app)
    return { release, started: () => started, unpin }
  }

  /** Start a turn on `app:stuck-app` that is inside `hang`'s body. */
  async function hangATurn(current: TestHost, stuck: ReturnType<typeof stuckApp>) {
    current.ctx.mmtTestLlm.scriptNext([{ toolCalls: [{ name: 'hang' }] }, 'done'])
    const handle = await current.ctx.mmtAppAgents.getOrResume('app:stuck-app')
    handle.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'hang' }],
        source: { kind: 'moumantai', channel: 'chat', requestId: crypto.randomUUID() },
      }),
    )
    await waitFor(() => stuck.started())
    return handle
  }

  /** Whether `work` settled inside `ms`. */
  function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms)
    })
    return Promise.race([work.then(() => true), late]).finally(() => clearTimeout(timer))
  }

  const BOUND_MS = DISPOSE_GRACE_MS + 3_000

  it('a reset is not held by a tool body that ignores its signal', async () => {
    host = await bootTestHost()
    const stuck = stuckApp(host)
    try {
      const handle = await hangATurn(host, stuck)

      expect(await settlesWithin(host.ctx.mmtAppAgents.reset('app:stuck-app'), BOUND_MS)).toBe(true)
      expect(host.ctx.mmtAppAgents.peek('app:stuck-app')).toBeUndefined()

      // The body finally returns; the agent DSH was still unwinding goes.
      stuck.release()
      await handle.agent.whenIdle()
    } finally {
      stuck.release()
      stuck.unpin()
    }
  }, 60_000)

  it('disposeAll is not held by one either', async () => {
    host = await bootTestHost()
    const stuck = stuckApp(host)
    try {
      const handle = await hangATurn(host, stuck)

      expect(await settlesWithin(host.ctx.mmtAppAgents.disposeAll(), BOUND_MS)).toBe(true)
      expect(host.ctx.mmtAppAgents.listLive()).toEqual([])

      stuck.release()
      await handle.agent.whenIdle()
    } finally {
      stuck.release()
      stuck.unpin()
    }
  }, 60_000)

  it('a turn that honours its signal is cancelled and disposed at once', async () => {
    host = await bootTestHost({
      patch: [{ id: 'mmt-test-llm', config: { provider: 'mock', reply: 'ok', delayMs: 60_000 } }],
    })
    const { ctx } = host
    stubEditWorld(host)
    const handle = await ctx.mmtAppAgents.getOrResume('edit:cooperative')
    const message = createUserMessage({
      content: [{ type: 'text', text: 'take a minute' }],
      source: { kind: 'moumantai', channel: 'chat', requestId: 'req-cooperative' },
    })
    const followed = trackMessage(handle.agent.ctx, (claimed) => claimed.id === message.id)
    handle.agent.followup(message)
    await waitFor(() => handle.agent.status === 'running')

    const started = Date.now()
    await ctx.mmtAppAgents.reset('edit:cooperative')
    // The stream observes its signal, so nothing waited out the grace window.
    expect(Date.now() - started).toBeLessThan(DISPOSE_GRACE_MS)
    expect(ctx.mmtAppAgents.peek('edit:cooperative')).toBeUndefined()
    expect(handle.agent.status).toBe('idle')
    expect((await followed.ended)?.kind).toBe('aborted')
  }, 60_000)
})
