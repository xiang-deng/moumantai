/**
 * A tap that arrives while a turn is running, over a real socket.
 *
 * This is the case v1's FIFO(5) existed for and the one a fast mock could never
 * reach: with a synchronous model the turn is over before the tap is decoded,
 * so "queued behind the running turn" and "ran immediately" look identical. The
 * mock LLM's `delayMs` holds the stream open, which makes the agent loop
 * genuinely busy inside `stream()` — so `isRunning`, the UI-action queue and the
 * ordering in the conversation are all real concurrency rather than a race the
 * test happened to win.
 *
 * Two properties, and they are the two halves of a bounded queue:
 *  - a tap sent during a turn RUNS, after that turn, and its `command/run` row
 *    lands after the assistant's reply;
 *  - a tap that arrives with the queue full is refused with `BUSY` rather than
 *    waiting unbounded — and `BUSY` says "retry is safe", so nothing ran.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { UiActionStatus } from '@moumantai/protocol/generated/moumantai/v1'
import type { TestHost } from '@moumantai/test-support'
import { waitFor } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type {} from '@moumantai/dsh'
import {
  ADD_BUTTON,
  APP_ID,
  bootWithApp,
  cleanupFixtures,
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

/** How long the mock holds every turn open. */
const TURN_MS = 1_500

/** The tap results received, in order. */
function results(client: Client) {
  return client.received
    .filter((r) => r.case === 'uiActionResult')
    .map((r) => (r.msg.payload.case === 'uiActionResult' ? r.msg.payload.value : undefined))
    .filter((v): v is NonNullable<typeof v> => v !== undefined)
}

/** The newest chat window a device holds, as row texts in order. */
function rows(client: Client): string[] {
  const frames = client.received.filter(
    (r) => r.case === 'projectionSnapshot' || r.case === 'projectionDelta',
  )
  const last = frames.at(-1)
  if (last === undefined) return []
  const value =
    last.msg.payload.case === 'projectionSnapshot' || last.msg.payload.case === 'projectionDelta'
      ? last.msg.payload.value
      : undefined
  if (value?.payload.case !== 'chat') return []
  return value.payload.value.entries.map((e) => e.text)
}

/** How many rows the fixture app's table holds. */
function noteCount(current: TestHost): number {
  const app = current.ctx.mmtActivator.peek(APP_ID)
  if (app?.db === undefined) throw new Error('app not warm')
  return app.db.get<{ n: number }>(sql`select count(*) as n from notes`)?.n ?? 0
}

function tap(clientCommandId: string, content: string) {
  return {
    payload: {
      case: 'invokeAction' as const,
      value: {
        faceId: 'notes-list',
        actionId: ADD_BUTTON,
        clientCommandId,
        inputs: { content },
      },
    },
  }
}

describe('a tap during a running turn', () => {
  it('runs behind the turn, and its command row lands after the reply', async () => {
    const booted = await bootWithApp({
      reply: 'the model answered',
      llmDelayMs: TURN_MS,
    })
    host = booted.host
    const client = await connect(host.port, hello('phone-1', { currentAppId: APP_ID }))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: { scope: `app:${APP_ID}`, text: 'how many notes?', clientMsgId: 'req-1' },
      },
    })
    // The turn is genuinely in flight: the adapter is blocked inside `stream()`.
    await waitFor(() => rows(client).some((t) => t === 'how many notes?'), 15_000)
    expect(rows(client)).not.toContain('the model answered')

    client.send(tap('queued-1', 'from a queued tap'))

    // It waits, then runs: the queue is what turns "the agent is busy" into a
    // delay instead of a refusal.
    await waitFor(() => results(client).length >= 1, 20_000)
    expect(results(client)[0]).toEqual(
      expect.objectContaining({ clientCommandId: 'queued-1', status: UiActionStatus.OK }),
    )
    expect(noteCount(host)).toBe(1)

    // And the ORDER in the conversation is the proof it ran behind the turn:
    // the model's reply is logged before the tap's own command row.
    await waitFor(() => rows(client).some((t) => t.includes('add_note')), 20_000)
    const window = rows(client)
    expect(window.indexOf('the model answered')).toBeGreaterThanOrEqual(0)
    expect(window.findIndex((t) => t.includes('add_note'))).toBeGreaterThan(
      window.indexOf('the model answered'),
    )
    client.close()
  }, 120_000)

  it('refuses the overflow with BUSY, and nothing ran for the refused taps', async () => {
    const booted = await bootWithApp({
      reply: 'the model answered',
      llmDelayMs: TURN_MS,
      // One outstanding tap, and a wait shorter than the turn, so the surplus
      // has to be refused rather than absorbed.
      uiActions: { queueDepth: 1, maxWaitMs: 300 },
    })
    host = booted.host
    const client = await connect(host.port, hello('phone-1', { currentAppId: APP_ID }))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: {
        case: 'chatInput',
        value: { scope: `app:${APP_ID}`, text: 'how many notes?', clientMsgId: 'req-1' },
      },
    })
    await waitFor(() => rows(client).some((t) => t === 'how many notes?'), 15_000)

    for (let i = 0; i < 4; i += 1) client.send(tap(`overflow-${String(i)}`, `note ${String(i)}`))

    await waitFor(() => results(client).length >= 4, 25_000)
    const statuses = results(client).map((r) => r.status)
    // Some got in, some were told to retry. What must NOT happen is a tap
    // waiting forever or being silently dropped.
    expect(statuses).toHaveLength(4)
    expect(statuses).toContain(UiActionStatus.BUSY)
    expect(statuses.every((s) => s === UiActionStatus.BUSY || s === UiActionStatus.OK)).toBe(true)

    // Exactly the taps that answered OK wrote a row.
    const ok = statuses.filter((s) => s === UiActionStatus.OK).length
    const booting = host
    await waitFor(() => noteCount(booting) === ok, 20_000)
    client.close()
  }, 120_000)
})
