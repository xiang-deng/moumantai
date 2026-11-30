/**
 * `moumantai config show` and `moumantai config edit` (T7.10 / D1).
 *
 * `config show`'s job is provenance: the same value can be a schema default, a
 * composition `base` from a plugin's row, or an operator's line in
 * `settings.yaml`, and printing it without saying which is exactly the state
 * the `!!js process.env.…` rows left the operator in. So every case here asserts
 * the LAYER beside the value.
 *
 * `config edit` never writes settings values — it resolves the document's path
 * (from the host, or locally with `--local`) and hands it to `$EDITOR`. The
 * editor launcher is injected, so the assertion is on what would have been
 * spawned rather than on a terminal.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import { recordingIo, EXIT_OK, EXIT_UNAVAILABLE } from '../src/index.ts'
import { editorOf, runConfig } from '../src/commands/host.ts'
import { linesOf } from '../src/admin-client-settings.ts'
import { startFakeAdmin, type FakeAdmin, type FakeRoutes } from './support/fake-admin.ts'

let admin: FakeAdmin | undefined

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

/**
 * The host's `/admin/settings*` answers, as a per-test slice of the fake admin.
 *
 * The shapes are `SettingsProvider.describe()`'s: one namespace with a user
 * override over a full composition `base` (the shell), one with no base at all
 * so its value is the schema's own default (the devices row), and one of DSH's
 * so the ordering rule has something to order.
 */
function settingsRoutes(documentPath: string): FakeRoutes {
  return (req, send) => {
    if (req.url.pathname === '/admin/settings' && req.method === 'GET') {
      send(200, {
        namespaces: [
          {
            ns: 'agent-presets',
            applies: 'live',
            revision: 0,
            value: { default: 'mmt-home' },
            base: { default: 'mmt-home' },
          },
          {
            ns: 'moumantai-device-server',
            applies: 'live',
            revision: 2,
            value: { pairingRequired: false, handshakeTimeoutMs: 5000 },
            base: { pairingRequired: true, handshakeTimeoutMs: 5000 },
            user: { pairingRequired: false },
          },
          {
            ns: 'moumantai-devices',
            applies: 'live',
            revision: 0,
            value: { defaultWindowMinutes: 5 },
          },
        ],
      })
      return true
    }
    if (req.url.pathname === '/admin/settings/document' && req.method === 'GET') {
      send(200, { path: documentPath, writable: true })
      return true
    }
    return false
  }
}

describe('config show', () => {
  it('prints each key with the layer it came from, Moumantai namespaces first', async () => {
    admin = await startFakeAdmin({}, { routes: settingsRoutes('/var/dsh/settings.yaml') })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runConfig(io, ['show'])).toBe(EXIT_OK)
    const text = io.text()

    // The host facts the command already printed are still there.
    expect(text).toContain('device port:     3000')
    expect(text).toContain('pairing:         required')

    // The operator set this one; the layer is what says so.
    expect(text).toMatch(/pairingRequired\s+false\s+user/)
    // Nobody touched this one, and the plugin's row supplied it.
    expect(text).toMatch(/handshakeTimeoutMs\s+5000\s+base/)
    // Nothing supplied this one but the schema.
    expect(text).toMatch(/defaultWindowMinutes\s+5\s+default/)
    // `applies` rides beside the namespace, because it is a per-namespace fact.
    expect(text).toContain('[moumantai-device-server]  applies: live')

    // Moumantai's namespaces first, then the host's -- one document, ours first.
    const order = ['moumantai-device-server', 'moumantai-devices', 'agent-presets'].map((ns) =>
      text.indexOf(`[${ns}]`),
    )
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it('--json carries the raw descriptors beside every field it used to print', async () => {
    admin = await startFakeAdmin({}, { routes: settingsRoutes('/var/dsh/settings.yaml') })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runConfig(io, ['show', '--json'])).toBe(EXIT_OK)
    const parsed = JSON.parse(io.text()) as {
      pairingRequired: boolean
      namespaces: Array<{ ns: string; user?: unknown }>
    }
    // A script that read the old payload still works.
    expect(parsed.pairingRequired).toBe(true)
    // And one that wants provenance gets the descriptors verbatim, user layer
    // included -- the field that is the whole point of the `--json` form.
    const shell = parsed.namespaces.find((entry) => entry.ns === 'moumantai-device-server')
    expect(shell?.user).toEqual({ pairingRequired: false })
  })

  it('refuses a subcommand it does not have', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })
    await expect(runConfig(io, ['reset'])).rejects.toThrow('unknown config subcommand "reset"')
  })
})

describe('linesOf', () => {
  it('decides the layer by presence, and treats a missing section as empty', () => {
    expect(
      linesOf({
        ns: 'x',
        value: { a: 1, b: 2, c: 3 },
        base: { b: 2, c: 9 },
        user: { c: 3 },
      }),
    ).toEqual([
      { key: 'a', value: 1, layer: 'default' },
      { key: 'b', value: 2, layer: 'base' },
      { key: 'c', value: 3, layer: 'user' },
    ])
    // A namespace the host reported with no value at all prints nothing rather
    // than throwing on `Object.keys(undefined)`.
    expect(linesOf({ ns: 'empty' })).toEqual([])
  })
})

describe('config edit', () => {
  it('asks the host for the document and opens it in $EDITOR', async () => {
    const home = tempHome()
    const document = path.join(home, 'settings.yaml')
    admin = await startFakeAdmin({}, { routes: settingsRoutes(document) })
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home, EDITOR: 'my-editor --wait' } })
    const spawned: Array<[string, readonly string[]]> = []

    const code = await runConfig(io, ['edit'], {
      tty: true,
      spawn: async (command, args) => {
        spawned.push([command, args])
        return 0
      },
    })

    expect(code).toBe(EXIT_OK)
    // `EDITOR="my-editor --wait"` is one command with a leading argument, the
    // way a shell would have read it.
    expect(spawned).toEqual([['my-editor', ['--wait', document]]])
    // The path came from the host, not from the CLI's own idea of $DSH_HOME.
    expect(admin.seen.some((r) => r.url === '/admin/settings/document')).toBe(true)
  })

  it("returns the editor's own exit code", async () => {
    const home = tempHome()
    admin = await startFakeAdmin({}, { routes: settingsRoutes(path.join(home, 'settings.yaml')) })
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home, EDITOR: 'vi' } })

    // `:cq` in vi means "I abandoned this edit"; swallowing it would report
    // success for a file the editor may have left half-written.
    expect(await runConfig(io, ['edit'], { tty: true, spawn: async () => 1 })).toBe(1)
  })

  it('prints the path instead of launching an editor when there is no terminal', async () => {
    const home = tempHome()
    const document = path.join(home, 'settings.yaml')
    admin = await startFakeAdmin({}, { routes: settingsRoutes(document) })
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home, EDITOR: 'vi' } })
    let spawned = false

    const code = await runConfig(io, ['edit'], {
      tty: false,
      spawn: async () => {
        spawned = true
        return 0
      },
    })

    // Exit 0, not an error: `moumantai config edit --json | jq -r .path` is how
    // a script finds the document, and a pipe is not a failure.
    expect(code).toBe(EXIT_OK)
    expect(spawned).toBe(false)
    expect(io.text()).toBe(document)
  })

  it('--local resolves and creates the profile cordis.patch.yml without a host', async () => {
    const home = tempHome()
    const document = path.join(home, 'profiles', 'moumantai', 'cordis.patch.yml')
    const io = recordingIo({ env: { DSH_HOME: home, EDITOR: 'vi' } })
    const spawned: string[] = []

    const code = await runConfig(io, ['edit', '--local'], {
      tty: true,
      spawn: async (_command, args) => {
        spawned.push(String(args.at(-1)))
        return 0
      },
    })

    expect(code).toBe(EXIT_OK)
    expect(spawned).toEqual([document])
    // Created, because an editor opened on a path that does not exist is how a
    // user ends up saving a file in the wrong place. The header documents the
    // patch format and seeds an empty YAML list so DSH can load it cleanly.
    expect(existsSync(document)).toBe(true)
    const text = readFileSync(document, 'utf8')
    expect(text.startsWith('# Moumantai profile patch (YAML).')).toBe(true)
    expect(text).toContain('moumantai config show')
    expect(text).toContain('\n[]\n')

    // Respects `--profile` for offline edits.
    const custom = path.join(home, 'profiles', 'lab', 'cordis.patch.yml')
    const ioCustom = recordingIo({ env: { DSH_HOME: home } })
    expect(await runConfig(ioCustom, ['edit', '--local', '--profile', 'lab'], { tty: false })).toBe(
      EXIT_OK,
    )
    expect(ioCustom.text()).toBe(custom)
    expect(existsSync(custom)).toBe(true)
  })

  it('--local does not truncate a document that already exists', async () => {
    const home = tempHome()
    const document = path.join(home, 'profiles', 'moumantai', 'cordis.patch.yml')
    const io = recordingIo({ env: { DSH_HOME: home, EDITOR: 'vi' } })
    await runConfig(io, ['edit', '--local'], { tty: false })

    const { writeFileSync } = await import('node:fs')
    writeFileSync(
      document,
      '- id: mmt-device-server\n  config:\n    pairingRequired: false\n',
      'utf8',
    )
    await runConfig(recordingIo({ env: { DSH_HOME: home } }), ['edit', '--local'], { tty: false })

    expect(readFileSync(document, 'utf8')).toContain('pairingRequired: false')
  })

  it('exits 2 with the start instruction when the host is not running', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })
    // No `--local`, no `admin.json`: `config edit` is an admin command like any
    // other, and the escape hatch is a flag the user has to type.
    const { runCli } = await import('../src/index.ts')
    expect(await runCli(['config', 'edit'], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain('the Moumantai host is not running')
  })
})

describe('editorOf', () => {
  it('prefers $VISUAL, falls back to $EDITOR, and to notepad only on Windows', () => {
    expect(editorOf({ VISUAL: 'vim', EDITOR: 'nano' }, 'linux')).toEqual({
      command: 'vim',
      args: [],
    })
    expect(editorOf({ EDITOR: 'code -w' }, 'linux')).toEqual({ command: 'code', args: ['-w'] })
    // A Windows shell has neither variable set and does have an editor.
    expect(editorOf({}, 'win32')).toEqual({ command: 'notepad', args: [] })
    // Elsewhere, "no editor" is reported rather than guessed at.
    expect(editorOf({}, 'linux')).toBeUndefined()
    expect(editorOf({ EDITOR: '   ' }, 'linux')).toBeUndefined()
  })
})
