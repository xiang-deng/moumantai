/**
 * `device prune --json` follows the rule the other destructive verbs follow:
 * `--json` is an output flag, never an authorisation. Without `--yes` it prints
 * the preview with `confirmed: false` and deletes nothing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import { runCli, recordingIo, EXIT_OK } from '../src/index.ts'
import { deviceRecord, startFakeAdmin, type FakeAdmin } from './support/fake-admin.ts'

let admin: FakeAdmin | undefined

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

describe('device prune --json', () => {
  it('alone previews with confirmed: false and deletes nothing', async () => {
    admin = await startFakeAdmin({
      devices: [deviceRecord('a-0001', { paired: true }), deviceRecord('b-0002')],
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'prune', '--unpaired', '--json'], io)).toBe(EXIT_OK)
    const out = JSON.parse(io.text()) as {
      removed: number
      wouldRemove: number
      confirmed: boolean
    }
    expect(out).toMatchObject({ removed: 0, wouldRemove: 1, confirmed: false })
    expect(admin.seen.some((r) => r.url === '/admin/devices/prune')).toBe(false)
    expect(admin.state.devices).toHaveLength(2)
  })

  it('with --yes deletes and reports confirmed: true', async () => {
    admin = await startFakeAdmin({
      devices: [deviceRecord('a-0001', { paired: true }), deviceRecord('b-0002')],
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'prune', '--unpaired', '--yes', '--json'], io)).toBe(EXIT_OK)
    expect(JSON.parse(io.text())).toMatchObject({ removed: 1, confirmed: true })
    expect(admin.state.devices.map((d) => d.deviceId)).toEqual(['a-0001'])
  })
})
