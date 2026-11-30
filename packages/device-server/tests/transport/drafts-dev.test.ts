/**
 * The dev flow over real sockets (drafts step 10).
 *
 * A dev-chat message on an app creates that app's draft; the device that sent
 * it previews the draft and is the one that receives its dev thread
 * (`edit:<draftId>`); every dev-mode phone hears the draft's lifecycle as
 * `DraftStateChanged`, including one that connects later; and each draft
 * request is answered with its `DraftActionResult` — a promote on acceptance,
 * its ending as `PROMOTED`. The edit agent runs on the mock model, so a turn is
 * one `mock reply` with no file written.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { tempHome, waitFor, type TestHost } from '@moumantai/test-support'
import {
  AppVariant,
  ChatKind,
  DraftStatus,
  ProjectionResourceKind,
  TodoStatus,
  TurnStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import { editScope } from '@moumantai/protocol'
import { errorsOf, ofCase, type Client } from './support.ts'
import {
  APP_ID,
  SCOPE,
  actionResult,
  actionResultFor,
  after,
  bootDev,
  chatOn,
  checkout,
  devInput,
  draftIdOf,
  draftState,
  faceOf,
  optIn,
  phoneOn,
  sawDraftFace,
  windowOf,
} from './drafts-support.ts'

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** Wait until the dev thread shows `text` and its turn has settled. */
async function settled(client: Client, thread: string, text: string): Promise<void> {
  await waitFor(() => {
    const window = windowOf(client, thread)
    return window.texts.includes(text) && window.turnStatus === TurnStatus.COMPLETED
  }, 30_000)
}

/** Ask for a dev thread's window, as the PWA's dev surface does on mount. */
function requestThread(client: Client, thread: string): void {
  client.send({
    payload: {
      case: 'projectionSnapshotRequest',
      value: { resource: { kind: ProjectionResourceKind.CHAT, scope: thread } },
    },
  })
}

/** Send one draft request and return its answer. */
async function ask(
  client: Client,
  draftId: string,
  payload: 'draftReload' | 'draftPromote' | 'draftDiscard' | 'draftTurnCancel',
): Promise<{ ok: boolean; error?: string }> {
  const mark = client.received.length
  client.send({ payload: { case: payload, value: { draftId } } })
  return actionResult(await client.wait(after(client, mark, actionResultFor(draftId)), payload))
}

describe('the dev flow on the socket', () => {
  it('creates a draft from a dev message and carries it to its promote', async () => {
    host = await bootDev()
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const creator = await phoneOn(host, 'dev-creator', APP_ID)
    const other = await phoneOn(host, 'dev-other', APP_ID)

    // A dev message on the app creates its draft; every dev phone hears it.
    creator.send(devInput(SCOPE, 'make it blue', 'dev-1'))
    const draftId = draftIdOf(await creator.wait(draftState(DraftStatus.CREATED), 'CREATED'))
    await other.wait(draftState(DraftStatus.CREATED), 'CREATED on the other phone')
    const thread = editScope(draftId)

    // The creator previews it and receives its dev thread; the other does not.
    await creator.wait(faceOf('notes-list', AppVariant.DRAFT), 'creator previews the draft')
    await settled(creator, thread, 'make it blue')
    expect(windowOf(creator, thread).texts).toContain('mock reply')
    expect(other.received.some(chatOn(thread))).toBe(false)
    expect(sawDraftFace(other)).toBe(false)

    // The edit agent's checklist reaches the subscribed socket only.
    ctx.emit('moumantai/draft/todos', {
      draftId,
      todos: [{ content: 'Paint it', status: TodoStatus.IN_PROGRESS, activeForm: 'Painting it' }],
    })
    const todos = await creator.wait(ofCase('chatTodosUpdate'), 'todos')
    expect(todos.msg.payload.value).toMatchObject({
      scope: thread,
      conversationId: ctx.mmtAppAgents.conversationOf(thread),
      kind: ChatKind.DEV,
      todos: [{ content: 'Paint it', status: TodoStatus.IN_PROGRESS }],
    })
    expect(other.received.some(ofCase('chatTodosUpdate'))).toBe(false)

    // Asking for the dev thread subscribes: the snapshot, then what follows.
    requestThread(other, thread)
    await other.wait(chatOn(thread), 'dev thread on request')

    // A dev message replayed from the offline queue carries the APP chat's
    // conversation, never the dev thread's: it is not refused as stale.
    creator.send(devInput(SCOPE, 'and bigger', 'dev-2', crypto.randomUUID()))
    await settled(creator, thread, 'and bigger')
    expect(errorsOf(creator).filter((e) => e.clientMsgId === 'dev-2')).toEqual([])
    // Counted once the edit agent has it — after it is queued, so not
    // necessarily before its turn settles.
    await waitFor(() => ctx.mmtDrafts.get(draftId)?.messageCount === 2, 10_000)
    await settled(other, thread, 'and bigger')

    // A reset of `edit:<id>` starts the dev thread over; the draft stays.
    const before = ctx.mmtAppAgents.conversationOf(thread)
    let mark = creator.received.length
    creator.send({ payload: { case: 'resetConversation', value: { scope: thread } } })
    await creator.wait(
      after(creator, mark, draftState(DraftStatus.UPDATED, 0)),
      'UPDATED with the count reset',
    )
    const reset = ctx.mmtAppAgents.conversationOf(thread)
    expect(reset).not.toBe(before)
    await waitFor(() => windowOf(creator, thread).conversationId === reset)
    expect(errorsOf(creator)).toEqual([])

    // Reload and turn-cancel are answered; an unknown draft is refused.
    expect(await ask(creator, draftId, 'draftReload')).toEqual({ ok: true, error: undefined })
    expect(await ask(creator, draftId, 'draftTurnCancel')).toEqual({ ok: true, error: undefined })
    expect((await ask(creator, crypto.randomUUID(), 'draftTurnCancel')).ok).toBe(false)

    // A phone that connects now is told about the draft right after `helloOk`.
    const late = await phoneOn(host, 'dev-late', APP_ID)
    expect(late.order().slice(0, 2)).toEqual(['helloOk', 'draftStateChanged'])
    expect(draftIdOf(late.received[1]!)).toBe(draftId)

    // Promote is acknowledged on acceptance, then PROMOTED follows and the
    // creator's preview falls back to the (now updated) live app.
    mark = creator.received.length
    creator.send({ payload: { case: 'draftPromote', value: { draftId } } })
    const ack = await creator.wait(after(creator, mark, actionResultFor(draftId)), 'promote ack')
    expect(actionResult(ack)).toEqual({ ok: true, error: undefined })
    const promoted = await creator.wait(
      after(creator, mark, draftState(DraftStatus.PROMOTED)),
      'PROMOTED',
      120_000,
    )
    expect(creator.received.indexOf(ack)).toBeLessThan(creator.received.indexOf(promoted))
    await creator.wait(
      after(creator, creator.received.indexOf(promoted), faceOf('notes-list', undefined)),
      'live face after promote',
    )
    await late.wait(draftState(DraftStatus.PROMOTED), 'PROMOTED on the late phone')
    for (const client of [creator, other, late]) client.close()
  }, 300_000)

  it('replays a dev thread after a restart, and discards the draft on request', async () => {
    const home = tempHome()
    host = await bootDev(home, true)
    await host.ctx.mmtInstaller.install(checkout(temps), { approve: true })
    let creator = await phoneOn(host, 'dev-creator', APP_ID)

    creator.send(devInput('app:not-installed', 'hello', 'dev-bad'))
    await creator.wait(
      (r) => r.msg.payload.case === 'error' && r.msg.payload.value.clientMsgId === 'dev-bad',
      'refusal of the dev message',
    )
    expect(host.ctx.mmtDrafts.list()).toEqual([])

    // An empty dev message is refused before it can start a draft.
    creator.send(devInput(SCOPE, '   ', 'dev-empty'))
    await creator.wait(
      (r) => r.msg.payload.case === 'error' && r.msg.payload.value.clientMsgId === 'dev-empty',
      'refusal of the empty dev message',
    )
    expect(host.ctx.mmtDrafts.list()).toEqual([])

    creator.send(devInput(SCOPE, 'make it blue', 'dev-1'))
    const draftId = draftIdOf(await creator.wait(draftState(DraftStatus.CREATED), 'CREATED'))
    const thread = editScope(draftId)
    await settled(creator, thread, 'make it blue')
    creator.close()

    // A fresh process has no live edit agent; the request rebinds it, with no
    // app lease to take, and the persisted transcript comes back.
    await host.dispose()
    host = await bootDev(home)
    const ctx = host.ctx
    creator = await phoneOn(host, 'dev-creator', APP_ID)
    requestThread(creator, thread)
    await waitFor(() => windowOf(creator, thread).texts.includes('make it blue'), 15_000)
    // Opt-ins die with the socket; the PWA replays its persisted ones.
    creator.send(optIn(draftId, true))
    await creator.wait(faceOf('notes-list', AppVariant.DRAFT), 'preview again after the restart')

    const mark = creator.received.length
    expect(await ask(creator, draftId, 'draftDiscard')).toEqual({ ok: true, error: undefined })
    await creator.wait(after(creator, mark, draftState(DraftStatus.DISCARDED)), 'DISCARDED')
    await creator.wait(after(creator, mark, faceOf('notes-list', undefined)), 'live face')
    expect(ctx.mmtDrafts.get(draftId)).toBeUndefined()
    expect((await ask(creator, draftId, 'draftReload')).ok).toBe(false)
    creator.close()
  }, 180_000)
})
