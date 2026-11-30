/**
 * Chat, end to end, on a real Loader-booted host (T3.1, T3.2, T3.3) and the v1
 * behaviours rewritten against the new mechanics (T3.14: `reset-notice`,
 * `restart-recovery`, `history-cap-enforcement`, `persistence-scenarios`,
 * `persistence-edge-cases`, plus `fetch-older` from T3.3).
 *
 * Everything below runs against the composed `moumantai-test` profile with the
 * scripted LLM — the same rows a user's host mounts, including
 * `dsh-session-persistence-jsonl` and `dsh-session-checkpoint-policy`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { bootTestHost, type TestHost } from '@moumantai/test-support'
import { CHAT_WINDOW } from '@moumantai/dsh'
import { rows, say, stubEditWorld } from './harness.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

describe('chat projection over a real host', () => {
  it('folds one turn into the scope snapshot (T3.1)', async () => {
    host = await bootTestHost({ reply: 'the shopping list is empty' })
    await say(host, 'home', 'what is on my list?', { deviceId: 'dev-1', requestId: 'req-1' })

    const frame = host.ctx.mmtChat.snapshot('home')
    expect(rows(host, 'home')).toEqual([
      'user:what is on my list?',
      'assistant:the shopping list is empty',
    ])
    expect(frame.payload.turnStatus).toBe('completed')
    expect(frame.payload.throughSessionSeq).toBeGreaterThan(0)
    // Attribution survives the fold, which is what an optimistic bubble
    // reconciles against.
    const user = frame.payload.messages[0]!
    expect(user.originDeviceId).toBe('dev-1')
    expect(user.clientCommandId).toBe('req-1')
  }, 120_000)

  it('publishes every change to onPublish subscribers, and nothing else (shell fan-out)', async () => {
    host = await bootTestHost({ reply: 'ack' })
    const kinds: string[] = []
    const payloads: unknown[] = []
    const off = host.ctx.mmtChat.onPublish((scope, kind, frame) => {
      if (scope !== 'home') return
      kinds.push(kind)
      // What the shell puts on the wire (`chatFrame`), field by field.
      const { messages, throughSessionSeq, turnStatus } = frame.payload
      payloads.push({ messages, throughSessionSeq, turnStatus })
    })
    try {
      await say(host, 'home', 'hello')
      expect(kinds.filter((kind) => kind === 'snapshot').length).toBeGreaterThanOrEqual(1)
      expect(kinds.filter((kind) => kind === 'delta').length).toBeGreaterThanOrEqual(2)
      // Each publication is a full window frame to every viewer, so one that
      // repeats the frame before it is pure cost: the agent going busy and
      // idle again publishes nothing of its own.
      for (let i = 1; i < payloads.length; i += 1) {
        expect(payloads[i], `publication ${String(i)}`).not.toEqual(payloads[i - 1])
      }
      expect((payloads.at(-1) as { messages: unknown[] }).messages).toHaveLength(2)
    } finally {
      off()
    }
  }, 120_000)

  it('replays the conversation after a host restart (T3.2, restart-recovery)', async () => {
    const first = await bootTestHost({ reply: 'I remember', keepHome: true })
    const home = first.home
    try {
      await say(first, 'home', 'remember this')
      expect(rows(first, 'home')).toEqual(['user:remember this', 'assistant:I remember'])
    } finally {
      await first.dispose()
    }

    host = await bootTestHost({ home, reply: 'still here' })
    // Resuming the binding must land on the SAME session and replay its log.
    await host.ctx.mmtAppAgents.getOrResume('home')
    expect(rows(host, 'home')).toEqual(['user:remember this', 'assistant:I remember'])

    await say(host, 'home', 'and this')
    expect(rows(host, 'home')).toEqual([
      'user:remember this',
      'assistant:I remember',
      'user:and this',
      'assistant:still here',
    ])
  }, 180_000)

  it('resumes a session that never ran a turn (persistence-edge-cases, P1)', async () => {
    const first = await bootTestHost({ keepHome: true })
    const home = first.home
    let sessionId: string
    try {
      const handle = await first.ctx.mmtAppAgents.getOrResume('home')
      sessionId = String(handle.agent.id)
    } finally {
      await first.dispose()
    }

    host = await bootTestHost({ home, reply: 'resumed fine' })
    const resumed = await host.ctx.mmtAppAgents.getOrResume('home')
    // `ensureMaterialized` at create is what makes this work; without it the
    // jsonl backend rejects with SessionPersistenceNotFoundError.
    expect(String(resumed.agent.id)).toBe(sessionId)
    await say(host, 'home', 'hi again')
    expect(rows(host, 'home')).toEqual(['user:hi again', 'assistant:resumed fine'])
  }, 180_000)

  it('caps the window and pages older rows with fetchOlderPage (T3.3, history-cap-enforcement)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const turns = Math.ceil(CHAT_WINDOW / 2) + 4
    for (let i = 0; i < turns; i += 1) await say(host, 'home', `m${String(i)}`)

    const frame = host.ctx.mmtChat.snapshot('home')
    expect(frame.payload.messages).toHaveLength(CHAT_WINDOW)
    // The newest row is the last assistant reply; the oldest turns fell out.
    expect(frame.payload.messages.at(-1)?.text).toBe('ok')
    expect(frame.payload.messages.map((m) => m.text)).not.toContain('m0')

    const oldestVisible = frame.payload.messages[0]!.seq
    const older = host.ctx.mmtChat.fetchOlderPage('home', oldestVisible, 10).entries
    expect(older.length).toBeGreaterThan(0)
    expect(older.every((m) => m.seq < oldestVisible)).toBe(true)
    expect(older.map((m) => m.text)).toContain('m0')

    // `beforeSeq <= 0` is a client with no cursor asking for the NEWEST page
    // (v1 semantics), not a request for rows before the beginning of time.
    const newest = host.ctx.mmtChat.fetchOlderPage('home', 0, 10)
    expect(newest.entries).toHaveLength(10)
    expect(newest.entries.at(-1)?.text).toBe('ok')
    expect(newest.hasMore).toBe(true)

    // At the oldest boundary `hasMore` is measured, not guessed from a full page.
    const first = host.ctx.mmtChat.fetchOlderPage('home', 1, 10)
    expect(first.entries).toEqual([])
    expect(first.hasMore).toBe(false)

    // An unbound scope has no history and no next page.
    expect(host.ctx.mmtChat.fetchOlderPage('app:nope', 999, 10)).toEqual({
      entries: [],
      hasMore: false,
    })
  }, 300_000)

  it('reset starts a new conversation and bumps the stamp (T3.14, reset-notice)', async () => {
    host = await bootTestHost({ reply: 'noted' })
    const before = await host.ctx.mmtAppAgents.getOrResume('home')
    const firstSession = String(before.agent.id)
    await say(host, 'home', 'first conversation')
    expect(rows(host, 'home')).toHaveLength(2)
    expect(host.ctx.mmtChat.snapshot('home').stamp.generation).toBe(1)

    await host.ctx.mmtAppAgents.reset('home')
    expect(host.ctx.mmtChat.snapshot('home').stamp.generation).toBe(2)

    const after = await host.ctx.mmtAppAgents.getOrResume('home')
    expect(String(after.agent.id)).not.toBe(firstSession)
    // A reset is a new conversation: the window is empty, exactly as v1's
    // resetNotice + empty chatWindow pair told the client.
    expect(rows(host, 'home')).toEqual([])

    await say(host, 'home', 'second conversation')
    expect(rows(host, 'home')).toEqual(['user:second conversation', 'assistant:noted'])
  }, 180_000)

  it('an app update inserts a divider instead of clearing the log and coalesces back-to-back reloads', async () => {
    host = await bootTestHost({ reply: 'ok' })
    await say(host, 'home', 'before the update')
    host.ctx.mmtChat.bumpGeneration('home', 'updated')
    host.ctx.mmtChat.bumpGeneration('home', 'updated')
    host.ctx.mmtChat.bumpGeneration('home', 'updated')

    const frame = host.ctx.mmtChat.snapshot('home')
    expect(frame.stamp.generation).toBe(4)
    const system = frame.payload.messages.filter((m) => m.role === 'system')
    // Consecutive reloads at the same session seq collapse into a single notice.
    expect(system).toHaveLength(1)
    expect(system[0]!.text).toContain('updated')
    // History is kept: this is a reload, not a reset.
    expect(frame.payload.messages.map((m) => m.text)).toContain('before the update')

    // After a new turn, a later update inserts a second divider cleanly.
    await say(host, 'home', 'after the update')
    host.ctx.mmtChat.bumpGeneration('home', 'updated')
    const after = host.ctx.mmtChat.snapshot('home')
    expect(after.payload.messages.filter((m) => m.role === 'system')).toHaveLength(2)
  }, 120_000)

  it('keeps two scopes independent (persistence-scenarios)', async () => {
    host = await bootTestHost({ reply: 'ok' })
    stubEditWorld(host)
    await say(host, 'home', 'home question')
    await say(host, 'edit:draft-1', 'draft question')

    expect(rows(host, 'home')).toEqual(['user:home question', 'assistant:ok'])
    expect(rows(host, 'edit:draft-1')).toEqual(['user:draft question', 'assistant:ok'])
    expect(host.ctx.mmtAppAgents.conversationOf('home')).not.toBe(
      host.ctx.mmtAppAgents.conversationOf('edit:draft-1'),
    )
  }, 180_000)

  it('an unbound scope reads as an empty frame no turn has run in, never a throw', async () => {
    host = await bootTestHost()
    const frame = host.ctx.mmtChat.snapshot('app:never-installed')
    expect(frame.payload).toEqual({ messages: [], throughSessionSeq: -1, turnStatus: 'none' })
  }, 120_000)
})
