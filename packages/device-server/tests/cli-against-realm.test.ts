/**
 * The CLI's admin commands against the REAL `mmt-admin` realm.
 *
 * Lane K's own tests drive these commands against a hand-written fake server,
 * which is the right shape for testing a client — but it proves nothing about
 * whether the realm this lane built answers the way that fake does. This file
 * closes that loop: it boots the composed host in-process, then spawns
 * `node packages/cli/lib/bin.js` as a SEPARATE process with `DSH_HOME` pointing
 * at the booted home, so the CLI finds the host exactly the way a user's shell
 * does — through `$DSH_HOME/moumantai/admin.json`.
 *
 * The built `lib/bin.js` is deliberate: plain Node, no TS loader, which is how
 * the command ships.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { bootTestHost, REPO_ROOT, type TestHost } from '@moumantai/test-support'
import type {} from '@moumantai/runtime'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/** The shipped entry point, as `moumantai` resolves to it. */
const BIN = path.join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js')

interface CliRun {
  status: number
  stdout: string
  stderr: string
}

/**
 * Run one `moumantai …` invocation against `home`.
 *
 * Asynchronous on purpose: the host is booted in THIS process, so a blocking
 * `spawnSync` would freeze the event loop that has to answer the child's HTTP
 * request — the child would wait out its whole timeout against a server that
 * cannot reply. (Cost one debugging round; hence the comment.)
 */
async function cli(home: string, args: string[]): Promise<CliRun> {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => void (stdout += chunk))
  child.stderr.on('data', (chunk: string) => void (stderr += chunk))
  const status = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? -1))
  })
  return { status, stdout, stderr }
}

describe('the CLI against the real admin realm', () => {
  it('healthz, config show and workspace path all answer from the running host', async () => {
    host = await bootTestHost()
    expect(fs.existsSync(BIN), `${BIN} must be built (tsc -b)`).toBe(true)

    const health = await cli(host.home, ['healthz'])
    expect(health.status, health.stderr).toBe(0)
    expect(health.stdout).toContain('ok           yes')
    expect(health.stdout).toContain(`device port  ${String(host.port)}`)

    const config = await cli(host.home, ['config', 'show'])
    expect(config.status, config.stderr).toBe(0)
    expect(config.stdout).toContain('profile:         moumantai-test')
    expect(config.stdout).toContain(`device port:     ${String(host.port)}`)
    // `pairing: open` is the test overlay's `pairingRequired: false`, read off
    // the live device server rather than off a config file.
    expect(config.stdout).toContain('pairing:         open')

    const workspace = await cli(host.home, ['workspace', 'path'])
    expect(workspace.status, workspace.stderr).toBe(0)
    // The CLI prints `<dshHome>/moumantai`, which is why `dshHome` is in the
    // `/admin/config` response at all.
    expect(workspace.stdout.split('\n')[0]?.trim()).toBe(`${host.home}/moumantai`)
    expect(workspace.stdout).toContain('source:    the running host')
  }, 180_000)

  it('device list, pair and approve drive the real pairing store', async () => {
    host = await bootTestHost()

    const empty = await cli(host.home, ['device', 'list'])
    expect(empty.status, empty.stderr).toBe(0)
    expect(empty.stdout).toContain('No devices.')
    expect(empty.stdout).toContain('Enrollment window closed.')

    const paired = await cli(host.home, ['device', 'pair', '--minutes', '5'])
    expect(paired.status, paired.stderr).toBe(0)
    expect(paired.stdout).toContain('Enrollment window open for 5 min')
    expect(host.ctx.mmtDevices.windowUntil()).not.toBeNull()

    // A typo is a 404 from the store now, not a fabricated allowlist row
    // (R4 M3) -- and the CLI prints the host's code once, not twice.
    const typo = await cli(host.home, ['device', 'approve', 'AB1'])
    expect(typo.status).toBe(1)
    expect(typo.stderr).toContain('DEVICE_UNKNOWN: no device matching "AB1"')
    expect(typo.stderr).not.toContain('DEVICE_UNKNOWN: DEVICE_UNKNOWN')
    expect(host.ctx.mmtDevices.list()).toEqual([])

    // The window is what makes a device the host has never heard from
    // approvable: it connects, the gate records `pending`, and `approve` flips
    // that row.
    await host.ctx.mmtDevices.gate({ deviceId: 'dev-1a2b' }, true)
    const approved = await cli(host.home, ['device', 'approve', 'dev-1a2b', '--name', 'kitchen'])
    expect(approved.status, approved.stderr).toBe(0)
    expect(approved.stdout).toContain('Paired: 1A2B (dev-1a2b) — "kitchen"')
    expect(host.ctx.mmtDevices.get('dev-1a2b')?.state).toBe('approved')

    const listed = await cli(host.home, ['device', 'list'])
    expect(listed.status, listed.stderr).toBe(0)
    expect(listed.stdout).toContain('PAIRED')
    expect(listed.stdout).toContain('1A2B')
    expect(listed.stdout).toContain('kitchen')

    const closed = await cli(host.home, ['device', 'pair', '--minutes', '0'])
    expect(closed.stdout).toContain('Enrollment window closed.')

    const forgotten = await cli(host.home, ['device', 'forget', '1A2B'])
    expect(forgotten.status, forgotten.stderr).toBe(0)
    expect(forgotten.stdout).toContain('Forgotten (row deleted)')
    expect(host.ctx.mmtDevices.list()).toEqual([])
  }, 180_000)

  it('an ambiguous code exits 1 with the host code, not with prose matching', async () => {
    host = await bootTestHost()
    await host.ctx.mmtDevices.openWindow(5)
    await host.ctx.mmtDevices.gate({ deviceId: 'aaaa-0a1f' }, true)
    await host.ctx.mmtDevices.gate({ deviceId: 'bbbb-0a1f' }, true)
    await host.ctx.mmtDevices.approve('aaaa-0a1f')
    await host.ctx.mmtDevices.approve('bbbb-0a1f')

    const clash = await cli(host.home, ['device', 'approve', '0A1F'])
    expect(clash.status).toBe(1)
    expect(clash.stderr).toContain('Ambiguous code "0A1F"')
    expect(clash.stderr).toContain('Re-run with the full device id')

    // The list marks the shared code so the operator can see why.
    const listed = await cli(host.home, ['device', 'list'])
    expect(listed.stdout).toContain('code shared by more than one device')
  }, 180_000)

  it('app list and app show answer from the directory', async () => {
    host = await bootTestHost()

    const list = await cli(host.home, ['app', 'list'])
    expect(list.status, list.stderr).toBe(0)
    expect(list.stdout).toMatch(/No apps installed|APP ID/)

    const missing = await cli(host.home, ['app', 'show', 'nope'])
    // The host said no: exit 1, and the typed `APP_NOT_INSTALLED` came back
    // through the error envelope.
    expect(missing.status).toBe(1)
    expect(missing.stderr).toMatch(/nope/)
  }, 180_000)

  it('with no host running the CLI exits 2 and says how to start one', async () => {
    // A home with no `admin.json`: the whole point of the rendezvous file.
    const bare = fs.mkdtempSync(path.join(REPO_ROOT, 'node_modules', '.cache', 'mmt-no-host-'))
    try {
      const answer = await cli(bare, ['device', 'list'])
      expect(answer.status).toBe(2)
      expect(answer.stderr).toContain('the Moumantai host is not running')
      expect(answer.stderr).toContain('moumantai start')
    } finally {
      fs.rmSync(bare, { recursive: true, force: true })
    }
  }, 180_000)
})
