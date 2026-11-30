/**
 * What one connection's frames mean together, over a real socket: they are
 * handled in the order they were sent; a chat input is taken once, however
 * often it is resent; a chat window is never an unbound scope's; and a scope
 * off the wire is parsed wherever a device names one.
 *
 * Slow paths are made slow on purpose — a view lease, a pairing gate — by
 * wrapping the plane's method, so an ordering case does not depend on how long
 * a cold mount happens to take on the machine running it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ProjectionResourceKind,
  ProtocolErrorCode,
  TurnStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import { tempHome, waitFor, type TestHost } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import type {} from '@moumantai/dsh-test-llm'
import {
  APP_ID,
  bootWithApp,
  cleanupFixtures,
  completed,
  connect,
  errorsOf,
  hello,
  ofCase,
  ownerOf,
  rgbPng,
  slowDown,
  type Client,
} from './support.ts'

let host: TestHost | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  await host?.dispose()
  host = undefined
  cleanupFixtures()
})

const APP_SCOPE = `app:${APP_ID}`

/** The newest chat window a device holds for one scope. */
function windowOf(client: Client, scope: string) {
  for (let i = client.received.length - 1; i >= 0; i -= 1) {
    const { msg } = client.received[i]!
    const frame =
      msg.payload.case === 'projectionSnapshot' || msg.payload.case === 'projectionDelta'
        ? msg.payload.value
        : undefined
    if (frame?.resource?.scope !== scope || frame.payload.case !== 'chat') continue
    const chat = frame.payload.value
    return {
      kind: msg.payload.case,
      turnStatus: chat.turnStatus,
      texts: chat.entries.map((e) => e.text),
      ids: chat.entries.flatMap((e) => (e.clientMsgId === undefined ? [] : [e.clientMsgId])),
    }
  }
  return undefined
}

function chatInput(scope: string, text: string, clientMsgId?: string) {
  return {
    payload: {
      case: 'chatInput' as const,
      value: { scope, text, ...(clientMsgId === undefined ? {} : { clientMsgId }) },
    },
  }
}

function viewing(scope: string) {
  return { payload: { case: 'viewing' as const, value: { scope } } }
}

/** Every user text the mock model was sent, request by request. */
function userTexts(current: TestHost): string[][] {
  return current.ctx.mmtTestLlm.requests.map((request) =>
    request.messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => m.content)
      .flatMap((b) => (b.type === 'text' ? [b.text] : [])),
  )
}

describe("one connection's frames are handled in order", () => {
  it('a viewing(B) sent after a slow viewing(A) wins', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')
    slowDown(host.ctx.mmtActivator, 'lease', 400, (appId: string, kind: string) => {
      return appId === APP_ID && kind === 'view'
    })

    const mark = client.received.length
    client.send(viewing(APP_SCOPE))
    client.send(viewing('home'))

    // The last word is B's: the persisted focus, the faces plane's mount and
    // the last chat window the device was sent.
    await waitFor(() => client.received.slice(mark).some(ofCase('faceList')), 15_000)
    await new Promise<void>((resolve) => setTimeout(resolve, 600))
    expect(host.ctx.mmtDevices.get('phone-1')?.lastActiveScope).toBe('home')
    expect(host.ctx.mmtFaces.mountedEntries('home').map((m) => m.deviceId)).toEqual(['phone-1'])
    const snapshots = client.received
      .slice(mark)
      .filter(ofCase('projectionSnapshot'))
      .map((r) =>
        r.msg.payload.case === 'projectionSnapshot' ? r.msg.payload.value.resource?.scope : '',
      )
    expect(snapshots.at(-1)).toBe('home')
    client.close()
  }, 120_000)

  it('an image and the text after it enter the inbox in send order', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')

    client.send({
      payload: {
        case: 'chatInput',
        value: {
          scope: 'home',
          text: 'first, with a photo',
          clientMsgId: 'img-1',
          imageData: rgbPng(64, 64),
          imageMimeType: 'image/png',
        },
      },
    })
    client.send(chatInput('home', 'second, just text', 'txt-1'))

    await waitFor(() => host!.ctx.mmtTestLlm.requests.length >= 2, 30_000)
    // One follow-up per turn: the first turn answers the first message.
    const [firstTurn] = userTexts(host)
    expect(firstTurn).toContain('first, with a photo')
    expect(firstTurn).not.toContain('second, just text')
    client.close()
  }, 120_000)

  it('a message queued behind a running turn does not hold the frames after it', async () => {
    // A claim wait held for as long as the turn runs would park every later
    // frame for the whole turn.
    const booted = await bootWithApp({ llmDelayMs: 4_000, deviceServer: { idleWaitMs: 60_000 } })
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')

    client.send(chatInput('home', 'one', 'q-1'))
    await waitFor(() => host!.ctx.mmtTestLlm.requests.length === 1, 15_000)
    client.send(chatInput('home', 'two', 'q-2'))
    const mark = client.received.length
    client.send(viewing(APP_SCOPE))

    // The viewing's own chat window: the neighbour warm-up pushes faces too.
    await client.wait(
      (r) =>
        client.received.indexOf(r) >= mark &&
        r.msg.payload.case === 'projectionSnapshot' &&
        r.msg.payload.value.resource?.scope === APP_SCOPE,
      'the app, while the first turn still runs',
      3_000,
    )
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(1)
    client.close()
  }, 120_000)
})

describe('a chat input is taken once', () => {
  it('a resend while the first copy waits behind a running turn starts no second turn', async () => {
    // A budget wide enough that a duplicate would be RUN, not rate-limited.
    const booted = await bootWithApp({
      llmDelayMs: 1_500,
      reply: 'ok',
      deviceServer: { rateLimit: { turnsPer30s: 50 } },
    })
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')

    client.send(chatInput('home', 'one', 'r-1'))
    await waitFor(() => host!.ctx.mmtTestLlm.requests.length === 1, 15_000)
    client.send(chatInput('home', 'two', 'r-2'))
    // The retry fires while `two` is still in the inbox: not accepted yet.
    client.send(chatInput('home', 'two', 'r-2'))
    // A second socket for the same device resends it too.
    const again = await connect(host.port, hello('phone-1'))
    again.send(chatInput('home', 'two', 'r-2'))

    await waitFor(() => completed(host!, 'r-2'), 30_000)
    await host.ctx.mmtAppAgents.peek('home')!.agent.whenIdle()
    await new Promise<void>((resolve) => setTimeout(resolve, 500))
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(2)
    const window = windowOf(again, 'home') ?? windowOf(client, 'home')
    expect(window?.ids.filter((id) => id === 'r-2')).toHaveLength(1)
    again.close()
    client.close()
  }, 120_000)

  it('a message a reset discarded from the inbox can be sent again', async () => {
    // The in-flight id is released when its agent is disposed with it still
    // queued; a leak there would swallow the user's resend for good.
    const booted = await bootWithApp({ llmDelayMs: 1_500, reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')

    client.send(chatInput('home', 'one', 'd-1'))
    await waitFor(() => host!.ctx.mmtTestLlm.requests.length === 1, 15_000)
    client.send(chatInput('home', 'two', 'd-2'))
    client.send({ payload: { case: 'resetConversation', value: { scope: 'home' } } })
    await waitFor(() => windowOf(client, 'home')?.texts.some((t) => t.includes('reset')), 15_000)
    expect(host.ctx.mmtAppAgents.accepted('d-2')).toBe(false)

    client.send(chatInput('home', 'two', 'd-2'))
    await waitFor(() => completed(host!, 'd-2'), 30_000)
    client.close()
  }, 120_000)
})

describe('a chat window is never an unbound scope', () => {
  it('a fresh and a reset conversation carry no turn status, never PENDING', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')
    expect(windowOf(client, 'home')?.turnStatus).toBe(TurnStatus.UNSPECIFIED)

    client.send(chatInput('home', 'hello', 'f-1'))
    await waitFor(() => windowOf(client, 'home')?.turnStatus === TurnStatus.COMPLETED, 20_000)
    const mark = client.received.length
    client.send({ payload: { case: 'resetConversation', value: { scope: 'home' } } })
    await waitFor(
      () =>
        client.received.length > mark &&
        windowOf(client, 'home')?.kind === 'projectionSnapshot' &&
        windowOf(client, 'home')!.texts.some((t) => t.includes('reset')),
      15_000,
    )
    expect(windowOf(client, 'home')?.turnStatus).toBe(TurnStatus.UNSPECIFIED)
    client.close()
  }, 120_000)

  it('after a restart, viewing a second scope returns its persisted history', async () => {
    const home = tempHome()
    let booted = await bootWithApp({ home, keepHome: true, reply: 'noted' })
    host = booted.host
    let client = await connect(host.port, hello('phone-1', { currentAppId: APP_ID }))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap on the app')
    client.send(chatInput('home', 'remember this', 'h-1'))
    await waitFor(() => completed(host!, 'h-1'), 20_000)
    client.close()
    await client.closed
    await host.dispose()
    cleanupFixtures()

    // A fresh process: no agent is live. The device lands on the app it left,
    // and Home — the scope it did not bootstrap — must still come back whole.
    booted = await bootWithApp({ home, reply: 'noted' })
    host = booted.host
    client = await connect(host.port, hello('phone-1', { currentAppId: APP_ID }))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap on the app')
    expect(windowOf(client, 'home')).toBeUndefined()
    client.send(viewing('home'))
    await waitFor(() => windowOf(client, 'home')?.texts.includes('remember this') === true, 20_000)
    client.close()
  }, 180_000)
})

describe('a scope off the wire is parsed', () => {
  it('a bare ChatInput.scope is refused by name and binds nothing', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')

    client.send(chatInput(APP_ID, 'hi', 'bare-1'))
    const refusal = await client.wait(
      (r) => r.msg.payload.case === 'error' && r.msg.payload.value.clientMsgId === 'bare-1',
      'refusal',
    )
    if (refusal.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(refusal.msg.payload.value.message).toMatch(/not a scope/)
    expect(host.ctx.mmtAppAgents.conversationOf(APP_ID)).toBe('')
    expect(host.ctx.mmtAppAgents.listLive()).not.toContain(APP_ID)
    client.close()
  }, 120_000)

  it('so is a bare scope on a history page or a snapshot request', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')

    client.send({ payload: { case: 'fetchOlder', value: { scope: APP_ID, limit: 10 } } })
    client.send({
      payload: {
        case: 'projectionSnapshotRequest',
        value: { resource: { kind: ProjectionResourceKind.CHAT, scope: APP_ID } },
      },
    })
    await waitFor(() => errorsOf(client).length === 2, 10_000)
    expect(errorsOf(client).every((e) => /not a scope/.test(e.message))).toBe(true)
    expect(client.received.some(ofCase('chatHistory'))).toBe(false)
    client.close()
  }, 120_000)
})

describe('every chat input is answered', () => {
  it('a throw inside its handling is answered against the input', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')
    vi.spyOn(ownerOf(host.ctx.mmtAppAgents, 'getOrResume'), 'getOrResume').mockRejectedValue(
      new Error('boom'),
    )

    client.send(chatInput('home', 'hi', 'throw-1'))
    const answer = await client.wait(ofCase('error'), 'the answer')
    if (answer.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(answer.msg.payload.value.clientMsgId).toBe('throw-1')
    // Released, so the resend is not taken for a duplicate.
    vi.restoreAllMocks()
    client.send(chatInput('home', 'hi', 'throw-1'))
    await waitFor(() => host!.ctx.mmtAppAgents.accepted('throw-1'), 20_000)
    client.close()
  }, 120_000)

  it('only an accepted turn spends the budget, and an image is not decoded past it', async () => {
    const booted = await bootWithApp({ reply: 'ok' })
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')

    // Six inputs whose lease is refused (the app is not installed): past the
    // five-turn budget, so a charge before the lease would refuse the real
    // turn behind them.
    for (let i = 0; i < 6; i += 1)
      client.send(chatInput('app:not-installed', 'hi', `gone-${String(i)}`))
    await waitFor(() => errorsOf(client).length === 6, 15_000)
    expect(errorsOf(client).some((e) => e.code === ProtocolErrorCode.RATE_LIMITED)).toBe(false)

    for (let i = 0; i < 5; i += 1) client.send(chatInput('home', 'go', `ok-${String(i)}`))
    await waitFor(() => host!.ctx.mmtAppAgents.accepted('ok-4'), 30_000)
    const store = host.ctx.attachments!
    const saves = vi.spyOn(ownerOf(store, 'saveImage'), 'saveImage')
    client.send({
      payload: {
        case: 'chatInput',
        value: {
          scope: 'home',
          text: 'and this',
          clientMsgId: 'img-over',
          imageData: rgbPng(8, 8),
          imageMimeType: 'image/png',
        },
      },
    })
    const refusal = await client.wait(
      (r) => r.msg.payload.case === 'error' && r.msg.payload.value.clientMsgId === 'img-over',
      'the over-budget image',
    )
    if (refusal.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(refusal.msg.payload.value.code).toBe(ProtocolErrorCode.RATE_LIMITED)
    expect(saves).not.toHaveBeenCalled()
    client.close()
  }, 120_000)
})

describe("a reset tells the scope's other viewers", () => {
  it('with the requester named, and not the requester itself', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const requester = await connect(host.port, hello('phone-1'))
    const other = await connect(host.port, hello('phone-2'))
    const elsewhere = await connect(host.port, hello('phone-3', { currentAppId: APP_ID }))
    const helloOk = await requester.wait(ofCase('helloOk'), 'helloOk')
    for (const c of [requester, other, elsewhere])
      await c.wait(ofCase('projectionSnapshot'), 'bootstrap')

    requester.send({ payload: { case: 'resetConversation', value: { scope: 'home' } } })
    const notice = await other.wait(ofCase('resetNotice'), 'the notice')
    if (notice.msg.payload.case !== 'resetNotice' || helloOk.msg.payload.case !== 'helloOk') {
      throw new Error('wrong case')
    }
    expect(notice.msg.payload.value).toMatchObject({
      scope: 'home',
      conversationId: host.ctx.mmtAppAgents.conversationOf('home'),
      requesterSessionId: helloOk.msg.payload.value.sessionId,
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 300))
    expect(requester.received.some(ofCase('resetNotice'))).toBe(false)
    expect(elsewhere.received.some(ofCase('resetNotice'))).toBe(false)
    for (const c of [requester, other, elsewhere]) c.close()
  }, 120_000)
})

describe('a connection the device left', () => {
  it('is forgotten by the faces plane', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1', { currentAppId: APP_ID }))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')
    await waitFor(() => host!.ctx.mmtFaces.mountedEntries(APP_ID).length === 1, 10_000)

    client.close()
    await client.closed
    await waitFor(() => host!.ctx.mmtFaces.mountedEntries(APP_ID).length === 0, 10_000)
  }, 120_000)

  it('comes back on the face it left, not on the face the hello names', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const first = await connect(host.port, hello('phone-1'))
    await first.wait(ofCase('projectionSnapshot'), 'bootstrap')
    first.send({ payload: { case: 'viewing', value: { scope: APP_SCOPE, faceId: 'notes-list' } } })
    await waitFor(
      () => host!.ctx.mmtDevices.get('phone-1')?.lastActiveFace === 'notes-list',
      10_000,
    )
    first.close()
    await first.closed

    // The hello's nav intent names another app's face; the persisted focus wins
    // the scope, so its face comes with it.
    const second = await connect(
      host.port,
      hello('phone-1', { currentAppId: 'home', currentFaceId: 'launcher' }),
    )
    await second.wait(ofCase('projectionSnapshot'), 'bootstrap')
    await waitFor(() => host!.ctx.mmtFaces.mountedEntries(APP_ID).length === 1, 10_000)
    expect(host.ctx.mmtFaces.mountedEntries(APP_ID)[0]?.faceId).toBe('notes-list')
    second.close()
  }, 120_000)
})
