/**
 * History paging and what the fold shows, on a REAL projection registry.
 *
 * Paging is a v1 behaviour the port dropped, and it is only visible from the
 * outside: `fetchOlder(0)` returned an empty page to the one client that has no
 * cursor yet (a fresh load). A turn interrupted by a host restart needs nothing
 * from the projection: loading the log balances it (DSH's
 * `interruptedTurnClosers`), which `a turn the host died in` pins.
 *
 * The registry, the `Session` and the fold are the shipped ones. Only the agent
 * is a stand-in — `attach` reads three members off it — because what is under
 * test is the projection, not an agent loop.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { interruptedTurnClosers, Session, type SessionId } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { AgentStatus } from '@deepseek-ai/dsh-agent'
import {
  applyChatEvent,
  ChatProjection,
  CHAT_WINDOW,
  emptyChatState,
  MAX_FETCH_LIMIT,
} from '../src/chat-projection/index.ts'

let root: Context | undefined

afterEach(async () => {
  await root?.fiber.dispose()
  root = undefined
})

/** A real registry with the chat unit registered, plus the service under test. */
async function boot(): Promise<{ ctx: Context; chat: ChatProjection }> {
  const ctx = new Context()
  root = ctx
  await ctx.plugin(SessionProjections)
  await ctx.plugin(ChatProjection)
  await ctx.fiber.await()
  return { ctx, chat: ctx.mmtChat }
}

function newSession(): Session {
  return Session.create(brandString<SessionId>(`s-${crypto.randomUUID()}`))
}

/** The members `attach` reads, and nothing else. */
function agentCtxFor(
  session: Session,
  status: AgentStatus = 'idle',
): { session: Session; status: AgentStatus; id: Session['id'] } {
  return { session, status, id: session.id }
}

/** One complete turn: start, user text, assistant text, end. */
function turn(session: Session, n: number, text: string): void {
  session.append('turn/start', { turn: n })
  session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    { surfaceOp: 'append' },
  )
  session.append(
    'assistant/message',
    {
      turn: n,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: `re: ${text}` }],
        source: { provider: 'mock', model: 'mock' },
      }),
    },
    { surfaceOp: 'append' },
  )
  session.append('turn/end', { turn: n, reason: { kind: 'completed' } })
}

/** Drive the registry over every event, the way a live commit would. */
function materialize(ctx: Context, session: Session): void {
  ctx.sessionProjections.stateOf(session, 'moumantaiChat')
}

describe('fetchOlderPage', () => {
  it('answers beforeSeq = 0 with the NEWEST page, not an empty one', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    for (let i = 0; i < 40; i += 1) turn(session, i + 1, `m${String(i)}`)
    materialize(ctx, session)
    chat.attach('home', agentCtxFor(session))

    const page = chat.fetchOlderPage('home', 0, 10)
    expect(page.entries).toHaveLength(10)
    expect(page.entries.at(-1)?.text).toBe('re: m39')
    expect(page.hasMore).toBe(true)
  })

  it('treats a negative or non-finite cursor the same way', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    turn(session, 1, 'only')
    materialize(ctx, session)
    chat.attach('home', agentCtxFor(session))
    for (const cursor of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(chat.fetchOlderPage('home', cursor, 5).entries.map((e) => e.text)).toEqual([
        'only',
        're: only',
      ])
    }
  })

  it('reports hasMore = false at the oldest boundary, not "one more empty page"', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    // Exactly two pages of rows, so a `length === limit` heuristic would claim
    // a third page exists.
    for (let i = 0; i < 5; i += 1) turn(session, i + 1, `m${String(i)}`)
    materialize(ctx, session)
    chat.attach('home', agentCtxFor(session))

    const newest = chat.fetchOlderPage('home', 0, 5)
    expect(newest.entries).toHaveLength(5)
    expect(newest.hasMore).toBe(true)

    const older = chat.fetchOlderPage('home', newest.entries[0]!.seq, 5)
    expect(older.entries).toHaveLength(5)
    expect(older.hasMore).toBe(false)

    const past = chat.fetchOlderPage('home', older.entries[0]!.seq, 5)
    expect(past.entries).toEqual([])
    expect(past.hasMore).toBe(false)
  })

  it('every row of a page is strictly older than the cursor', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    for (let i = 0; i < 20; i += 1) turn(session, i + 1, `m${String(i)}`)
    materialize(ctx, session)
    chat.attach('home', agentCtxFor(session))
    const cursor = chat.fetchOlderPage('home', 0, 5).entries[0]!.seq
    const older = chat.fetchOlderPage('home', cursor, 5)
    expect(older.entries.every((e) => e.seq < cursor)).toBe(true)
  })

  it('clamps a limit above MAX_FETCH_LIMIT and below 1', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    for (let i = 0; i < 3; i += 1) turn(session, i + 1, `m${String(i)}`)
    materialize(ctx, session)
    chat.attach('home', agentCtxFor(session))
    expect(MAX_FETCH_LIMIT).toBe(200)
    // Fewer rows exist than either bound, so the clamp shows up as "all of
    // them" rather than a count; what matters is that neither extreme throws
    // or returns nothing.
    expect(chat.fetchOlderPage('home', 0, 10_000).entries).toHaveLength(6)
    expect(chat.fetchOlderPage('home', 0, 0).entries).toHaveLength(1)
    expect(chat.fetchOlderPage('home', 0, -5).entries).toHaveLength(1)
  })

  it('pages BEYOND the fold’s retained window — the log is the source, not the cache', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    // More visible rows than `CHAT_RETAIN` keeps, so a page-back that read the
    // persisted state instead of the log would come up short.
    for (let i = 0; i < CHAT_WINDOW + 30; i += 1) turn(session, i + 1, `m${String(i)}`)
    materialize(ctx, session)
    chat.attach('home', agentCtxFor(session))

    const oldest = chat.fetchOlderPage('home', 0, MAX_FETCH_LIMIT)
    expect(oldest.entries[0]?.text).toBe('m0')
    expect(oldest.hasMore).toBe(false)
    expect(oldest.entries).toHaveLength((CHAT_WINDOW + 30) * 2)
  })

  it('an unbound scope has no history and no next page', async () => {
    const { chat } = await boot()
    expect(chat.fetchOlderPage('app:nope', 999, 10)).toEqual({ entries: [], hasMore: false })
  })
})

describe('a turn the host died in', () => {
  /** A log that ends mid-turn: `turn/start` and a user message, no `turn/end`. */
  function interrupted(): Session {
    const session = newSession()
    turn(session, 1, 'earlier')
    session.append('turn/start', { turn: 2 })
    session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'what happened' }],
        source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )
    return session
  }

  it('reads as aborted once loading balances the log, the user row saying why', () => {
    const events = interrupted().snapshotEvents()
    // Exactly what `dsh-session-persistence` appends when it loads this log.
    const closers = interruptedTurnClosers(events)
    expect(closers.at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'interrupted' } },
    })

    let fold = emptyChatState()
    for (const event of [...events, ...closers]) fold = applyChatEvent(fold, event)
    expect(fold.turnStatus).toBe('aborted')
    expect(fold.entries.find((entry) => entry.text === 'what happened')?.failure).toEqual({
      status: 'aborted',
      reason: 'interrupted',
    })
  })
})

describe('forget', () => {
  it('drops a scope so an uninstalled app stops answering with its conversation', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    turn(session, 1, 'spent 4 on coffee')
    materialize(ctx, session)
    chat.attach('app:spend-tracker', agentCtxFor(session))
    expect(chat.snapshot('app:spend-tracker').payload.messages).not.toEqual([])

    chat.forget('app:spend-tracker')
    expect(chat.snapshot('app:spend-tracker').payload.messages).toEqual([])
    expect(chat.fetchOlderPage('app:spend-tracker', 0, 10)).toEqual({
      entries: [],
      hasMore: false,
    })
  })

  it('is a no-op for a scope that was never bound', async () => {
    const { chat } = await boot()
    expect(() => chat.forget('app:ghost')).not.toThrow()
  })

  it('moves the generation on, so a reinstalled app reads as a rebind', async () => {
    const { ctx, chat } = await boot()
    const first = newSession()
    turn(first, 1, 'old conversation')
    materialize(ctx, first)
    chat.attach('app:spend-tracker', agentCtxFor(first))
    const before = chat.snapshot('app:spend-tracker').stamp.generation

    chat.forget('app:spend-tracker')
    // A client holding the old stamp merges a frame at the same generation into
    // the rows it has; only a new generation makes it drop them.
    expect(chat.snapshot('app:spend-tracker').stamp.generation).toBeGreaterThan(before)

    const second = newSession()
    materialize(ctx, second)
    chat.attach('app:spend-tracker', agentCtxFor(second))
    expect(chat.snapshot('app:spend-tracker').stamp.generation).toBeGreaterThan(before)
  })
})

describe('the view note is model-facing, never chat', () => {
  /** Exactly what `MmtUiActions.onViewChanged` injects. */
  function viewNote(session: Session, faceId: string): void {
    session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: `[viewing] The user is looking at the "${faceId}" face.` }],
        source: {
          kind: 'moumantai',
          channel: 'view',
          requestId: `view:phone-1:${faceId}`,
          deviceId: 'phone-1',
        },
      }),
      { surfaceOp: 'append' },
    )
  }

  it('never becomes a row in the user’s own transcript', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    turn(session, 1, 'hello')
    viewNote(session, 'today')
    materialize(ctx, session)
    chat.attach('app:spend-tracker', agentCtxFor(session))

    const texts = chat.snapshot('app:spend-tracker').payload.messages.map((m) => m.text)
    expect(texts).toEqual(['hello', 're: hello'])
    expect(texts.some((t) => t.startsWith('[viewing]'))).toBe(false)
  })

  it('is invisible to fetchOlderPage too, so a page-back does not resurrect it', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    for (let i = 0; i < 5; i += 1) {
      turn(session, i + 1, `m${String(i)}`)
      viewNote(session, 'today')
    }
    materialize(ctx, session)
    chat.attach('app:spend-tracker', agentCtxFor(session))
    const all = chat.fetchOlderPage('app:spend-tracker', 0, MAX_FETCH_LIMIT)
    expect(all.entries).toHaveLength(10)
    expect(all.entries.some((e) => e.text.startsWith('[viewing]'))).toBe(false)
  })

  it('an escalated tap’s [ui_action] line is model-facing too (v1 never logged it)', async () => {
    const { ctx, chat } = await boot()
    const session = newSession()
    // Exactly what `MmtUiActions.escalate` follows up with.
    session.append(
      'user/message',
      createUserMessage({
        content: [
          {
            type: 'text',
            text: '[ui_action] face=today tool=add_expense missing=[amount:number] provided={}',
          },
        ],
        source: {
          kind: 'moumantai',
          channel: 'ui-action',
          requestId: 'ccid-1',
          deviceId: 'phone-1',
        },
      }),
      { surfaceOp: 'append' },
    )
    materialize(ctx, session)
    chat.attach('app:spend-tracker', agentCtxFor(session))
    expect(chat.snapshot('app:spend-tracker').payload.messages).toEqual([])
  })
})
