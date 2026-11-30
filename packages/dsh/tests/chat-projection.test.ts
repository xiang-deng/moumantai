/**
 * The `moumantaiChat` fold, driven by REAL `SessionEvent`s.
 *
 * Every event here comes out of a real `Session.append`, so the shapes, the
 * seqs, and the surface rules are the ones the host produces — not a hand-typed
 * literal that would keep passing after the pin moves.
 */
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { CommandId } from '@deepseek-ai/dsh-commands/brand'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  applyChatEvent,
  CHAT_WINDOW,
  chatProjectionDefinition,
  emptyChatState,
  turnStatusOf,
  type ChatFoldState,
} from '../src/chat-projection/index.ts'

function newSession(): Session {
  return Session.create(brandString<SessionId>(`s-${crypto.randomUUID()}`))
}

/** Fold every event a session holds, exactly as the registry drives the unit. */
function foldAll(session: Session, from: ChatFoldState = emptyChatState()): ChatFoldState {
  let state = from
  for (const event of session.snapshotEvents()) state = applyChatEvent(state, event)
  return state
}

function userText(
  session: Session,
  text: string,
  source = { kind: 'user' as const },
): SessionEvent {
  return session.append(
    'user/message',
    createUserMessage({ content: [{ type: 'text', text }], source }),
    {
      surfaceOp: 'append',
    },
  )
}

function assistantText(session: Session, turn: number, step: number, text: string): SessionEvent {
  return session.append(
    'assistant/message',
    {
      turn,
      step,
      stream: [],
      message: createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'private thinking' },
          { type: 'text', text },
        ],
        source: { provider: 'mock', model: 'mock' },
      }),
    },
    { surfaceOp: 'append' },
  )
}

describe('moumantaiChat fold', () => {
  it('folds a real user turn', () => {
    const session = newSession()
    session.append('turn/start', { turn: 1 })
    userText(session, 'hi')
    assistantText(session, 1, 1, 'pong')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const state = foldAll(session)
    expect(state.entries.map((e) => [e.role, e.text])).toEqual([
      ['user', 'hi'],
      ['assistant', 'pong'],
    ])
    expect(state.turnStatus).toBe('completed')
    // `seq` is the session seq, which is exactly what `fetchOlder` pages on.
    expect(state.entries.map((e) => e.seq)).toEqual([1, 2])
    expect(state.throughSeq).toBe(3)
  })

  it('drops plugin-injected model context (the dsh-time-context clock line)', () => {
    const session = newSession()
    userText(session, 'real prompt')
    userText(session, 'Time sampled while preparing turn 1, step 1: …', {
      kind: 'plugin',
      plugin: 'time-context',
      form: 'snapshot',
      sections: [{ name: 'time-context', text: 'x' }],
    } as never)

    expect(foldAll(session).entries.map((e) => e.text)).toEqual(['real prompt'])
  })

  it('keeps Moumantai attribution and marks a delegated relay row', () => {
    const session = newSession()
    userText(session, 'from the watch', {
      kind: 'moumantai',
      channel: 'chat',
      requestId: 'req-1',
      deviceId: 'dev-9',
    } as never)
    userText(session, 'home asked this', {
      kind: 'moumantai',
      channel: 'relay',
      requestId: 'req-2',
      delegatedFrom: { sessionId: 'home-session', messageId: 'm-1' },
    } as never)

    const [first, second] = foldAll(session).entries
    expect(first).toMatchObject({ originDeviceId: 'dev-9', clientCommandId: 'req-1' })
    expect(first!.source).toBeUndefined()
    expect(second).toMatchObject({ clientCommandId: 'req-2', source: 'home' })
  })

  it('maps every turn-end reason onto the wire status', () => {
    expect(turnStatusOf({ kind: 'completed' })).toBe('completed')
    expect(turnStatusOf({ kind: 'max-tokens' })).toBe('completed')
    expect(turnStatusOf({ kind: 'aborted' })).toBe('aborted')
    expect(turnStatusOf({ kind: 'interrupted' })).toBe('aborted')
    expect(turnStatusOf({ kind: 'error' })).toBe('failed')
    // `blocked` is an `agent/pre-step` policy rejecting a step — withheld by
    // policy, not a real error, so it reads like the user's own cancel.
    expect(turnStatusOf({ kind: 'blocked' })).toBe('aborted')

    const session = newSession()
    session.append('turn/start', { turn: 1 })
    expect(foldAll(session).turnStatus).toBe('running')
    session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    expect(foldAll(session).turnStatus).toBe('aborted')
  })

  it('folds a UI-action tap as a system row and settles it on command/done', () => {
    const session = newSession()
    const commandId = CommandId('cmd-1')
    session.append('command/run', {
      commandId,
      name: 'add-note',
      args: '{"text":"milk"}',
      source: { kind: 'user' },
    })
    let state = foldAll(session)
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0]).toMatchObject({ role: 'system', text: '/add-note {"text":"milk"}' })
    expect(state.entries[0]!.outcome).toBeUndefined()

    session.append('command/done', { commandId, kind: 'success', text: 'added' })
    state = foldAll(session)
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0]).toMatchObject({
      outcome: 'success',
      text: '/add-note {"text":"milk"} — added',
    })
  })

  it('records a failed tap without inventing a second row', () => {
    const session = newSession()
    const commandId = CommandId('cmd-2')
    session.append('command/run', { commandId, name: 'boom', source: { kind: 'user' } })
    session.append('command/done', { commandId, kind: 'error', text: 'no such note' })
    const state = foldAll(session)
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0]).toMatchObject({ role: 'system', outcome: 'error' })
    expect(state.entries[0]!.text.startsWith('/boom')).toBe(true)
  })

  it('a command/done with no paired run leaves the fold untouched (identity)', () => {
    const session = newSession()
    session.append('command/done', { commandId: CommandId('orphan'), kind: 'success' })
    const before = emptyChatState()
    const after = applyChatEvent(before, session.snapshotEvents()[0]!)
    expect(after).toBe(before)
  })

  it('returns the same state reference for an event it does not own', () => {
    const session = newSession()
    session.append('step/start', { turn: 1, step: 1 })
    const before = emptyChatState()
    expect(applyChatEvent(before, session.snapshotEvents()[0]!)).toBe(before)
  })

  it('windows the view at CHAT_WINDOW rows while state keeps scrollback', () => {
    const session = newSession()
    for (let i = 0; i < CHAT_WINDOW * 3; i += 1) userText(session, `m${String(i)}`)
    const state = foldAll(session)
    expect(state.entries.length).toBeLessThanOrEqual(CHAT_WINDOW * 2)

    const view = chatProjectionDefinition.wire.view(state)
    expect(view.messages).toHaveLength(CHAT_WINDOW)
    expect(view.messages.at(-1)?.text).toBe(`m${String(CHAT_WINDOW * 3 - 1)}`)
    expect(view.throughSessionSeq).toBe(state.throughSeq)
  })

  it('validates its own state and view against the registered schemas', () => {
    const session = newSession()
    userText(session, 'hi')
    assistantText(session, 1, 1, 'pong')
    const state = foldAll(session)
    expect(chatProjectionDefinition.stateSchema.parse(state)).toEqual(state)
    const view = chatProjectionDefinition.wire.view(state)
    expect(chatProjectionDefinition.wire.viewSchema.parse(view)).toEqual(view)
    expect(chatProjectionDefinition.key).toBe('moumantaiChat')
    expect(chatProjectionDefinition.stateVersion).toBeGreaterThanOrEqual(1)
  })

  it('init produces the empty fold for a fresh header', () => {
    const session = newSession()
    expect(chatProjectionDefinition.init(session.header, session.inheritedEventCount)).toEqual(
      emptyChatState(),
    )
  })
})

/**
 * What a user sees when a turn fails.
 *
 * `turn/end` carries a structured `LlmFailure` and the fold used to drop it,
 * so every failure rendered as a stopped spinner over an empty transcript. The
 * live case that made this matter: a provider answered a message-less 400 when
 * its subscription budget ran out, DSH classified it as a context-window
 * overflow, the compaction that fired then failed too — and the chat showed
 * nothing at all, for either failure.
 */
describe('a failed turn says so', () => {
  it('puts the provider message and code into the transcript', () => {
    const session = newSession()
    userText(session, 'what did I spend on coffee?')
    session.append('turn/end', {
      turn: 1,
      reason: {
        kind: 'error',
        error: { message: 'subscription budget exhausted', code: 'INSUFFICIENT_QUOTA' },
      },
    })

    const state = foldAll(session)
    expect(state.turnStatus).toBe('failed')
    const last = state.entries.at(-1)
    expect(last?.role).toBe('system')
    expect(last?.text).toContain('subscription budget exhausted')
    // The code is what separates an exhausted subscription from a bad key when
    // the provider's own message is unhelpful.
    expect(last?.text).toContain('INSUFFICIENT_QUOTA')
  })

  it('still says something when the failure carries no structured error', () => {
    // A reason kind this fold does not know about — `TurnEndReason` is
    // merge-extensible, so a future plugin's own variant (not `blocked`,
    // which gets its own silent handling) must still fall into this
    // generic bucket rather than showing nothing.
    const session = newSession()
    userText(session, 'hi')
    session.append('turn/end', { turn: 1, reason: { kind: 'some-future-reason' } as never })

    const state = foldAll(session)
    expect(state.turnStatus).toBe('failed')
    expect(state.entries.at(-1)?.role).toBe('system')
  })

  it('adds nothing to a turn that completed', () => {
    const session = newSession()
    userText(session, 'hi')
    assistantText(session, 1, 1, 'pong')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const state = foldAll(session)
    expect(state.turnStatus).toBe('completed')
    expect(state.entries.at(-1)?.role).toBe('assistant')
  })

  it('adds nothing when the user cancelled it themselves', () => {
    const session = newSession()
    userText(session, 'hi')
    session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })

    const state = foldAll(session)
    expect(state.turnStatus).toBe('aborted')
    // The user knows they hit stop; a system line would be noise.
    expect(state.entries.at(-1)?.role).toBe('user')
  })

  it("stamps the turn's ending onto the user rows it was answering (5D, v1 parity)", () => {
    const session = newSession()
    // An earlier turn that went fine: its row must not be touched.
    session.append('turn/start', { turn: 1 })
    userText(session, 'hi')
    assistantText(session, 1, 1, 'pong')
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    userText(session, 'what did I spend on coffee?')
    session.append('turn/end', {
      turn: 2,
      reason: {
        kind: 'error',
        error: { message: 'subscription budget exhausted', code: 'INSUFFICIENT_QUOTA' },
      },
    })

    const state = foldAll(session)
    const users = state.entries.filter((e) => e.role === 'user')
    expect(users.map((e) => [e.text, e.failure])).toEqual([
      ['hi', undefined],
      ['what did I spend on coffee?', { status: 'failed', reason: 'INSUFFICIENT_QUOTA' }],
    ])
  })

  it("marks a cancelled turn's row aborted, and a completed turn's row not at all", () => {
    const cancelled = newSession()
    cancelled.append('turn/start', { turn: 1 })
    userText(cancelled, 'never mind')
    cancelled.append('turn/end', {
      turn: 1,
      reason: { kind: 'aborted', reason: { kind: 'user' } },
    })
    expect(foldAll(cancelled).entries.at(-1)?.failure).toEqual({
      status: 'aborted',
      reason: 'aborted',
    })

    const fine = newSession()
    fine.append('turn/start', { turn: 1 })
    userText(fine, 'hi')
    assistantText(fine, 1, 1, 'pong')
    fine.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(foldAll(fine).entries.every((e) => e.failure === undefined)).toBe(true)
  })

  it('adds nothing when a pre-step policy withheld it', () => {
    // `blocked` is an `agent/pre-step` policy returning `{ kind: 'reject' }`.
    // It withheld the message by policy, not by error, so it gets the same
    // silent treatment as the user's own cancel above, not a "turn failed" row.
    const session = newSession()
    userText(session, 'withheld by a policy')
    session.append('turn/end', { turn: 1, reason: { kind: 'blocked' } })

    const state = foldAll(session)
    expect(state.turnStatus).toBe('aborted')
    expect(state.entries.at(-1)?.role).toBe('user')
  })
})
