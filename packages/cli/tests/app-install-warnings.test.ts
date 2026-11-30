/**
 * The authoring-warning channel: build → install response → the author's terminal.
 *
 * A warning is the one thing an install produces that ONLY the app's author can
 * act on — a compact face a watch will not fit, an image `fit` the renderer
 * silently drops. It used to reach `logger.warn` on the host and stop there, and
 * nobody writing an app reads the host's log. These cases assert the far end of
 * that channel: whether `moumantai app install` and `app update` say the thing
 * out loud, on the stream that does not corrupt `--json`, without turning a
 * warning into a failure.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import { runCli, recordingIo, EXIT_OK } from '../src/index.ts'
import { appRecord, startFakeAdmin, type FakeAdmin } from './support/fake-admin.ts'

const WARNINGS = [
  'face "today": single-variant — only the compact layout is registered; every other size class renders it',
  'face "today": UNKNOWN_IMAGE_FIT — image "hero" declares fit "stretch"',
]

let admin: FakeAdmin | undefined

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

describe('app install — authoring warnings', () => {
  it('prints every warning the host returned', async () => {
    admin = await startFakeAdmin({ installWarnings: WARNINGS })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'install', 'notes'], io)).toBe(EXIT_OK)

    const printed = io.stderr.join('\n')
    for (const warning of WARNINGS) expect(printed).toContain(warning)
    // Named, because a terminal that just installed three apps has to say which
    // one is being complained about.
    expect(printed).toContain('"notes"')
  })

  it('keeps them off stdout so --json still parses', async () => {
    admin = await startFakeAdmin({ installWarnings: WARNINGS })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'install', '--json', 'notes'], io)).toBe(EXIT_OK)

    const body = JSON.parse(io.stdout.join('\n')) as { warnings?: unknown }
    expect(body.warnings).toEqual(WARNINGS)
  })

  it('is not a failure: the exit code and the success line are untouched', async () => {
    admin = await startFakeAdmin({ installWarnings: WARNINGS })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'install', 'notes'], io)).toBe(EXIT_OK)
    expect(io.stdout.join('\n')).toContain('Installed "notes"')
  })

  it('says nothing at all when the build had nothing to say', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'install', 'notes'], io)).toBe(EXIT_OK)
    // stderr still carries the registry-passthrough notice; what must be absent
    // is the warning block itself.
    expect(io.stderr.join('\n')).not.toContain('authoring warning')
  })

  it('still installs against a host too old to answer with warnings', async () => {
    // The field is additive: a host that answers `{ app }` alone is "nothing to
    // say", not "unknown", and must not make the client trip over `undefined`.
    admin = await startFakeAdmin(
      {},
      {
        routes: (req, send) => {
          if (req.method !== 'POST' || req.url.pathname !== '/admin/apps') return false
          send(200, { app: appRecord('notes') })
          return true
        },
      },
    )
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'install', 'notes'], io)).toBe(EXIT_OK)
    expect(io.stderr.join('\n')).not.toContain('authoring warning')
  })
})

describe('app update — authoring warnings', () => {
  it('prints them under the app they belong to', async () => {
    admin = await startFakeAdmin({ apps: [appRecord('notes')], installWarnings: WARNINGS })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'update', 'notes'], io)).toBe(EXIT_OK)

    expect(io.stdout.join('\n')).toContain('Updated "notes"')
    expect(io.stderr.join('\n')).toContain(WARNINGS[0] as string)
  })

  it('carries them in the --json body, per app', async () => {
    admin = await startFakeAdmin({ apps: [appRecord('notes')], installWarnings: WARNINGS })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'update', '--json', 'notes'], io)).toBe(EXIT_OK)

    const body = JSON.parse(io.stdout.join('\n')) as {
      warned?: Array<{ appId: string; warnings: string[] }>
    }
    expect(body.warned).toEqual([{ appId: 'notes', warnings: WARNINGS }])
  })
})
