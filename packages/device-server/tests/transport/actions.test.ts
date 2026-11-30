/**
 * T5.7/T5.8 — taps over a real socket (rewritten v1 `invoke-tool-flow` half
 * that needs a WebSocket).
 *
 * The shell's whole job on a tap is to hand it to the agent plane and relay the
 * answer, so what is asserted here is the relay: the typed `UiActionResult`
 * comes back on the socket, the tool really ran against the app's database, the
 * tap shows up in the conversation as the `command/run` / `command/done` pair v1
 * rendered, and the face the tap changed is re-sent to the device that tapped.
 *
 * `action_id` is a COMPONENT id and nothing else. A bare tool name is exercised
 * too, but as a REFUSAL: every client sends component ids since T7.2-T7.4, and
 * the transitional fallback that accepted a tool name is gone.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { UiActionStatus } from '@moumantai/protocol/generated/moumantai/v1'
import type { TestHost } from '@moumantai/test-support'
import { waitFor } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import type {} from '@moumantai/dsh-test-llm'
import {
  ADD_BUTTON,
  APP_ID,
  bootWithApp,
  cleanupFixtures,
  completed,
  connect,
  hello,
  ofCase,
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

/** How many rows the fixture app's table holds. */
function noteCount(current: TestHost): number {
  const app = current.ctx.mmtActivator.peek(APP_ID)
  if (app?.db === undefined) throw new Error('app not warm')
  const row = app.db.get<{ n: number }>(sql`select count(*) as n from notes`)
  return row?.n ?? 0
}

/** The tap results received, in order. */
function results(client: Client) {
  return client.received
    .filter((r) => r.case === 'uiActionResult')
    .map((r) => (r.msg.payload.case === 'uiActionResult' ? r.msg.payload.value : undefined))
    .filter((v): v is NonNullable<typeof v> => v !== undefined)
}

/** Every chat row the device has been shown, newest window last. */
function chatRows(client: Client): string[] {
  const frames = client.received.filter(
    (r) => r.case === 'projectionSnapshot' || r.case === 'projectionDelta',
  )
  const last = frames.at(-1)
  if (last === undefined) return []
  const payload =
    last.msg.payload.case === 'projectionSnapshot' || last.msg.payload.case === 'projectionDelta'
      ? last.msg.payload.value.payload
      : undefined
  if (payload?.case !== 'chat') return []
  return payload.value.entries.map((e) => e.text)
}

/** Open a connection already viewing the fixture app. */
async function onApp(current: TestHost, deviceId: string): Promise<Client> {
  const client = await connect(current.port, hello(deviceId, { currentAppId: APP_ID }))
  await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')
  return client
}

describe('taps over the socket', () => {
  it('a tap by component id runs the tool and answers OK', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')
    expect(noteCount(host)).toBe(0)

    // A client substitutes the component's own `Action.args` against the face
    // data before it sends the tap (`InvokeActionMsg.inputs` is documented as
    // "already substituted client-side"), so `inputs` is what the button
    // declared.
    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          faceId: 'notes-list',
          actionId: ADD_BUTTON,
          clientCommandId: 'tap-1',
          inputs: { content: 'from a tap' },
        },
      },
    })
    await client.wait(ofCase('uiActionResult'), 'tap result')

    expect(results(client)[0]).toEqual(
      expect.objectContaining({ clientCommandId: 'tap-1', status: UiActionStatus.OK }),
    )
    expect(noteCount(host)).toBe(1)
    client.close()
  }, 120_000)

  it('a tap by tool name is refused now that every client sends component ids', async () => {
    // Was "still resolves (the pre-Stage-7 client fallback)". The fallback is
    // gone: it could not tell two controls wired to one tool apart, and while
    // it stood, a face registry that failed to index a component still looked
    // like a working tap.
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          faceId: 'notes-list',
          actionId: 'add_note',
          clientCommandId: 'tap-2',
          inputs: { content: 'from a tool-name tap' },
        },
      },
    })
    await client.wait(ofCase('uiActionResult'), 'tap result')

    expect(results(client)[0]?.status).toBe(UiActionStatus.ERROR)
    expect(noteCount(host)).toBe(0)
    client.close()
  }, 120_000)

  it('inputs arrive as a Struct and reach the tool unflattened', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          faceId: 'notes-list',
          actionId: ADD_BUTTON,
          clientCommandId: 'tap-3',
          // `google.protobuf.Struct`: protobuf-es models one as a plain
          // JSON object, so there is no JSON-in-bytes hop left on this path.
          inputs: { content: 'struct inputs', category: 'groceries' },
        },
      },
    })
    await client.wait(ofCase('uiActionResult'), 'tap result')

    const app = host.ctx.mmtActivator.peek(APP_ID)!
    const row = app.db!.get<{ content: string; category: string }>(
      sql`select content, category from notes limit 1`,
    )
    expect(row).toEqual({ content: 'struct inputs', category: 'groceries' })
    client.close()
  }, 120_000)

  it('a tap missing a required input is refused with MISSING_INPUTS and a JSON Schema, and nothing runs', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    client.send({
      payload: {
        case: 'invokeAction',
        value: { faceId: 'notes-list', actionId: ADD_BUTTON, clientCommandId: 'tap-4', inputs: {} },
      },
    })
    await client.wait(ofCase('uiActionResult'), 'tap result')

    const result = results(client)[0]!
    expect(result.status).toBe(UiActionStatus.MISSING_INPUTS)
    expect(result.fields).toEqual(['content'])
    // The client builds its modal from this without a round trip.
    expect(JSON.parse(result.jsonSchema ?? '{}')).toEqual(
      expect.objectContaining({ type: 'object', required: ['content'] }),
    )
    // Nothing ran and no token was spent.
    expect(noteCount(host)).toBe(0)
    client.close()
  }, 120_000)

  it('a tap naming nothing that exists is an ERROR, not a crash', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          faceId: 'notes-list',
          actionId: 'no_such_thing',
          clientCommandId: 'tap-5',
          inputs: {},
        },
      },
    })
    await client.wait(ofCase('uiActionResult'), 'tap result')

    const result = results(client)[0]!
    expect(result.status).toBe(UiActionStatus.ERROR)
    expect(result.error).toMatch(/unknown action/i)
    client.close()
  }, 120_000)

  it('a tap names its own app, so a view change under it cannot re-route it', async () => {
    // `action_id` and `face_id` are unique only WITHIN an app. The shell used
    // to recover the app from the connection's current view scope — a value
    // Home's `navigate` tool moves server-side while a tap is in flight, and
    // which the device cannot see change. Now the tap states the app itself.
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    // Move the socket's view to Home, exactly as a model-issued navigate would.
    const seen = client.received.length
    client.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    // Handled once the home snapshot that answers it is on the wire.
    await waitFor(
      () =>
        client.received
          .slice(seen)
          .some(
            (r) =>
              r.msg.payload.case === 'projectionSnapshot' &&
              r.msg.payload.value.resource?.scope === 'home',
          ),
      20_000,
    )
    const before = noteCount(host)
    expect(before, 'no note should exist before the tap').toBe(0)

    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          faceId: 'notes-list',
          actionId: ADD_BUTTON,
          clientCommandId: 'tap-app-id',
          inputs: { content: 'tapped while viewing home' },
          appId: APP_ID,
        },
      },
    })

    await waitFor(() => results(client).length > 0, 20_000)
    // It ran against the app the tap named, not the scope the socket was on.
    expect(results(client)[0]?.status).toBe(UiActionStatus.OK)
    await waitFor(() => noteCount(host!) === 1, 20_000)
    client.close()
  }, 120_000)

  it('refuses a scope it cannot parse instead of taking it verbatim', async () => {
    // A bare app id used to be accepted: fan-out comparisons then missed and
    // the device went quiet, while the raw string became a persistence key.
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    client.send({ payload: { case: 'viewing', value: { scope: 'spend-tracker' } } })

    const error = await client.wait(ofCase('error'), 'protocol error')
    expect(JSON.stringify(error)).toMatch(/not a scope/i)
    client.close()
  }, 120_000)

  it("refuses to view or reset a draft's edit scope", async () => {
    // `edit:<draftId>` parses — it is a dev conversation's chat scope — but a
    // device never looks at one, and only the drafts plane may rebind one.
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')
    const scope = 'edit:0f8c2d4e-1a2b-4c3d-8e9f-a0b1c2d3e4f5'

    client.send({ payload: { case: 'viewing', value: { scope } } })
    const viewError = await client.wait(ofCase('error'), 'viewing refusal')
    expect(JSON.stringify(viewError)).toMatch(/not a viewable scope/i)

    client.send({ payload: { case: 'resetConversation', value: { scope } } })
    await waitFor(() => client.received.filter(ofCase('error')).length === 2)
    expect(JSON.stringify(client.received.filter(ofCase('error'))[1])).toMatch(
      /drafts are not enabled on this host/i,
    )
    // Neither left a binding row behind.
    expect(host.ctx.mmtAppAgents.conversationOf(scope)).toBe('')
    client.close()
  }, 120_000)

  it('a tap aimed at a stale build is refused', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          faceId: 'notes-list',
          actionId: ADD_BUTTON,
          clientCommandId: 'tap-6',
          appBuild: 99n,
          inputs: { content: 'from a stale tap' },
        },
      },
    })
    await client.wait(ofCase('uiActionResult'), 'tap result')

    // The stamp the client echoes back is what makes this decidable: the app
    // may have been replaced since the face it tapped was painted.
    expect(results(client)[0]?.status).toBe(UiActionStatus.ERROR)
    expect(results(client)[0]?.error).toMatch(/stale app_build/i)
    expect(noteCount(host)).toBe(0)
    client.close()
  }, 120_000)

  it('a tap appears in the conversation as the command pair, and refreshes the face', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')
    const facesBefore = client.received.filter(ofCase('faceUpdate')).length

    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          faceId: 'notes-list',
          actionId: ADD_BUTTON,
          clientCommandId: 'tap-7',
          inputs: { content: 'from a tap' },
        },
      },
    })
    await client.wait(ofCase('uiActionResult'), 'tap result')

    // v1 showed a tap as a system row in the log; the projection folds
    // `command/run` + `command/done` into exactly that.
    await waitFor(() => chatRows(client).some((text) => text.includes('add_note')), 15_000)
    expect(chatRows(client).find((t) => t.includes('add_note'))).toMatch(/^\/[a-z_]*add_note/)

    // The tool wrote a row, so the face the tap came from is stale and is
    // re-sent to the device that tapped.
    await waitFor(() => client.received.filter(ofCase('faceUpdate')).length > facesBefore, 15_000)
    client.close()
  }, 120_000)

  it('a repeated tap with the same clientCommandId runs the tool ONCE (R3 parity)', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')
    expect(noteCount(host)).toBe(0)

    const tap = {
      payload: {
        case: 'invokeAction' as const,
        value: {
          faceId: 'notes-list',
          actionId: ADD_BUTTON,
          clientCommandId: 'retry-me',
          inputs: { content: 'from a tap' },
        },
      },
    }
    // One delivery seen three times — a transport that sent the frame again.
    // Clients mint a new id for every tap and every resend, so the same id is
    // never a second intent.
    client.send(tap)
    client.send(tap)
    client.send(tap)

    await waitFor(() => results(client).length >= 3, 15_000)
    // Every retry is answered, and every answer is the original outcome.
    for (const result of results(client)) {
      expect(result).toEqual(
        expect.objectContaining({ clientCommandId: 'retry-me', status: UiActionStatus.OK }),
      )
    }
    // But the tool ran once. Three rows here is the user's data corrupted by a
    // flaky network.
    expect(noteCount(host)).toBe(1)
    client.close()
  }, 120_000)

  it('a different clientCommandId is a second intent and runs again', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    for (const id of ['tap-a', 'tap-b']) {
      client.send({
        payload: {
          case: 'invokeAction',
          value: {
            faceId: 'notes-list',
            actionId: ADD_BUTTON,
            clientCommandId: id,
            inputs: { content: `note ${id}` },
          },
        },
      })
    }
    await waitFor(() => results(client).length >= 2, 15_000)
    expect(noteCount(host)).toBe(2)
    client.close()
  }, 120_000)

  it('a retired InvokeToolMsg is answered with an error rather than ignored', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await onApp(host, 'phone-1')

    client.send({
      payload: { case: 'invokeTool', value: { toolName: 'add_note', sourceFaceId: 'notes-list' } },
    })
    const error = await client.wait(ofCase('error'), 'error frame')
    if (error.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(error.msg.payload.value.message).toMatch(/InvokeActionMsg/)
    client.close()
  }, 120_000)
})

describe('an escalated tap and the chat that answers it (5C)', () => {
  /** How many `[ui_action]` questions the agent has been asked in this conversation. */
  function questionsAsked(current: TestHost): number {
    const request = current.ctx.mmtTestLlm.lastRequest()
    if (request === undefined) return 0
    return request.messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => m.content)
      .filter((b) => b.type === 'text' && b.text.startsWith('[ui_action]')).length
  }

  /** Tap the fixture's button with its required input missing, asking the agent. */
  async function askingTap(client: Client, clientCommandId: string) {
    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          faceId: 'notes-list',
          actionId: ADD_BUTTON,
          clientCommandId,
          inputs: {},
          ask: true,
        },
      },
    })
    await client.wait(
      (r) =>
        r.msg.payload.case === 'uiActionResult' &&
        r.msg.payload.value.clientCommandId === clientCommandId,
      `result of ${clientCommandId}`,
    )
    return results(client).find((r) => r.clientCommandId === clientCommandId)!
  }

  it("names the tapped app's chat, even after the device moved on", async () => {
    const booted = await bootWithApp({ reply: 'what should the note say?' })
    host = booted.host
    const client = await onApp(host, 'phone-1')
    // The tap takes a while to become a question; the device moves meanwhile.
    slowDown(host.ctx.mmtActivator, 'lease', 500, (_appId: string, kind: string) => kind === 'chat')

    client.send({
      payload: {
        case: 'invokeAction',
        value: {
          appId: APP_ID,
          faceId: 'notes-list',
          actionId: ADD_BUTTON,
          clientCommandId: 'ask-away',
          inputs: {},
          ask: true,
        },
      },
    })
    client.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    const cue = await client.wait(ofCase('uiActionEscalated'), 'the escalation cue')
    if (cue.msg.payload.case !== 'uiActionEscalated') throw new Error('wrong case')
    expect(cue.msg.payload.value.scope).toBe(`app:${APP_ID}`)
    client.close()
  }, 120_000)

  it('a chat reply lifts the block, and without one the re-tap stays blocked', async () => {
    const booted = await bootWithApp({ reply: 'what should the note say?' })
    host = booted.host
    const client = await onApp(host, 'phone-1')
    const scope = `app:${APP_ID}`

    expect((await askingTap(client, 'ask-1')).status).toBe(UiActionStatus.ESCALATED)
    await waitFor(() => questionsAsked(host!) === 1, 20_000)
    await host.ctx.mmtAppAgents.peek(scope)!.agent.whenIdle()

    // No answer yet: a second tap must not ask the model the same thing again.
    expect((await askingTap(client, 'ask-2')).status).toBe(UiActionStatus.ESCALATED)
    await host.ctx.mmtAppAgents.peek(scope)!.agent.whenIdle()
    const requestsWhileBlocked = host.ctx.mmtTestLlm.requests.length
    expect(questionsAsked(host)).toBe(1)

    // The user answers in chat — which is what the question asked for.
    client.send({
      payload: {
        case: 'chatInput',
        value: { scope, text: 'milk and eggs', clientMsgId: 'answer-1' },
      },
    })
    await waitFor(() => completed(host!, 'answer-1', scope), 20_000)
    expect(host.ctx.mmtTestLlm.requests.length).toBe(requestsWhileBlocked + 1)

    // The block is gone: the next tap asks again (v1 cleared it on every chat input).
    expect((await askingTap(client, 'ask-3')).status).toBe(UiActionStatus.ESCALATED)
    await waitFor(() => questionsAsked(host!) === 2, 20_000)
    client.close()
  }, 120_000)
})
