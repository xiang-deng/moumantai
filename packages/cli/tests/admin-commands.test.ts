/**
 * The admin-backed commands, against a real HTTP server that speaks contract §3.
 *
 * Each case checks BOTH halves: what the user saw, and what the host was asked
 * to do. A command that prints "Paired" without having sent the approve is the
 * failure this suite is here to catch.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import { runCli, recordingIo, EXIT_OK, EXIT_ERROR, EXIT_UNAVAILABLE } from '../src/index.ts'
import { appRecord, deviceRecord, startFakeAdmin, type FakeAdmin } from './support/fake-admin.ts'

let admin: FakeAdmin | undefined

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

describe('app commands over the admin API', () => {
  it('lists installed apps and names the staged ones', async () => {
    admin = await startFakeAdmin({
      apps: [
        appRecord('notes'),
        appRecord('weather', {
          state: 'staged',
          requestedCapabilities: ['http'],
          grantedCapabilities: [],
        }),
      ],
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'list'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('notes')
    expect(io.text()).toContain('weather')
    expect(io.text()).toContain('moumantai app approve weather')
    // Every /admin/* call carried the bearer token from admin.json.
    expect(admin.seen.every((r) => r.authorized)).toBe(true)
  })

  it('installs from a local path as a link and reports the staged capabilities', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const source = path.join(home, 'src', 'spend-tracker')
    mkdirSync(source, { recursive: true })
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: path.join(home, 'src') })

    expect(await runCli(['app', 'link', 'spend-tracker'], io)).toBe(EXIT_OK)

    const post = admin.seen.find((r) => r.method === 'POST' && r.url === '/admin/apps')
    expect(post?.body).toEqual({ src: source, approve: false, link: true })
    expect(io.text()).toContain('Installed "spend-tracker"')
    expect(io.text()).toContain('moumantai app approve spend-tracker')
    expect(admin.state.apps.map((a) => a.appId)).toEqual(['spend-tracker'])
  })

  it('approve, update, show and uninstall reach their routes', async () => {
    admin = await startFakeAdmin({
      apps: [appRecord('notes', { requestedCapabilities: ['http'], state: 'staged' })],
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'approve', 'notes'], io)).toBe(EXIT_OK)
    expect(admin.state.apps[0]?.grantedCapabilities).toEqual(['http'])

    expect(await runCli(['app', 'update', 'notes'], io)).toBe(EXIT_OK)
    expect(admin.state.apps[0]?.version).toBe('0.2.0')

    expect(await runCli(['app', 'show', 'notes', '--json'], io)).toBe(EXIT_OK)
    const shown = JSON.parse(io.stdout.at(-1) ?? '{}') as { app: { appId: string }; warm: boolean }
    expect(shown.app.appId).toBe('notes')
    expect(shown.warm).toBe(false)

    // Data is KEPT by default now (R4 m9): the destructive choice is `--purge`.
    expect(await runCli(['app', 'uninstall', 'notes'], io)).toBe(EXIT_OK)
    expect(admin.state.apps).toEqual([])
    expect(admin.seen.at(-1)?.url).toBe('/admin/apps/notes?purge=false')
    expect(io.text()).toContain('data kept')
  })

  it('uninstall keeps data unless --purge, and --purge says so on the wire', async () => {
    admin = await startFakeAdmin({ apps: [appRecord('notes')] })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'uninstall', 'notes', '--purge'], io)).toBe(EXIT_OK)
    expect(admin.seen.at(-1)?.url).toBe('/admin/apps/notes?purge=true')
    expect(io.text()).toContain('data removed')
  })

  it('update with no id updates every installed app', async () => {
    admin = await startFakeAdmin({ apps: [appRecord('notes'), appRecord('spend')] })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'update'], io)).toBe(EXIT_OK)
    expect(admin.state.apps.map((a) => a.version)).toEqual(['0.2.0', '0.2.0'])
    const updates = admin.seen.filter((r) => r.url.endsWith('/update')).map((r) => r.url)
    expect(updates).toEqual(['/admin/apps/notes/update', '/admin/apps/spend/update'])
  })

  it('shows needs-setup in the STATE column and footers the setup command', async () => {
    // `state` on the record is the durable lifecycle; `readiness` is what the
    // host computed from the credential store on this read. An app whose
    // record says `active` but whose declared secret is unset cannot start,
    // and the column has to say so.
    admin = await startFakeAdmin({
      apps: [
        appRecord('notes', { readiness: { state: 'active', missing: [] } }),
        appRecord('weather', {
          secrets: ['API_KEY'],
          readiness: {
            state: 'needs-setup',
            missing: [{ secret: 'API_KEY', ref: 'MOUMANTAI_WEATHER_API_KEY' }],
          },
        }),
      ],
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'list'], io)).toBe(EXIT_OK)

    const printed = io.text()
    expect(printed).toMatch(/weather\s+0\.1\.0\s+needs-setup/)
    expect(printed).toMatch(/notes\s+0\.1\.0\s+active/)
    expect(printed).toContain('1 app(s) need setup:')
    expect(printed).toContain('moumantai app setup weather   # needs MOUMANTAI_WEATHER_API_KEY')
  })

  it('app show lists the missing references and points at `app setup`', async () => {
    admin = await startFakeAdmin({
      apps: [
        appRecord('weather', {
          secrets: ['API_KEY', 'WEBHOOK'],
          grantedCapabilities: ['credentials'],
          requestedCapabilities: ['credentials'],
          readiness: {
            state: 'needs-setup',
            missing: [{ secret: 'WEBHOOK', ref: 'MOUMANTAI_WEATHER_WEBHOOK' }],
          },
        }),
      ],
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'show', 'weather'], io)).toBe(EXIT_OK)

    const printed = io.text()
    expect(printed).toContain('state:      needs-setup')
    expect(printed).toContain('secrets:    API_KEY, WEBHOOK')
    expect(printed).toContain('WEBHOOK → MOUMANTAI_WEATHER_WEBHOOK')
    expect(printed).toContain('moumantai app setup weather')
    // The one already set is NOT reported as missing.
    expect(printed).not.toContain('MOUMANTAI_WEATHER_API_KEY')
  })

  it('a host that reports no readiness at all still lists apps by their stored state', async () => {
    // Forward compatibility in the other direction: a CLI newer than the host.
    admin = await startFakeAdmin({ apps: [appRecord('notes', { state: 'active' })] })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'list'], io)).toBe(EXIT_OK)
    expect(io.text()).toMatch(/notes\s+0\.1\.0\s+active/)
    expect(io.text()).not.toContain('need setup')
  })

  it('surfaces the host error code when an app is unknown', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'show', 'ghost'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('APP_NOT_INSTALLED')
  })
})

describe('device commands over the admin API', () => {
  it('lists devices with their four-character codes and the window state', async () => {
    admin = await startFakeAdmin({
      devices: [
        deviceRecord('device-aa11', { paired: true, label: 'Kitchen' }),
        deviceRecord('device-bb22'),
      ],
      pairingWindow: { until: '2026-09-06T12:00:00.000Z' },
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'list'], io)).toBe(EXIT_OK)
    const text = io.text()
    expect(text).toContain('AA11')
    expect(text).toContain('BB22')
    expect(text).toContain('Kitchen')
    expect(text).toContain('1 pending')
    expect(text).toContain('Enrollment window open until 2026-09-06T12:00:00.000Z')
  })

  it('opens and closes the enrollment window', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'pair', '--minutes', '10'], io)).toBe(EXIT_OK)
    expect(admin.seen.at(-1)?.body).toEqual({ minutes: 10 })
    expect(admin.state.pairingWindow).not.toBeNull()
    expect(io.text()).toContain('Enrollment window open for 10 min')

    expect(await runCli(['device', 'pair', '--minutes', '0'], io)).toBe(EXIT_OK)
    expect(admin.state.pairingWindow).toBeNull()
    expect(io.text()).toContain('Enrollment window closed.')
  })

  it('approves by code, renames, revokes and forgets', async () => {
    admin = await startFakeAdmin({ devices: [deviceRecord('device-aa11')] })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'approve', 'aa11', '--name', 'Desk'], io)).toBe(EXIT_OK)
    expect(admin.state.devices[0]).toMatchObject({ paired: true, label: 'Desk' })

    expect(await runCli(['device', 'rename', 'device-aa11', '--name', 'Hall'], io)).toBe(EXIT_OK)
    expect(admin.state.devices[0]?.label).toBe('Hall')

    expect(await runCli(['device', 'revoke', 'AA11'], io)).toBe(EXIT_OK)
    expect(admin.state.devices[0]?.paired).toBe(false)

    expect(await runCli(['device', 'forget', 'AA11'], io)).toBe(EXIT_OK)
    expect(admin.state.devices).toEqual([])
  })

  it('explains an ambiguous code instead of guessing', async () => {
    admin = await startFakeAdmin({ devices: [deviceRecord('one-aa11'), deviceRecord('two-aa11')] })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'approve', 'aa11'], io)).toBe(EXIT_ERROR)
    const err = io.stderr.join('\n')
    expect(err).toContain('Ambiguous code "aa11"')
    expect(err).toContain('full device id')
    expect(admin.state.devices.every((d) => !d.paired)).toBe(true)
  })

  it('prunes unpaired rows', async () => {
    admin = await startFakeAdmin({
      devices: [
        deviceRecord('a-0001', { paired: true }),
        deviceRecord('b-0002'),
        deviceRecord('c-0003'),
      ],
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['device', 'prune', '--older-than-days', '30', '--yes'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('Pruned 2 device row(s).')
    expect(admin.state.devices.map((d) => d.deviceId)).toEqual(['a-0001'])
  })

  it('prune needs a selector, confirms before deleting, and honours "n"', async () => {
    admin = await startFakeAdmin({
      devices: [deviceRecord('a-0001', { paired: true }), deviceRecord('b-0002')],
    })
    const home = tempHome()
    admin.publish(home)

    // No selector: a bare `prune` used to silently mean "aged out", which is not
    // something a user typing a destructive verb should have to guess.
    const bare = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['device', 'prune'], bare)).toBe(EXIT_UNAVAILABLE)
    expect(bare.stderr.join('\n')).toContain('say what to prune')
    expect(admin.seen.some((r) => r.url === '/admin/devices/prune')).toBe(false)

    // Declining leaves the rows alone.
    const declined = recordingIo({ env: { DSH_HOME: home }, answers: ['n'] })
    expect(await runCli(['device', 'prune', '--unpaired'], declined)).toBe(EXIT_OK)
    expect(declined.text()).toContain('Aborted.')
    expect(admin.state.devices.map((d) => d.deviceId)).toEqual(['a-0001', 'b-0002'])

    // Accepting deletes exactly the rows the preview named.
    const accepted = recordingIo({ env: { DSH_HOME: home }, answers: ['y'] })
    expect(await runCli(['device', 'prune', '--unpaired'], accepted)).toBe(EXIT_OK)
    expect(accepted.text()).toContain('Delete 1 device row(s)')
    expect(accepted.text()).toContain('0002')
    expect(admin.state.devices.map((d) => d.deviceId)).toEqual(['a-0001'])
  })

  it('prune --all warns that it takes paired devices too', async () => {
    admin = await startFakeAdmin({
      devices: [deviceRecord('a-0001', { paired: true }), deviceRecord('b-0002')],
    })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: ['y'] })

    expect(await runCli(['device', 'prune', '--all'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('including 1 PAIRED')
    expect(admin.state.devices).toEqual([])
  })

  it('list hides revoked rows unless --all, and labels each state (v1 flags)', async () => {
    admin = await startFakeAdmin({
      devices: [
        deviceRecord('a-0001', { paired: true, label: 'kitchen' }),
        deviceRecord('b-0002'),
        deviceRecord('c-0003', { state: 'revoked' }),
      ],
    })
    const home = tempHome()
    admin.publish(home)

    const plain = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['device', 'list'], plain)).toBe(EXIT_OK)
    expect(plain.text()).toContain('PAIRED')
    expect(plain.text()).toContain('PENDING')
    expect(plain.text()).not.toContain('c-0003')
    expect(plain.text()).toContain('1 revoked row(s) hidden')

    const all = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['device', 'list', '--all'], all)).toBe(EXIT_OK)
    expect(all.text()).toContain('REVOKED')
    expect(all.text()).toContain('c-0003')
  })

  it('rejects a pairing window longer than a day, and a negative one cleanly', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)

    const long = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['device', 'pair', '--minutes', '99999'], long)).toBe(EXIT_UNAVAILABLE)
    expect(long.stderr.join('\n')).toContain('at most 1440')

    // `--minutes -5` is a parseArgs "ambiguous value"; the diagnosis has to be
    // one line about what to type, not three about its tokenizer.
    const dash = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['device', 'pair', '--minutes', '-5'], dash)).toBe(EXIT_UNAVAILABLE)
    expect(dash.stderr[0]).toBe(
      '--minutes needs its value attached when the value starts with a dash: --minutes=<value>',
    )

    const attached = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['device', 'pair', '--minutes=-5'], attached)).toBe(EXIT_UNAVAILABLE)
    expect(attached.stderr.join('\n')).toContain('--minutes must be >= 0')
    expect(admin.state.pairingWindow).toBeNull()
  })
})

describe('host commands', () => {
  it('config show, workspace path and healthz read the running host', async () => {
    admin = await startFakeAdmin(
      {
        config: {
          profile: 'moumantai',
          dshHome: '/var/dsh',
          devicePort: 3210,
          pairingRequired: false,
          version: '0.1.0',
        },
      },
      {
        // `config show` also lists the settings namespaces now (T7.10 / D1).
        // The layered output has its own suite (`config.test.ts`); this case is
        // still about the three host commands reading the RUNNING host, so the
        // route only has to exist.
        routes: (req, send) => {
          if (req.url.pathname !== '/admin/settings') return false
          send(200, { namespaces: [] })
          return true
        },
      },
    )
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['config', 'show'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('device port:     3210')
    expect(io.text()).toContain('pairing:         open')

    const io2 = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['workspace', 'path', '--json'], io2)).toBe(EXIT_OK)
    expect(JSON.parse(io2.text()) as { dshHome: string; source: string }).toEqual({
      dshHome: '/var/dsh',
      moumantaiHome: '/var/dsh/moumantai',
      profile: 'moumantai',
      source: 'host',
    })

    const io3 = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['healthz'], io3)).toBe(EXIT_OK)
    expect(io3.text()).toContain('ok           yes')
    // `/healthz` is one of the two routes that must NOT require the token.
    expect(admin.seen.find((r) => r.url === '/healthz')).toBeDefined()
  })

  it('workspace path --local answers without a host', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['workspace', 'path', '--local', '--json'], io)).toBe(EXIT_OK)
    const parsed = JSON.parse(io.text()) as { moumantaiHome: string; source: string }
    expect(parsed.source).toBe('local')
    expect(parsed.moumantaiHome).toBe(path.join(home, 'moumantai'))
  })
})

describe('when the host is not running', () => {
  it('exits 2 with the start instruction when admin.json is missing', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'list'], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain(
      'the Moumantai host is not running; start it with `moumantai start`',
    )
  })

  it('exits 2 when the published endpoint refuses the connection', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    await admin.close()
    admin = undefined

    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['device', 'list'], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain('the Moumantai host is not running')
  })

  it('exits 2 on a malformed admin.json rather than on a parse crash', async () => {
    const home = tempHome()
    mkdirSync(path.join(home, 'moumantai'), { recursive: true })
    writeFileSync(path.join(home, 'moumantai', 'admin.json'), '{ not json', 'utf8')
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['healthz'], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain('not valid JSON')
  })
})

describe('usage', () => {
  it('prints the banner for an unknown command and exits 2', async () => {
    const io = recordingIo({ env: { DSH_HOME: tempHome() } })
    expect(await runCli(['nonsense'], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain('unknown command "nonsense"')
  })

  it('rejects an unknown flag with exit 2', async () => {
    const io = recordingIo({ env: { DSH_HOME: tempHome() } })
    expect(await runCli(['app', 'list', '--nope'], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain('--nope')
  })

  it('prints usage with no arguments and exits 0', async () => {
    const io = recordingIo({ env: {} })
    expect(await runCli([], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('moumantai init')
  })
})
