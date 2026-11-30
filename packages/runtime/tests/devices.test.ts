/**
 * T5.3 — the device allowlist and the enrollment window (rewritten v1
 * `device-pairing` / `device-pairing-store`).
 *
 * The store runs on the REAL DSH storage stack (`dsh-storage`,
 * `dsh-storage-json`, `dsh-storage-domain`) over a temp `$DSH_HOME`, so the
 * assertions are about what survives a write, not about a fake map.
 *
 * The behaviour that earns most of these cases is reject-and-forget: outside an
 * enrollment window an unknown device must leave NO row, because the alternative
 * is a table that anything scanning the LAN can grow without bound.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as ControlStore from '../src/control-store.ts'
import MmtDevices, {
  DEFAULT_WINDOW_MINUTES,
  DEVICES_NAMESPACE,
  DeviceCodeAmbiguousError,
  DeviceUnknownError,
  DevicesSettingsSchema,
  MAX_WINDOW_MINUTES,
  deviceCode,
  matchDevice,
} from '../src/devices/index.ts'

interface Harness {
  ctx: Context
  devices: MmtDevices
  home: string
  dispose(): Promise<void>
}

let harness: Harness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

async function mount(): Promise<Harness> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-devices-'))
  const ctx = new Context()
  await ctx.plugin(Timer)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: path.join(home, 'storages') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(ControlStore)
  await ctx.plugin(MmtDevices)
  await ctx.fiber.await()
  return {
    ctx,
    devices: ctx.mmtDevices,
    home,
    async dispose() {
      await ctx.fiber.dispose()
      fs.rmSync(home, { recursive: true, force: true })
    },
  }
}

const PHONE = { deviceClass: 1, width: 390, height: 844, shape: 1 }

/**
 * Enrol a device the way an operator does: open the window, let the device
 * connect (which is what writes the `pending` row), approve it, close the
 * window. `approve` alone no longer creates a row, and that is the point of
 * `approve refuses a token nothing matches` below.
 */
async function enrol(devices: MmtDevices, deviceId: string, name?: string, at = Date.now()) {
  await devices.openWindow(5, at)
  await devices.gate({ deviceId, profile: PHONE }, true, at)
  const row = await devices.approve(deviceId, name)
  await devices.closeWindow()
  return row
}

describe('device code', () => {
  it('is the last four characters of the id, uppercased', () => {
    expect(deviceCode('9c0b3e57-1234-4cba-bb38-afdc0c7e0a1f')).toBe('0A1F')
  })

  it('prefers a full-id match over a code collision', () => {
    const ids = ['aaaa-0a1f', 'bbbb-0a1f']
    expect(matchDevice(ids, 'aaaa-0a1f')).toEqual(['aaaa-0a1f'])
    expect(matchDevice(ids, '0a1f')).toEqual(['aaaa-0a1f', 'bbbb-0a1f'])
    expect(matchDevice(ids, 'ZZZZ')).toEqual([])
  })
})

describe('the connection gate', () => {
  it('window CLOSED: an unknown device is rejected AND not recorded', async () => {
    harness = await mount()
    const verdict = await harness.devices.gate({ deviceId: 'dev-1', profile: PHONE }, true)

    expect(verdict).toBe('rejected')
    // Reject-AND-FORGET: the whole point. A row here would be a write
    // amplifier for anything probing the port.
    expect(harness.devices.list()).toEqual([])
  })

  it('window OPEN: an unknown device is recorded as pending, with its profile', async () => {
    harness = await mount()
    await harness.devices.openWindow(5)

    expect(await harness.devices.gate({ deviceId: 'dev-1', profile: PHONE }, true)).toBe('pending')
    const row = harness.devices.get('dev-1')
    expect(row?.state).toBe('pending')
    expect(row?.cachedProfile).toEqual(PHONE)
    expect(row?.firstSeenAt).toBeGreaterThan(0)
  })

  it('approve → the next connect is approved, and first-seen is preserved', async () => {
    harness = await mount()
    await harness.devices.openWindow(5)
    await harness.devices.gate({ deviceId: 'dev-1', profile: PHONE }, true)
    const firstSeenAt = harness.devices.get('dev-1')!.firstSeenAt

    await harness.devices.approve('dev-1', 'kitchen tablet')
    await harness.devices.closeWindow()

    // Approval outlives the window: that is what makes the window a one-time
    // enrollment and not a permanent hole.
    expect(await harness.devices.gate({ deviceId: 'dev-1', profile: PHONE }, true)).toBe('approved')
    const row = harness.devices.get('dev-1')!
    expect(row.state).toBe('approved')
    expect(row.label).toBe('kitchen tablet')
    expect(row.firstSeenAt).toBe(firstSeenAt)
  })

  it('revoke → rejected but still listed; forget → the row is gone', async () => {
    harness = await mount()
    await enrol(harness.devices, 'dev-1')

    await harness.devices.revoke('dev-1')
    expect(await harness.devices.gate({ deviceId: 'dev-1', profile: PHONE }, true)).toBe('rejected')
    // Revoked, not forgotten: the label and the focus survive a re-approval.
    expect(harness.devices.get('dev-1')?.state).toBe('revoked')

    // A revoked device does NOT come back as pending during a window — that is
    // an operator decision, not a stale flag.
    await harness.devices.openWindow(5)
    expect(await harness.devices.gate({ deviceId: 'dev-1', profile: PHONE }, true)).toBe('rejected')

    expect(await harness.devices.forget('dev-1')).toBe(true)
    expect(harness.devices.get('dev-1')).toBeUndefined()
  })

  it('pairing off: every device is admitted and recorded as approved', async () => {
    harness = await mount()

    expect(await harness.devices.gate({ deviceId: 'dev-1', profile: PHONE }, false)).toBe(
      'approved',
    )
    // Recorded as approved, so turning pairing back ON does not lock out the
    // devices already in use.
    expect(harness.devices.get('dev-1')?.state).toBe('approved')
  })

  it('an approved device that reconnects refreshes last-seen and its profile', async () => {
    harness = await mount()
    await enrol(harness.devices, 'dev-1')
    const before = harness.devices.get('dev-1')!.lastSeenAt

    const watch = { deviceClass: 2, width: 192, height: 192, shape: 2 }
    await harness.devices.gate({ deviceId: 'dev-1', profile: watch }, true, before + 5_000)

    const row = harness.devices.get('dev-1')!
    expect(row.lastSeenAt).toBe(before + 5_000)
    expect(row.cachedProfile).toEqual(watch)
  })
})

describe('the enrollment window', () => {
  it('opens for N minutes and expires on its own', async () => {
    harness = await mount()
    const at = Date.now()
    const until = await harness.devices.openWindow(5, at)

    expect(until?.toISOString()).toBe(new Date(at + 5 * 60_000).toISOString())
    expect(harness.devices.windowUntil(at + 60_000)).not.toBeNull()
    // Expiry is read, never swept: no timer to leak, no clock to trust.
    expect(harness.devices.windowUntil(at + 6 * 60_000)).toBeNull()
    expect(
      await harness.devices.gate({ deviceId: 'late', profile: PHONE }, true, at + 6 * 60_000),
    ).toBe('rejected')
  })

  it('clamps the window to a day, and treats NaN/Infinity as "close it" (R4 m8)', async () => {
    harness = await mount()
    const at = Date.now()

    // An enrollment window is the one interval in which anything on the LAN can
    // write a row here, so `--minutes 999999` is not a preference.
    const capped = await harness.devices.openWindow(10 * 24 * 60, at)
    expect(capped?.toISOString()).toBe(new Date(at + 1_440 * 60_000).toISOString())

    // A hand-rolled parser hands `Number('abc')` straight through; storing it
    // used to write an `Invalid Date` that `windowUntil` then read as closed.
    expect(await harness.devices.openWindow(Number.NaN, at)).toBeNull()
    expect(harness.devices.windowUntil(at)).toBeNull()
    expect(await harness.devices.openWindow(Number.POSITIVE_INFINITY, at)).toBeNull()
    expect(harness.devices.windowUntil(at)).toBeNull()

    // Rounded up to the floor, not silently discarded.
    const tiny = await harness.devices.openWindow(0.2, at)
    expect(tiny?.toISOString()).toBe(new Date(at + 60_000).toISOString())
  })

  it('`{ minutes: 0 }` closes it', async () => {
    harness = await mount()
    await harness.devices.openWindow(5)

    expect(await harness.devices.openWindow(0)).toBeNull()
    expect(harness.devices.windowUntil()).toBeNull()
  })
})

describe('operator commands', () => {
  it('approves by four-character code', async () => {
    harness = await mount()
    await harness.devices.openWindow(5)
    await harness.devices.gate({ deviceId: 'dev-9c0b', profile: PHONE }, true)

    const row = await harness.devices.approve('9C0B')
    expect(row.deviceId).toBe('dev-9c0b')
    expect(row.state).toBe('approved')
  })

  it('refuses an ambiguous code instead of guessing which device to admit', async () => {
    harness = await mount()
    await harness.devices.openWindow(5)
    await harness.devices.gate({ deviceId: 'aaaa-0a1f', profile: PHONE }, true)
    await harness.devices.gate({ deviceId: 'bbbb-0a1f', profile: PHONE }, true)

    await expect(harness.devices.approve('0A1F')).rejects.toBeInstanceOf(DeviceCodeAmbiguousError)
    await expect(harness.devices.forget('0A1F')).rejects.toBeInstanceOf(DeviceCodeAmbiguousError)
    // Neither device was touched.
    expect(harness.devices.list().map((d) => d.state)).toEqual(['pending', 'pending'])
  })

  it('approve refuses a token nothing matches, and writes no row (R4 M3)', async () => {
    harness = await mount()

    // A typo used to become a permanent allowlist entry for a device that does
    // not exist: `approve` fell back to treating the token as a device id.
    // `revoke`, `rename` and `forget` all refuse an unmatched token, and so
    // must this one -- the enrollment window is the only way an unheard-of
    // device gets a row.
    await expect(harness.devices.approve('AB1')).rejects.toBeInstanceOf(DeviceUnknownError)
    await expect(harness.devices.approve('watch-of-mine', 'watch')).rejects.toBeInstanceOf(
      DeviceUnknownError,
    )
    expect(harness.devices.list()).toEqual([])
    expect(harness.devices.get('watch-of-mine')).toBeUndefined()

    // And the device is still refused, because nothing was written.
    expect(await harness.devices.gate({ deviceId: 'watch-of-mine', profile: PHONE }, true)).toBe(
      'rejected',
    )
  })

  it('renames, and reports an unknown token rather than inventing a row', async () => {
    harness = await mount()
    await enrol(harness.devices, 'dev-1')

    expect((await harness.devices.rename('dev-1', 'hallway')).label).toBe('hallway')
    await expect(harness.devices.rename('nope', 'x')).rejects.toBeInstanceOf(DeviceUnknownError)
    expect(await harness.devices.forget('nope')).toBe(false)
  })

  it('prunes stale pending and revoked rows, never approved ones', async () => {
    harness = await mount()
    const now = Date.now()
    const old = now - 40 * 24 * 60 * 60 * 1000
    await harness.devices.openWindow(5)
    await harness.devices.gate({ deviceId: 'stale-pending', profile: PHONE }, true, old)
    await harness.devices.gate({ deviceId: 'fresh-pending', profile: PHONE }, true, now)
    await harness.devices.gate({ deviceId: 'old-approved', profile: PHONE }, true, old)
    await harness.devices.approve('old-approved')

    expect(await harness.devices.prune({ olderThanDays: 30 }, now)).toBe(1)
    // A watch that spent a month in a drawer must not need re-approval.
    expect(
      harness.devices
        .list()
        .map((d) => d.deviceId)
        .sort(),
    ).toEqual(['fresh-pending', 'old-approved'])
  })

  it('records what a device is looking at, for the next bootstrap', async () => {
    harness = await mount()
    await enrol(harness.devices, 'dev-1')

    await harness.devices.noteFocus('dev-1', { scope: 'app:spend-tracker', faceId: 'today' })
    expect(harness.devices.get('dev-1')?.lastActiveScope).toBe('app:spend-tracker')
    expect(harness.devices.get('dev-1')?.lastActiveFace).toBe('today')

    // An unknown device is not created by a focus write: only the gate creates
    // rows, and only when it is allowed to.
    await harness.devices.noteFocus('ghost', { scope: 'home' })
    expect(harness.devices.get('ghost')).toBeUndefined()
  })
})

describe('prune selectors', () => {
  it('--unpaired drops every un-approved row regardless of age', async () => {
    harness = await mount()
    const now = Date.now()
    await harness.devices.openWindow(5, now)
    await harness.devices.gate({ deviceId: 'fresh-pending', profile: PHONE }, true, now)
    await harness.devices.gate({ deviceId: 'keeper', profile: PHONE }, true, now)
    await harness.devices.approve('keeper')
    await harness.devices.gate({ deviceId: 'gone', profile: PHONE }, true, now)
    await harness.devices.approve('gone')
    await harness.devices.revoke('gone')

    expect(await harness.devices.prune({ unpaired: true }, now)).toBe(2)
    expect(harness.devices.list().map((d) => d.deviceId)).toEqual(['keeper'])
  })

  it('--all is the only selector that takes approved rows', async () => {
    harness = await mount()
    const now = Date.now()
    await enrol(harness.devices, 'keeper', undefined, now)

    // Age never takes an approved device: a watch in a drawer must not silently
    // need re-approval.
    expect(await harness.devices.prune({ olderThanDays: 1 }, now + 90 * 86_400_000)).toBe(0)
    expect(await harness.devices.prune({ unpaired: true }, now)).toBe(0)
    // The wipe is the thing the operator has to ask for by name.
    expect(await harness.devices.prune({ all: true }, now)).toBe(1)
    expect(harness.devices.list()).toEqual([])
  })

  it('an empty selector is housekeeping: aged-out, non-approved rows only', async () => {
    harness = await mount()
    const now = Date.now()
    const old = now - 40 * 86_400_000
    await harness.devices.openWindow(5, old)
    await harness.devices.gate({ deviceId: 'stale', profile: PHONE }, true, old)
    // A second window: the first one expired forty days ago, and a device that
    // arrives outside one leaves no row at all.
    await harness.devices.openWindow(5, now)
    await harness.devices.gate({ deviceId: 'fresh', profile: PHONE }, true, now)

    expect(await harness.devices.prune({}, now)).toBe(1)
    expect(harness.devices.list().map((d) => d.deviceId)).toEqual(['fresh'])
  })
})

describe('the moumantai-devices settings namespace', () => {
  it('defaults the enrollment window to v1 and caps it at a day', () => {
    // The schema is what `settings.yaml` is validated against and what a
    // configuration surface renders, so its default is the one an operator sees
    // beside the key -- and it has to be the same 5 minutes the store falls back
    // to when no settings provider is mounted at all.
    expect(DevicesSettingsSchema(null)).toEqual({ defaultWindowMinutes: DEFAULT_WINDOW_MINUTES })
    expect(DEFAULT_WINDOW_MINUTES).toBe(5)
    expect(() => DevicesSettingsSchema({ defaultWindowMinutes: MAX_WINDOW_MINUTES + 1 })).toThrow()
    expect(DEVICES_NAMESPACE).toBe('mmt-devices')
  })

  it('falls back to the shipped default when no settings provider is mounted', async () => {
    // The store is the mini-app plane's persistence and its unit harness is a
    // bare Context: a hard `inject` on a DSH service would make it unmountable
    // here for the sake of one default, so the registration is optional and
    // this is the branch that proves the fallback is real rather than a crash.
    harness = await mount()
    expect(harness.devices.defaultWindowMinutes).toBe(DEFAULT_WINDOW_MINUTES)
  })
})
