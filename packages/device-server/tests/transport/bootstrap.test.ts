/**
 * T5.1/T5.7/T5.8 — the bootstrap contract, over a real socket (rewritten v1
 * `bootstrap-nav-intent`, `reconnect-bootstrap`, `device-focus-write`,
 * `device-tracking`).
 *
 * The ORDER is the contract under test. A renderer builds its pagers from the
 * rosters and then fills them, so `AppListMsg` and `FaceListMsg` have to arrive
 * before the `FaceUpdateMsg` that belongs in them — a face payload for a face
 * the client has never heard of is dropped, and the screen stays empty with no
 * error anywhere.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { DeviceClass, SizeClass } from '@moumantai/protocol/generated/moumantai/v1'
import type { ServerMessage } from '@moumantai/protocol/generated/moumantai/v1'
import type { TestHost } from '@moumantai/test-support'
import { waitFor } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import {
  APP_ID,
  ADD_BUTTON,
  NOTE_INPUT,
  bootWithApp,
  cleanupFixtures,
  connect,
  hello,
  ofCase,
  watchHello,
  type Client,
} from './support.ts'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
  cleanupFixtures()
})

/** Every `faceUpdate` for one app/face, newest last. */
function faceUpdates(client: Client, appId: string, faceId?: string) {
  return client.received
    .filter((r) => r.case === 'faceUpdate')
    .map((r) => (r.msg.payload.case === 'faceUpdate' ? r.msg.payload.value : undefined))
    .filter((v): v is NonNullable<typeof v> => v !== undefined)
    .filter((v) => v.appId === appId && (faceId === undefined || v.faceId === faceId))
}

/** Component ids in one `faceUpdate`. */
function componentIds(value: { components: { id: string }[] }): string[] {
  return value.components.map((c) => c.id)
}

/** The `faceList` frames, in order. */
function faceLists(client: Client): Array<{ appId: string; faces: string[] }> {
  return client.received
    .filter((r) => r.case === 'faceList')
    .map((r) => (r.msg.payload.case === 'faceList' ? r.msg.payload.value : undefined))
    .filter((v): v is NonNullable<typeof v> => v !== undefined)
    .map((v) => ({ appId: v.appId, faces: v.faces.map((f) => f.faceId) }))
}

/** Wait until a device's faces for `appId` have all landed. */
async function waitForApp(client: Client, appId: string, count: number): Promise<void> {
  await waitFor(() => faceUpdates(client, appId).length >= count, 15_000)
}

describe('bootstrap over the socket', () => {
  it('a fresh device gets catalog → home roster → home faces → chat, in that order', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    const order = client.order()
    expect(order[0]).toBe('helloOk')
    expect(order[1]).toBe('appList')
    // Presence first: `indexOf` is -1 for a missing frame, and -1 < anything.
    expect(order).toEqual(expect.arrayContaining(['faceList', 'faceUpdate', 'projectionSnapshot']))
    // The roster precedes its payloads: a `faceUpdate` for an unknown face is
    // dropped by every renderer.
    expect(order.indexOf('faceList')).toBeLessThan(order.indexOf('faceUpdate'))
    expect(order.indexOf('faceUpdate')).toBeLessThan(order.indexOf('projectionSnapshot'))

    // The catalog carries the installed app with its stamp.
    const list = client.received.find(ofCase('appList'))
    if (list?.msg.payload.case !== 'appList') throw new Error('no appList')
    expect(list.msg.payload.value.apps.map((a) => a.appId)).toEqual(['home', APP_ID])
    expect(list.msg.payload.value.stamp?.revision).toBe(1n)

    // Home's launcher is what the device lands on with no persisted focus.
    expect(faceLists(client)[0]).toEqual({ appId: 'home', faces: ['main'] })
    expect(faceUpdates(client, 'home')).toHaveLength(1)
    client.close()
  }, 120_000)

  it('a hello naming an app bootstraps that app too, with its roster first', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1', { currentAppId: APP_ID }))
    await waitForApp(client, APP_ID, 2)

    const rosters = faceLists(client)
    // The current scope's roster leads; Home's follows, because the launcher
    // tile row is visible from every scope but is not what the user is on.
    expect(rosters[0]).toEqual({ appId: APP_ID, faces: ['notes-list', 'notes-summary'] })
    expect(rosters.map((r) => r.appId)).toContain('home')
    expect(
      faceUpdates(client, APP_ID)
        .map((v) => v.faceId)
        .sort(),
    ).toEqual(['notes-list', 'notes-summary'])
    // The scope gate is on the frame, so a client can route it.
    expect(faceUpdates(client, APP_ID)[0]?.scope).toBe(`app:${APP_ID}`)
    client.close()
  }, 120_000)

  it('an unknown `currentAppId` is skipped rather than fatal, and `home` is not bootstrapped twice', async () => {
    const booted = await bootWithApp()
    host = booted.host

    const ghost = await connect(host.port, hello('phone-1', { currentAppId: 'not-installed' }))
    await ghost.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    expect(faceUpdates(ghost, 'home')).toHaveLength(1)
    expect(faceUpdates(ghost, 'not-installed')).toHaveLength(0)
    ghost.close()

    const explicitHome = await connect(host.port, hello('phone-2', { currentAppId: 'home' }))
    await explicitHome.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    // `currentAppId: 'home'` must behave exactly like omitting it.
    expect(faceLists(explicitHome).filter((r) => r.appId === 'home')).toHaveLength(1)
    expect(faceUpdates(explicitHome, 'home')).toHaveLength(1)
    explicitHome.close()
  }, 120_000)

  it('viewing switches the scope, persists the focus, and pushes that app', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    client.send({
      payload: { case: 'viewing', value: { scope: `app:${APP_ID}`, faceId: 'notes-list' } },
    })
    await waitForApp(client, APP_ID, 2)

    // Server-SSOT: the focus is persisted, so the next connect recovers it
    // without the client remembering anything.
    await waitFor(
      () => host!.ctx.mmtDevices.get('phone-1')?.lastActiveScope === `app:${APP_ID}`,
      10_000,
    )
    expect(host.ctx.mmtDevices.get('phone-1')?.lastActiveFace).toBe('notes-list')
    client.close()
  }, 120_000)

  it('a reconnect bootstraps the persisted scope even with no nav intent', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const first = await connect(host.port, hello('phone-1'))
    await first.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    first.send({ payload: { case: 'viewing', value: { scope: `app:${APP_ID}` } } })
    await waitFor(
      () => host!.ctx.mmtDevices.get('phone-1')?.lastActiveScope === `app:${APP_ID}`,
      10_000,
    )
    first.close()
    await first.closed

    const second = await connect(host.port, hello('phone-1'))
    await waitForApp(second, APP_ID, 2)

    expect(faceLists(second)[0]?.appId).toBe(APP_ID)
    second.close()
  }, 120_000)

  it('each device gets the variant and the component set its class can render', async () => {
    const booted = await bootWithApp()
    host = booted.host

    const phone = await connect(host.port, hello('phone-1', { currentAppId: APP_ID }))
    await waitForApp(phone, APP_ID, 2)
    const glass = await connect(host.port, {
      payload: {
        case: 'hello',
        value: { deviceClass: DeviceClass.GLASS, deviceId: 'glass-1', currentAppId: APP_ID },
      },
    })
    await waitForApp(glass, APP_ID, 2)

    const phoneFace = faceUpdates(phone, APP_ID, 'notes-list').at(-1)!
    const glassFace = faceUpdates(glass, APP_ID, 'notes-list').at(-1)!

    // Same resolution, different component sets: the filter runs at fan-out,
    // so the resolver never ran twice.
    expect(componentIds(phoneFace)).toContain(ADD_BUTTON)
    expect(componentIds(phoneFace)).toContain(NOTE_INPUT)
    // Glass keeps HUD-safe layout/actions (`Scaffold`, `Button`, `Text`) and
    // drops keyboard-only inputs (`TextField`) rather than sending them silently.
    expect(componentIds(glassFace)).toContain('root')
    expect(componentIds(glassFace)).toContain('count_label')
    expect(componentIds(glassFace)).toContain(ADD_BUTTON)
    expect(componentIds(glassFace)).not.toContain(NOTE_INPUT)
    expect(phoneFace.data).toEqual(glassFace.data)

    phone.close()
    glass.close()
  }, 120_000)

  it('a watch gets the COMPACT variant selected for it', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const watch = await connect(host.port, watchHello('watch-1'))
    await watch.wait(ofCase('faceUpdate'), 'home face')

    // The size class is a DECISION the shell makes from the declared width and
    // then applies to every face on the way out, so it is read back off the
    // connection rather than re-derived here from the same literal.
    expect(host.ctx.mmtDeviceServer.sizeClassOf('watch-1')).toBe(SizeClass.COMPACT)
    expect(faceUpdates(watch, 'home')).toHaveLength(1)

    // And a phone on the same host lands on the other side of the boundary,
    // which is what makes the previous line about width and not about defaults.
    const phone = await connect(host.port, hello('phone-1'))
    await phone.wait(ofCase('faceUpdate'), 'home face')
    expect(host.ctx.mmtDeviceServer.sizeClassOf('phone-1')).toBe(SizeClass.EXPANDED)
    expect(host.ctx.mmtDeviceServer.sizeClassOf('never-connected')).toBeUndefined()
    phone.close()
    expect(host.ctx.mmtDevices.get('watch-1')?.cachedProfile).toEqual({
      deviceClass: DeviceClass.WATCH,
      width: 192,
      height: 192,
      shape: 2,
    })
    watch.close()
  }, 120_000)

  it('a face re-resolution reaches only the devices viewing that scope', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const onApp = await connect(host.port, hello('phone-1', { currentAppId: APP_ID }))
    await waitForApp(onApp, APP_ID, 2)
    const onHome = await connect(host.port, hello('phone-2'))
    await onHome.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    const before = faceUpdates(onApp, APP_ID).length
    host.ctx.mmtFaces.invalidate(APP_ID)
    await waitFor(() => faceUpdates(onApp, APP_ID).length > before, 10_000)

    // The device on Home is not viewing that scope, so it saw nothing.
    expect(faceUpdates(onHome, APP_ID)).toHaveLength(0)
    onApp.close()
    onHome.close()
  }, 120_000)

  it('a catalog change is re-broadcast to every connection, with a fresh revision', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('appList'), 'appList')

    host.ctx.emit('moumantai/catalog/changed', { reason: 'state' })
    await waitFor(() => client.received.filter(ofCase('appList')).length >= 2, 10_000)

    const revisions = client.received
      .filter(ofCase('appList'))
      .map((r) =>
        r.msg.payload.case === 'appList' ? r.msg.payload.value.stamp?.revision : undefined,
      )
    // Monotonic: a client drops a revision it has already applied.
    expect(revisions).toEqual([1n, 2n])
    client.close()
  }, 120_000)

  it('a navigate request reaches exactly the device it names', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const target = await connect(host.port, hello('phone-1'))
    await target.wait(ofCase('projectionSnapshot'), 'chat snapshot')
    const other = await connect(host.port, hello('phone-2'))
    await other.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    // What Home's launcher tap emits; the mini-app plane never names a socket.
    host.ctx.emit('moumantai/navigate/requested', { deviceId: 'phone-1', appId: APP_ID })
    const nav = await target.wait(ofCase('navigate'), 'navigate')
    if (nav.msg.payload.case !== 'navigate') throw new Error('wrong case')
    expect(nav.msg.payload.value.appId).toBe(APP_ID)

    // The navigate also moves the scope, so the app's faces follow.
    await waitForApp(target, APP_ID, 2)
    expect(other.received.filter(ofCase('navigate'))).toHaveLength(0)
    target.close()
    other.close()
  }, 120_000)
})

describe('teardown', () => {
  it('dispose closes every socket and leaves nothing listening', async () => {
    const booted = await bootWithApp()
    host = booted.host
    const port = host.port
    const client = await connect(host.port, hello('phone-1'))
    await client.wait(ofCase('projectionSnapshot'), 'chat snapshot')

    await host.dispose()
    host = undefined

    // Quiescent: the socket got a close frame (not a destroyed TCP stream),
    // and the listener is gone.
    expect(await client.closed).toBe(1001)
    await expect(connect(port)).rejects.toThrow(/ECONNREFUSED|ECONNRESET|socket hang up/)
  }, 120_000)
})

/** Keeps the unused-import checker honest about the type-only re-export. */
export type { ServerMessage }
