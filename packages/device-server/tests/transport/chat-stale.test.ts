/**
 * T7.9 — a message queued for a conversation the scope has since moved on
 * from is refused, by name, before it can enter the new one.
 *
 * Everything here goes the way a client goes: the conversation id is read off
 * the chat SNAPSHOT frame (`ChatSnapshot.conversation_id`) and stamped on the
 * input as `ChatInput.origin_conversation_id`, exactly as the PWA, Android and
 * Wear offline queues do. Nothing reads the id out of the host — a test that
 * did would prove the comparison, not the path a client can actually take.
 *
 * The host's identity is the scope's binding (`mmtAppAgents.conversationOf`),
 * so a reset announces the new conversation in the very snapshot that tells
 * the device about the reset.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { ProtocolErrorCode } from '@moumantai/protocol/generated/moumantai/v1'
import { bootTestHost, waitFor, type TestHost } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import type {} from '@moumantai/dsh-test-llm'
import { completed, connect, errorsOf, hello, ofCase, type Client } from './support.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/** Every chat snapshot a device received, newest last: its conversation id and rows. */
function snapshots(client: Client): Array<{ conversationId: string; rows: string[] }> {
  return client.received.flatMap((r) => {
    if (r.msg.payload.case !== 'projectionSnapshot') return []
    const payload = r.msg.payload.value.payload
    if (payload.case !== 'chat') return []
    return [
      {
        conversationId: payload.value.conversationId,
        rows: payload.value.entries.map((e) => e.text),
      },
    ]
  })
}

/** Wait for a chat snapshot naming a conversation other than `not`, and return it. */
async function nextConversation(client: Client, not: string) {
  await waitFor(
    () => snapshots(client).some((s) => s.conversationId !== '' && s.conversationId !== not),
    20_000,
  )
  return snapshots(client).findLast((s) => s.conversationId !== '' && s.conversationId !== not)!
}

/** One chat input, stamped the way an offline queue stamps it. */
function send(client: Client, clientMsgId: string, text: string, claim?: string): void {
  client.send({
    payload: {
      case: 'chatInput',
      value: {
        scope: 'home',
        text,
        clientMsgId,
        ...(claim === undefined ? {} : { originConversationId: claim }),
      },
    },
  })
}

/** Connect, run one turn, and return the conversation the snapshot announced. */
async function conversing(h: TestHost): Promise<{ client: Client; conversation: string }> {
  const client = await connect(h.port, hello('phone-a'))
  await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')
  // A scope with no conversation yet says so: an empty id is "no claim".
  expect(snapshots(client)[0]?.conversationId).toBe('')
  send(client, 'req-first', 'first')
  const { conversationId } = await nextConversation(client, '')
  await waitFor(() => completed(h, 'req-first'), 20_000)
  return { client, conversation: conversationId }
}

describe('stale conversation refusal (T7.9)', () => {
  it('a replay stamped with the announced conversation runs', async () => {
    host = await bootTestHost({ reply: 'still current' })
    const { client, conversation } = await conversing(host)
    const turnsBefore = host.ctx.mmtTestLlm.requests.length

    send(client, 'req-fresh', 'still the same conversation', conversation)

    await waitFor(() => host!.ctx.mmtTestLlm.requests.length > turnsBefore, 20_000)
    expect(errorsOf(client)).toEqual([])
    client.close()
  }, 120_000)

  it('a reset announces a new conversation; the old claim is refused by name, the new one runs', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { client, conversation: before } = await conversing(host)

    client.send({ payload: { case: 'resetConversation', value: { scope: 'home' } } })
    // The reset's own snapshot names the new conversation, with an empty
    // window: the old rows belong to the conversation the scope just left.
    const after = await nextConversation(client, before)
    expect(after.rows.every((text) => text.includes('Conversation reset'))).toBe(true)
    const turnsBefore = host.ctx.mmtTestLlm.requests.length

    // Typed offline before the reset: refused, naming the message it refuses.
    send(client, 'req-old', 'typed before the reset', before)
    const refusal = await client.wait(ofCase('error'), 'stale refusal')
    if (refusal.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(refusal.msg.payload.value.code).toBe(ProtocolErrorCode.STALE_CONVERSATION)
    expect(refusal.msg.payload.value.clientMsgId).toBe('req-old')

    // Typed offline after it: the conversation the device was told about runs.
    send(client, 'req-new', 'typed after the reset', after.conversationId)
    await waitFor(() => completed(host!, 'req-new'), 20_000)
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(turnsBefore + 1)
    expect(errorsOf(client)).toHaveLength(1)
    // Running it did not mint yet another conversation behind the device's
    // back: a fresh snapshot still names the one the reset announced.
    const seen = snapshots(client).length
    client.send({ payload: { case: 'viewing', value: { scope: 'home' } } })
    await waitFor(() => snapshots(client).length > seen, 20_000)
    expect(snapshots(client).at(-1)?.conversationId).toBe(after.conversationId)
    client.close()
  }, 120_000)

  it('a reset landing between the door check and the inbox is still refused', async () => {
    host = await bootTestHost({ reply: 'ok' })
    const { client, conversation } = await conversing(host)
    const turnsBefore = host.ctx.mmtTestLlm.requests.length

    // Another device's reset, landing while this input is past the door but
    // not yet in the inbox: the claim was current at the door and is stale by
    // the time the message would enter.
    const agents = host.ctx.mmtAppAgents
    const getOrResume = agents.getOrResume.bind(agents)
    let raced = false
    agents.getOrResume = async (scope: string) => {
      if (!raced) {
        raced = true
        await agents.reset(scope)
      }
      return await getOrResume(scope)
    }

    send(client, 'req-raced', 'in flight across a reset', conversation)
    const refusal = await client.wait(ofCase('error'), 'stale refusal')
    if (refusal.msg.payload.case !== 'error') throw new Error('wrong case')
    expect(raced).toBe(true)
    expect(refusal.msg.payload.value.code).toBe(ProtocolErrorCode.STALE_CONVERSATION)
    expect(refusal.msg.payload.value.clientMsgId).toBe('req-raced')
    expect(host.ctx.mmtTestLlm.requests).toHaveLength(turnsBefore)
    client.close()
  }, 120_000)

  it('accepts a message that makes no conversation claim at all', async () => {
    // The ESP32 client never sets the field, and the voice-transcript path
    // calls `onChatInput` without one. Absent must never read as stale.
    host = await bootTestHost({ reply: 'no claim' })
    const client = await connect(host.port, hello('phone-a'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    send(client, 'req-noclaim', 'no claim made')

    await waitFor(() => host!.ctx.mmtTestLlm.requests.length > 0, 20_000)
    expect(errorsOf(client)).toEqual([])
    client.close()
  }, 120_000)
})
