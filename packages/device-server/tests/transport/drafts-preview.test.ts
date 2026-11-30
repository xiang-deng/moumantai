/**
 * Draft previews over real sockets (drafts step 9).
 *
 * A preview is one more activator row keyed `draft.<draftId>`; the shell's only
 * part is to pick, per connection, which instance serves the app it views. So
 * what is asserted here is that choice as a device sees it: only the socket
 * that opted in gets `variant = DRAFT` faces, its taps write the draft's shadow
 * database while the other socket's taps write the live one, and opting out
 * brings the live faces back. The installed app is a COPY of the fixture in a
 * temp checkout, so the dev watcher `MOUMANTAI_DEV=1` also turns on never
 * touches repo files.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { AppVariant, UiActionStatus } from '@moumantai/protocol/generated/moumantai/v1'
import type { TestHost } from '@moumantai/test-support'
import { instanceKey } from '@moumantai/drafts'
import { bootWithApp, cleanupFixtures, connect, hello, ofCase } from './support.ts'
import {
  ADD_BUTTON,
  APP_ID,
  SCOPE,
  actionResult,
  actionResultFor,
  after,
  bootDev,
  checkout,
  faceOf,
  optIn,
  phoneOn,
  sawDraftFace,
  tapAdd,
  tapResultFor,
  total,
} from './drafts-support.ts'

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  await host?.dispose()
  host = undefined
  cleanupFixtures()
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('draft previews on the socket', () => {
  it('serves the preview only to the socket that opted in, and taps it on the shadow', async () => {
    host = await bootDev()
    const ctx = host.ctx
    await ctx.mmtInstaller.install(checkout(temps), { approve: true })
    const draft = await ctx.mmtDrafts.create(SCOPE)
    const key = instanceKey(draft.draftId)

    const previewer = await phoneOn(host, 'dev-preview', APP_ID)
    const other = await phoneOn(host, 'dev-live', APP_ID)

    previewer.send(optIn(draft.draftId, true))
    expect(
      actionResult(await previewer.wait(actionResultFor(draft.draftId), 'opt-in ack')),
    ).toEqual({ ok: true, error: undefined })
    await previewer.wait(faceOf('notes-list', AppVariant.DRAFT), 'draft face')

    // The previewer's tap runs on the draft instance: shadow written, live not.
    previewer.send(tapAdd('tap-preview', APP_ID, ADD_BUTTON))
    const previewTap = await previewer.wait(tapResultFor('tap-preview'), 'preview tap result')
    expect(previewTap.msg.payload.value).toMatchObject({ status: UiActionStatus.OK })
    expect(await total(ctx, key)).toBe(1)
    expect(await total(ctx, APP_ID)).toBe(0)

    // The other socket's tap runs on the live app.
    other.send(tapAdd('tap-live', APP_ID, ADD_BUTTON))
    const liveTap = await other.wait(tapResultFor('tap-live'), 'live tap result')
    expect(liveTap.msg.payload.value).toMatchObject({ status: UiActionStatus.OK })
    expect(await total(ctx, APP_ID)).toBe(1)
    expect(await total(ctx, key)).toBe(1)
    expect(sawDraftFace(other)).toBe(false)

    // Opting out restores the live faces.
    const mark = previewer.received.length
    previewer.send(optIn(draft.draftId, false))
    expect(
      actionResult(
        await previewer.wait(after(previewer, mark, actionResultFor(draft.draftId)), 'opt-out ack'),
      ).ok,
    ).toBe(true)
    await previewer.wait(after(previewer, mark, faceOf('notes-list', undefined)), 'live face')
    previewer.close()
    other.close()
  }, 180_000)

  it('answers draft requests with ok:false when the drafts plane is not mounted', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('dev-off', { currentAppId: APP_ID }))
    await client.wait(ofCase('projectionSnapshot'), 'bootstrap')
    const draftId = '00000000-0000-0000-0000-000000000000'
    client.send(optIn(draftId, true))
    expect(actionResult(await client.wait(actionResultFor(draftId), 'refusal')).ok).toBe(false)
    client.close()
  }, 120_000)
})
