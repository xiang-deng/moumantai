/**
 * T5.8 — chat over a real socket (rewritten v1 `multidevice`,
 * `origin-attribution`).
 *
 * The feature these cases exist for is the one that only shows up with two
 * devices: chat is SERVER state, not a per-socket echo. A second phone watching
 * the same scope has to see the first phone's message, know which device sent
 * it, and render "thinking" while the turn runs — the last of which is why
 * `ChatSnapshot`/`ChatDelta` carry `turn_status` (the 5b protocol increment).
 */
import { cpSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectionResourceKind, TurnStatus } from '@moumantai/protocol/generated/moumantai/v1'
import type { TestHost } from '@moumantai/test-support'
import { tempHome, waitFor } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import type {} from '@moumantai/dsh-test-llm'
import {
  APP_ID,
  bootWithApp,
  cleanupFixtures,
  completed,
  connect,
  hello,
  ofCase,
  type Client,
} from './support.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
  cleanupFixtures()
})

interface ChatFrame {
  kind: 'snapshot' | 'delta'
  scope: string
  turnStatus: TurnStatus
  /** `ChatSnapshot.has_more`; `undefined` on a delta, which carries no such field. */
  hasMore?: boolean
  rows: Array<{
    role: number
    text: string
    seq: number
    originDeviceId?: string
    clientMsgId?: string
    status?: TurnStatus
    failureReason?: string
  }>
}

/** Every chat projection frame a device received, in order. */
function chatFrames(client: Client): ChatFrame[] {
  const out: ChatFrame[] = []
  for (const received of client.received) {
    if (received.case !== 'projectionSnapshot' && received.case !== 'projectionDelta') continue
    const value =
      received.msg.payload.case === 'projectionSnapshot' ||
      received.msg.payload.case === 'projectionDelta'
        ? received.msg.payload.value
        : undefined
    if (value === undefined || value.payload.case !== 'chat') continue
    const payload = value.payload.value
    out.push({
      kind: received.case === 'projectionSnapshot' ? 'snapshot' : 'delta',
      scope: value.resource?.scope ?? '',
      turnStatus: payload.turnStatus,
      ...('hasMore' in payload ? { hasMore: payload.hasMore } : {}),
      rows: payload.entries.map((e) => ({
        role: e.role,
        text: e.text,
        seq: Number(e.seq),
        ...(e.originDeviceId === undefined ? {} : { originDeviceId: e.originDeviceId }),
        ...(e.clientMsgId === undefined ? {} : { clientMsgId: e.clientMsgId }),
        ...(e.status === undefined ? {} : { status: e.status }),
        ...(e.failureReason === undefined ? {} : { failureReason: e.failureReason }),
      })),
    })
  }
  return out
}

/** The newest window a device holds. */
function rows(client: Client): ChatFrame['rows'] {
  return chatFrames(client).at(-1)?.rows ?? []
}

describe('chat over the socket', () => {
  it('a user turn reaches both devices on the scope, attributed to its origin', async () => {
    const booted = await bootWithApp({ reply: 'you spent $12.40' })
    host = booted.host
    const a = await connect(host.port, hello('phone-a'))
    await a.wait(ofCase('projectionSnapshot'), 'chat snapshot A')
    const b = await connect(host.port, hello('phone-b'))
    await b.wait(ofCase('projectionSnapshot'), 'chat snapshot B')

    a.send({
      payload: {
        case: 'chatInput',
        value: { scope: 'home', text: 'how much?', clientMsgId: 'req-1' },
      },
    })

    await waitFor(() => rows(a).some((r) => r.text === 'you spent $12.40'), 20_000)
    await waitFor(() => rows(b).some((r) => r.text === 'you spent $12.40'), 20_000)

    // B never sent anything, yet holds the whole conversation: the log is
    // server state and the socket is only a view of it.
    const userRow = rows(b).find((r) => r.text === 'how much?')
    expect(userRow?.originDeviceId).toBe('phone-a')
    expect(userRow?.clientMsgId).toBe('req-1')
    // The assistant row carries no device: nobody typed it.
    expect(rows(b).find((r) => r.text === 'you spent $12.40')?.originDeviceId).toBeUndefined()
    a.close()
    b.close()
  }, 120_000)

  it('turn status travels on the frame, so a second device can render "thinking"', async () => {
    const booted = await bootWithApp({ reply: 'done' })
    host = booted.host
    const a = await connect(host.port, hello('phone-a'))
    await a.wait(ofCase('projectionSnapshot'), 'chat snapshot A')
    const b = await connect(host.port, hello('phone-b'))
    await b.wait(ofCase('projectionSnapshot'), 'chat snapshot B')

    a.send({
      payload: { case: 'chatInput', value: { scope: 'home', text: 'go', clientMsgId: 'req-1' } },
    })
    await waitFor(() => chatFrames(b).some((f) => f.turnStatus === TurnStatus.COMPLETED), 20_000)

    const seen = chatFrames(b).map((f) => f.turnStatus)
    // B saw the turn open and settle without ever sending a request. Before
    // 5b this field did not exist on the typed payload and the second device
    // showed nothing at all.
    expect(seen).toContain(TurnStatus.RUNNING)
    expect(seen.at(-1)).toBe(TurnStatus.COMPLETED)
    a.close()
    b.close()
  }, 120_000)

  it('a device on another scope is not sent the conversation it is not watching', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const onHome = await connect(host.port, hello('phone-a'))
    await onHome.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    const onApp = await connect(host.port, hello('phone-b', { currentAppId: APP_ID }))
    await onApp.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    onHome.send({ payload: { case: 'chatInput', value: { scope: 'home', text: 'home only' } } })
    await waitFor(() => rows(onHome).some((r) => r.text === 'home only'), 20_000)

    // The scope gate is the fan-out rule; a phone inside an app must not be
    // shown Home's conversation.
    expect(chatFrames(onApp).every((f) => f.scope === `app:${APP_ID}`)).toBe(true)
    expect(rows(onApp).some((r) => r.text === 'home only')).toBe(false)
    onHome.close()
    onApp.close()
  }, 120_000)

  it('a stamp gap is answered with a fresh authoritative snapshot', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    client.send({ payload: { case: 'chatInput', value: { scope: 'home', text: 'hello' } } })
    await waitFor(() => rows(client).some((r) => r.text === 'ok'), 20_000)

    const before = chatFrames(client).filter((f) => f.kind === 'snapshot').length
    client.send({
      payload: {
        case: 'projectionSnapshotRequest',
        value: { resource: { kind: ProjectionResourceKind.CHAT, scope: 'home' } },
      },
    })
    await waitFor(
      () => chatFrames(client).filter((f) => f.kind === 'snapshot').length > before,
      15_000,
    )

    // A snapshot replaces the client's log wholesale, which is the whole
    // recovery path for a client that missed a delta.
    const snapshot = chatFrames(client)
      .filter((f) => f.kind === 'snapshot')
      .at(-1)!
    expect(snapshot.rows.map((r) => r.text)).toContain('hello')
    expect(snapshot.rows.map((r) => r.text)).toContain('ok')
    client.close()
  }, 120_000)

  it('a snapshot request for a resource kind this channel does not carry is ignored', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    const before = chatFrames(client).length

    // Faces, the catalog and voice have their own stamped messages; answering
    // with a chat payload would be a lie about `resource.kind`. The old guard
    // here was `String(res?.scope)`, which is always truthy — so every kind
    // got a chat snapshot back.
    client.send({
      payload: {
        case: 'projectionSnapshotRequest',
        value: { resource: { kind: ProjectionResourceKind.FACE, scope: 'home', faceId: 'main' } },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(chatFrames(client)).toHaveLength(before)
    client.close()
  }, 120_000)

  it('the turn rate limit refuses the surplus with a retry hint instead of queueing it', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    // v1's budget is five turns per 30 s per device.
    for (let i = 0; i < 7; i += 1) {
      client.send({
        payload: { case: 'chatInput', value: { scope: 'home', text: `msg ${String(i)}` } },
      })
    }
    const error = await client.wait(ofCase('error'), 'rate-limit error')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toMatch(/too many turns/)
    expect(error.msg.payload.value.retryAfterMs).toBeGreaterThan(0)
    client.close()
  }, 120_000)

  it('an empty (or whitespace-only) chatInput spends no turn and answers with a visible error', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    // The turn budget is 5 per 30 s. Sending more empty messages than that
    // must never trip the rate limiter -- proof the guard refuses BEFORE the
    // charge, so a caption-less photo send (empty text, per T7.8) never costs
    // the client a turn, a lease, or a rate-limit charge for nothing.
    for (let i = 0; i < 7; i += 1) {
      client.send({ payload: { case: 'chatInput', value: { scope: 'home', text: '   ' } } })
    }
    await waitFor(() => client.received.filter(ofCase('error')).length >= 7, 20_000)

    const errors = client.received.filter(ofCase('error'))
    for (const e of errors) {
      if (e.msg.payload.case !== 'error') throw new Error('wrong case')
      expect(e.msg.payload.value.message).toMatch(/empty/)
    }
    // None of the 7 refusals is a rate-limit response: the budget was never
    // touched, so there is nothing to be rate-limited on.
    expect(
      errors.some(
        (e) => e.msg.payload.case === 'error' && /too many turns/.test(e.msg.payload.value.message),
      ),
    ).toBe(false)

    // No user row landed and no agent turn ran -- the log is untouched.
    expect(rows(client)).toHaveLength(0)

    // The budget is intact: a real turn right after still succeeds instead of
    // being told to retry, proving none of the 7 empty sends charged it.
    client.send({ payload: { case: 'chatInput', value: { scope: 'home', text: 'go' } } })
    await waitFor(() => rows(client).some((r) => r.text === 'ok'), 20_000)
    client.close()
  }, 120_000)

  it('a chatInput whose clientMsgId was already accepted is acknowledged, not re-run (R3 parity)', async () => {
    const booted = await bootWithApp({ reply: 'you spent $12.40' })
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    const turn = {
      payload: {
        case: 'chatInput' as const,
        value: { scope: 'home', text: 'how much?', clientMsgId: 'req-1' },
      },
    }
    client.send(turn)
    await waitFor(() => rows(client).some((r) => r.text === 'you spent $12.40'), 20_000)
    // The accepted id is the durable record that the message landed; it is the
    // client's own id, which is exactly what a reconnecting client resends.
    expect(host.ctx.mmtAppAgents.accepted('req-1')).toBe(true)

    const framesBefore = chatFrames(client).length
    client.send(turn)

    // The acknowledgement is the current window -- which is what the client was
    // missing when it decided to retry.
    await waitFor(() => chatFrames(client).length > framesBefore, 20_000)
    await new Promise<void>((resolve) => setTimeout(resolve, 1_500))

    // One user row and one assistant row: a second `followup` would double the
    // user's own message in the log and spend a second turn.
    const window = rows(client)
    expect(window.filter((r) => r.text === 'how much?')).toHaveLength(1)
    expect(window.filter((r) => r.text === 'you spent $12.40')).toHaveLength(1)
    client.close()
  }, 120_000)

  it('an unkeyed retry is a NEW turn: without a clientMsgId there is nothing to dedupe by', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    for (let i = 0; i < 2; i += 1) {
      client.send({ payload: { case: 'chatInput', value: { scope: 'home', text: 'twice' } } })
    }

    // Two separate intents, because the client declined to name them. The
    // idempotency contract is opt-in through `clientMsgId`, and the retry-safe
    // clients all send one.
    await waitFor(() => rows(client).filter((r) => r.text === 'twice').length === 2, 20_000)
    client.close()
  }, 120_000)

  it('has_more is measured, and fetchOlder with no cursor answers the newest page', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    // Three turns, and a window big enough to hold all of them.
    for (const text of ['one', 'two', 'three']) {
      client.send({
        payload: { case: 'chatInput', value: { scope: 'home', text, clientMsgId: text } },
      })
      await waitFor(() => rows(client).some((r) => r.text === text), 20_000)
    }
    await waitFor(() => rows(client).filter((r) => r.text === 'ok').length === 3, 20_000)

    // Ask for an authoritative snapshot now that the log has content: the one
    // sent at bind was empty, and `has_more` is only carried on a snapshot.
    const snapshotsBefore = chatFrames(client).filter((f) => f.kind === 'snapshot').length
    client.send({
      payload: {
        case: 'projectionSnapshotRequest',
        value: { resource: { kind: ProjectionResourceKind.CHAT, scope: 'home' } },
      },
    })
    await waitFor(
      () => chatFrames(client).filter((f) => f.kind === 'snapshot').length > snapshotsBefore,
      20_000,
    )

    const snapshot = chatFrames(client).findLast((f) => f.kind === 'snapshot')
    // The window's oldest row sits ABOVE the log head, which is the whole
    // boundary: the shell used to infer `has_more` as `oldest.seq > 0` and would
    // report `true` here...
    expect((snapshot?.rows[0]?.seq ?? 0) > 0).toBe(true)
    // ...but the whole log fits in the window, so there is nothing older. All
    // three clients now send `beforeSeq = 0` with no cursor, so a false
    // `has_more` is a real round trip and a spinner that never resolves.
    expect(snapshot?.hasMore).toBe(false)

    // `beforeSeq = 0` is "the newest page", not an empty result.
    const before = client.received.filter(ofCase('chatHistory')).length
    client.send({
      payload: { case: 'fetchOlder', value: { scope: 'home', beforeSeq: 0n, limit: 200 } },
    })
    await waitFor(() => client.received.filter(ofCase('chatHistory')).length > before, 20_000)

    const page = client.received.filter(ofCase('chatHistory')).at(-1)
    if (page?.msg.payload.case !== 'chatHistory') throw new Error('wrong case')
    const history = page.msg.payload.value
    expect(history.hasMore).toBe(false)
    expect(history.entries.map((e) => e.text)).toEqual(
      expect.arrayContaining(['one', 'two', 'three']),
    )
    expect(history.conversationId).not.toBe('')
    client.close()
  }, 120_000)

  it("a failed turn marks the sender's own row FAILED with a reason; a good one leaves it unset (5D)", async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    // v1 flipped the user row to a terminal status with a short reason tag;
    // the PWA renders exactly that pair on the bubble.
    host.ctx.mmtTestLlm.scriptNext([
      { error: { message: 'subscription budget exhausted', code: 'INSUFFICIENT_QUOTA' } },
    ])
    client.send({
      payload: {
        case: 'chatInput',
        value: { scope: 'home', text: 'this one fails', clientMsgId: 'req-fail' },
      },
    })
    await waitFor(
      () => rows(client).some((r) => r.clientMsgId === 'req-fail' && r.status !== undefined),
      20_000,
    )
    expect(rows(client).find((r) => r.clientMsgId === 'req-fail')).toEqual(
      expect.objectContaining({ status: TurnStatus.FAILED, failureReason: 'INSUFFICIENT_QUOTA' }),
    )

    client.send({
      payload: {
        case: 'chatInput',
        value: { scope: 'home', text: 'this one works', clientMsgId: 'req-ok' },
      },
    })
    await waitFor(() => rows(client).some((r) => r.text === 'ok'), 20_000)
    const good = rows(client).find((r) => r.clientMsgId === 'req-ok')!
    expect(good.status).toBeUndefined()
    expect(good.failureReason).toBeUndefined()
    // The earlier failure is still on its own row, not smeared onto the new turn.
    expect(rows(client).find((r) => r.clientMsgId === 'req-fail')?.status).toBe(TurnStatus.FAILED)
    client.close()
  }, 120_000)

  it('a reset starts a new conversation and tells every watching device why', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    client.send({ payload: { case: 'chatInput', value: { scope: 'home', text: 'before reset' } } })
    await waitFor(() => rows(client).some((r) => r.text === 'ok'), 20_000)

    client.send({ payload: { case: 'resetConversation', value: { scope: 'home' } } })
    await waitFor(() => rows(client).some((r) => r.text.includes('Conversation reset')), 20_000)

    // v1 showed a reset as a notice in the log; the divider row is that,
    // published to everyone on the scope rather than only to the requester.
    expect(rows(client).some((r) => r.text.includes('no longer part of this chat'))).toBe(true)
    client.close()
  }, 120_000)
})

describe('a message queued when the host went down', () => {
  it('runs once when the device resends it after the restart', async () => {
    // Host A: a turn is running, and a second message waits behind it.
    const first = tempHome()
    let booted = await bootWithApp({ home: first, keepHome: true, reply: 'ok', llmDelayMs: 4_000 })
    host = booted.host
    let client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    const send = (text: string, clientMsgId: string) =>
      client.send({ payload: { case: 'chatInput', value: { scope: 'home', text, clientMsgId } } })
    send('first', 'req-first')
    const handle = await host.ctx.mmtAppAgents.getOrResume('home')
    await waitFor(() => handle.agent.status === 'running', 20_000)
    send('second', 'req-second')
    await waitFor(() => handle.agent.inbox.nextTurn.length === 1, 20_000)

    // The process dies here. A copy of its home taken now is what a crash
    // leaves on disk — once the write-behind batch (≤ 200 ms) has landed —
    // whereas a clean shutdown would cancel the inbox on the way down.
    await new Promise<void>((resolve) => setTimeout(resolve, 1_000))
    const crashed = tempHome()
    // `profiles/node_modules` is the profile's link to the install, not state.
    cpSync(first, crashed, {
      recursive: true,
      filter: (source) => !source.includes(`${path.sep}node_modules`),
    })
    client.close()
    await client.closed
    await host.dispose()
    cleanupFixtures()

    // Host B on what the crash left. The device never heard back about
    // `req-second`, so it sends it again under the same id.
    booted = await bootWithApp({ home: crashed, reply: 'ok' })
    host = booted.host
    client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot after the restart')
    send('second', 'req-second')

    await waitFor(() => completed(host!, 'req-second'), 20_000)
    const agent = host.ctx.mmtAppAgents.peek('home')!.agent
    await agent.whenIdle()
    await new Promise<void>((resolve) => setTimeout(resolve, 1_000))
    await agent.whenIdle()
    expect(rows(client).filter((r) => r.text === 'second')).toHaveLength(1)
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(1)
    client.close()
  }, 180_000)
})
