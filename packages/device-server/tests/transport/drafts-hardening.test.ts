/**
 * The drafts wire's edges, over real sockets: who may drive a draft, what a
 * dev input does while its draft is still being built, what a resend does,
 * how a request that throws is answered, and what a phone hears when the
 * drafts plane mounts after it connected.
 *
 * Races are made deterministic by holding the first build (`mmtBuilds.build`)
 * behind a gate the test opens; a spy on `mmtDrafts.create` shows when a dev
 * input has joined the create in flight. (A request sent after it on the same
 * socket would not: a connection's frames are handled in order, so it waits
 * behind the create.)
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { tempHome, waitFor, type TestHost } from '@moumantai/test-support'
import {
  AppVariant,
  DraftStatus,
  ProjectionResourceKind,
  TurnStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import { editScope } from '@moumantai/protocol'
import {
  connect,
  errorsOf,
  ofCase,
  ownerOf,
  watchHello,
  type Client,
  type Received,
} from './support.ts'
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
  phoneOn,
  sawDraftFace,
  windowOf,
} from './drafts-support.ts'

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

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

/** The refusal of one chat input, by its `client_msg_id`. */
function refusalOf(clientMsgId: string) {
  return (r: Received): boolean =>
    r.msg.payload.case === 'error' && r.msg.payload.value.clientMsgId === clientMsgId
}

/** Every draft started, announced or not: its directory is laid down first, its row last. */
function rawDrafts(ctx: TestHost['ctx']): string[] {
  return fs.readdirSync(ctx.mmtDrafts.dirRoot).filter((name) => !name.startsWith('.'))
}

/** Count the dev inputs that have reached `mmtDrafts.create`. */
function watchCreates(ctx: TestHost['ctx']): () => number {
  const creates = vi.spyOn(
    ownerOf(ctx.mmtDrafts as { create(scope: string): unknown }, 'create'),
    'create',
  )
  return () => creates.mock.calls.length
}

/**
 * Hold every `mmtBuilds.build` until `open` is called; `open(error)` fails
 * the held builds with `error` instead of running them.
 */
function holdBuilds(ctx: TestHost['ctx']): { open(error?: Error): void } {
  const builds = ownerOf(ctx.mmtBuilds as { build(dir: string): Promise<unknown> }, 'build')
  const original = builds.build
  let open!: (error?: Error) => void
  const gate = new Promise<Error | undefined>((resolve) => (open = resolve))
  vi.spyOn(builds, 'build').mockImplementation(async function (this: unknown, dir: string) {
    const error = await gate
    if (error) throw error
    return await original.call(this, dir)
  })
  return { open }
}

/** Wait until a dev input's turn on `thread` has settled for `client`. */
async function settled(client: Client, thread: string, text: string): Promise<void> {
  await waitFor(() => {
    const window = windowOf(client, thread)
    return window.texts.includes(text) && window.turnStatus === TurnStatus.COMPLETED
  }, 30_000)
}

describe('the drafts wire, at its edges', () => {
  it('only a dev phone drives a draft, and a dev thread is read only by its subscribers (H1)', async () => {
    host = await bootDev()
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const thread = editScope(draft.draftId)
    const watch = await connect(host.port, watchHello('dev-watch'))
    await watch.wait(ofCase('projectionSnapshot'), 'watch bootstrap')
    const phone = await phoneOn(host, 'dev-phone', APP_ID)

    // A watch is never told about drafts, so it cannot drive one either.
    for (const payload of ['draftReload', 'draftDiscard', 'draftTurnCancel'] as const) {
      const answer = await ask(watch, draft.draftId, payload)
      expect(answer.ok).toBe(false)
      expect(answer.error).toMatch(/phone on a dev-mode host/)
    }
    watch.send({
      payload: { case: 'previewOptIn', value: { draftId: draft.draftId, optIn: true } },
    })
    expect(
      actionResult(await watch.wait(actionResultFor(draft.draftId), 'opt-in refusal')).ok,
    ).toBe(false)
    watch.send(devInput(SCOPE, 'from a watch', 'watch-1'))
    const refused = await watch.wait(refusalOf('watch-1'), 'dev input refusal')
    expect(refused.msg.payload.value).toMatchObject({ message: /phone on a dev-mode host/ })
    expect(ctx.mmtDrafts.get(draft.draftId)?.messageCount).toBe(0)
    expect(sawDraftFace(watch)).toBe(false)

    // History of a dev thread goes to its subscribers, not to whoever names it.
    for (const client of [watch, phone]) {
      const mark = client.received.length
      client.send({ payload: { case: 'fetchOlder', value: { scope: thread, limit: 10 } } })
      const answer = await client.wait(
        after(client, mark, (r) => r.case === 'error' || r.case === 'chatHistory'),
        'fetchOlder answer',
      )
      expect(answer.msg.payload.value).toMatchObject({ message: `not subscribed to ${thread}` })
    }
    phone.send({
      payload: {
        case: 'projectionSnapshotRequest',
        value: { resource: { kind: ProjectionResourceKind.CHAT, scope: thread } },
      },
    })
    await phone.wait(chatOn(thread), 'dev thread on request')
    const mark = phone.received.length
    phone.send({ payload: { case: 'fetchOlder', value: { scope: thread, limit: 10 } } })
    await phone.wait(after(phone, mark, ofCase('chatHistory')), 'history once subscribed')
    watch.close()
    phone.close()
  }, 120_000)

  it('a dev input during the first build joins it; the draft is announced once, after it (H5a, H5b)', async () => {
    host = await bootDev()
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const creator = await phoneOn(host, 'dev-creator', APP_ID)
    const joiner = await phoneOn(host, 'dev-joiner', APP_ID)
    const bystander = await phoneOn(host, 'dev-bystander', APP_ID)
    const builds = holdBuilds(ctx)
    const creates = watchCreates(ctx)

    creator.send(devInput(SCOPE, 'make it blue', 'dev-1'))
    await waitFor(() => rawDrafts(ctx).length === 1, 15_000)
    const [draftId] = rawDrafts(ctx) as [string]
    joiner.send(devInput(SCOPE, 'and bigger', 'dev-2'))
    await waitFor(() => creates() === 2, 15_000)

    // Unannounced: invisible to every reader, and to every device.
    expect(ctx.mmtDrafts.list()).toEqual([])
    expect(ctx.mmtDrafts.get(draftId)).toBeUndefined()
    expect(ctx.mmtDrafts.forScope(SCOPE)).toBeUndefined()
    for (const client of [creator, joiner, bystander]) {
      expect(client.received.some(ofCase('draftStateChanged'))).toBe(false)
    }

    builds.open()
    for (const client of [creator, joiner, bystander]) {
      const created = await client.wait(draftState(DraftStatus.CREATED), 'CREATED')
      expect(draftIdOf(created)).toBe(draftId)
    }
    // Both senders preview it; the device that said nothing does not.
    await creator.wait(faceOf('notes-list', AppVariant.DRAFT), 'creator previews')
    await joiner.wait(faceOf('notes-list', AppVariant.DRAFT), 'joiner previews')
    const thread = editScope(draftId)
    await settled(creator, thread, 'and bigger')
    // Counted once the edit agent has the message, which is after it is queued.
    await waitFor(() => ctx.mmtDrafts.get(draftId)?.messageCount === 2, 10_000)
    expect(sawDraftFace(bystander)).toBe(false)
    expect(creator.received.filter(draftState(DraftStatus.CREATED))).toHaveLength(1)
    for (const client of [creator, joiner, bystander]) client.close()
  }, 120_000)

  it('a failed first build refuses every input that joined it and leaves no conversation behind (H5c)', async () => {
    host = await bootDev()
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const creator = await phoneOn(host, 'dev-creator', APP_ID)
    const joiner = await phoneOn(host, 'dev-joiner', APP_ID)
    const builds = holdBuilds(ctx)
    const creates = watchCreates(ctx)

    creator.send(devInput(SCOPE, 'make it blue', 'dev-1'))
    await waitFor(() => rawDrafts(ctx).length === 1, 15_000)
    const [draftId] = rawDrafts(ctx) as [string]
    joiner.send(devInput(SCOPE, 'and bigger', 'dev-2'))
    await waitFor(() => creates() === 2, 15_000)

    builds.open(new Error('the draft does not build'))
    for (const [client, id] of [
      [creator, 'dev-1'],
      [joiner, 'dev-2'],
    ] as const) {
      const refused = await client.wait(refusalOf(id), `refusal of ${id}`)
      expect(refused.msg.payload.value).toMatchObject({ message: /does not build/ })
    }
    const thread = editScope(draftId)
    expect(rawDrafts(ctx)).toEqual([])
    expect(ctx.mmtAppAgents.peek(thread)).toBeUndefined()
    expect(ctx.mmtControlStore.domain.table('scope_bindings').get(thread)).toBeUndefined()
    expect(fs.existsSync(path.join(ctx.mmtDrafts.dirRoot, draftId))).toBe(false)
    for (const client of [creator, joiner]) {
      expect(client.received.some(ofCase('draftStateChanged'))).toBe(false)
      client.close()
    }
  }, 120_000)

  it('a resent dev input counts once, and after a discard starts no new draft (H5d)', async () => {
    host = await bootDev()
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const phone = await phoneOn(host, 'dev-phone', APP_ID)

    phone.send(devInput(SCOPE, 'make it blue', 'dev-1'))
    const draftId = draftIdOf(await phone.wait(draftState(DraftStatus.CREATED), 'CREATED'))
    const thread = editScope(draftId)
    await settled(phone, thread, 'make it blue')
    const replies = ctx.mmtTestLlm.requests.length

    // A resend of an input that landed: acknowledged with the window only.
    let mark = phone.received.length
    phone.send(devInput(SCOPE, 'make it blue', 'dev-1'))
    await phone.wait(
      after(phone, mark, (r) => r.case === 'projectionSnapshot'),
      'the window, as the acknowledgement',
    )
    expect(ctx.mmtDrafts.get(draftId)?.messageCount).toBe(1)
    expect(ctx.mmtTestLlm.requests.length).toBe(replies)

    // An input the edit agent never gets is not a message of the draft's.
    const refused = devInput(SCOPE, 'look at this', 'dev-bmp')
    if (refused.payload?.case !== 'chatInput') throw new Error('wrong case')
    refused.payload.value = {
      ...refused.payload.value,
      imageData: new Uint8Array([1, 2, 3]),
      imageMimeType: 'image/bmp',
    }
    phone.send(refused)
    await phone.wait(refusalOf('dev-bmp'), 'the refused dev input')
    expect(ctx.mmtDrafts.get(draftId)?.messageCount).toBe(1)

    // After a discard, the same resend must not bring a draft back.
    expect(await ask(phone, draftId, 'draftDiscard')).toEqual({ ok: true, error: undefined })
    mark = phone.received.length
    phone.send(devInput(SCOPE, 'make it blue', 'dev-1'))
    expect((await ask(phone, crypto.randomUUID(), 'draftReload')).ok).toBe(false)
    expect(ctx.mmtDrafts.list()).toEqual([])
    expect(rawDrafts(ctx)).toEqual([])
    expect(phone.received.slice(mark).some(draftState(DraftStatus.CREATED))).toBe(false)
    expect(errorsOf(phone).map((e) => e.clientMsgId)).toEqual(['dev-bmp'])
    phone.close()
  }, 120_000)

  it('a draft request that throws is still answered with its DraftActionResult (H2)', async () => {
    host = await bootDev()
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const phone = await phoneOn(host, 'dev-phone', APP_ID)
    vi.spyOn(ownerOf(ctx.mmtDrafts, 'discard'), 'discard').mockRejectedValue(
      new Error('disk on fire'),
    )

    expect(await ask(phone, draft.draftId, 'draftDiscard')).toEqual({
      ok: false,
      error: 'disk on fire',
    })
    expect(errorsOf(phone)).toEqual([])
    phone.close()
  }, 120_000)

  it('a drafts plane that mounts after a phone connected replays its drafts to it (H3)', async () => {
    host = await bootDev(tempHome())
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const phone = await phoneOn(host, 'dev-phone', APP_ID)
    const row = [...ctx.loader.entries()].find((entry) => entry.options.id === 'mmt-drafts')
    if (row?.fiber === undefined) throw new Error('mmt-drafts has no fiber')

    const mark = phone.received.length
    await row.fiber.restart()
    const replayed = await phone.wait(
      after(phone, mark, draftState(DraftStatus.CREATED)),
      'CREATED when the plane mounts',
    )
    expect(draftIdOf(replayed)).toBe(draft.draftId)
    // The boot scan brought the preview back before the plane was offered.
    expect(
      replayed.msg.payload.case === 'draftStateChanged' &&
        replayed.msg.payload.value.draft?.previewable,
    ).toBe(true)
    phone.close()
  }, 120_000)

  it('a new-app draft whose id is installed is not listed a second time (H7)', async () => {
    host = await bootDev()
    const ctx = host.ctx
    // The same app twice: a checkout to install, and the new-app draft's copy.
    const source = checkout(temps)
    const manifest = path.join(source, 'package.json')
    fs.writeFileSync(
      manifest,
      fs
        .readFileSync(manifest, 'utf8')
        .replace('"id": "test-app"', '"id": "fresh-app"')
        .replace('"name": "@moumantai-apps/test-app"', '"name": "@moumantai-apps/fresh-app"'),
      'utf8',
    )
    const draft = await ctx.mmtDrafts.create('home')
    fs.cpSync(source, ctx.mmtDrafts.dir(draft.draftId), {
      recursive: true,
      filter: (file) => path.basename(file) !== 'node_modules',
    })
    expect(await ctx.mmtDrafts.reload(draft.draftId)).toEqual({ ok: true })
    const phone = await phoneOn(host, 'dev-phone', 'home')
    phone.send({
      payload: { case: 'previewOptIn', value: { draftId: draft.draftId, optIn: true } },
    })
    const entriesOf = (r: Received) =>
      r.msg.payload.case === 'appList'
        ? r.msg.payload.value.apps.filter((app) => app.appId === 'fresh-app')
        : []
    await phone.wait((r) => entriesOf(r).length === 1, 'the DRAFT entry')

    // The promote window: the app is installed while the draft still exists.
    const mark = phone.received.length
    await ctx.mmtInstaller.install(source, { approve: true })
    const listed = await phone.wait(
      after(phone, mark, (r) => entriesOf(r).some((app) => app.variant !== AppVariant.DRAFT)),
      'the installed entry',
    )
    expect(entriesOf(listed)).toHaveLength(1)
    phone.close()
  }, 120_000)
})
