/**
 * `moumantai app configure <id>` against a real admin socket (T7.10 / D3).
 *
 * The command is schema-driven, so what is asserted here is not "did it print
 * something" but "did it send the host the value the schema says that field
 * is": `--set monthlyBudget=200` must arrive as the number 200 and
 * `--set notify=no` as `false`, because the app-settings domain stores JSON and
 * a stringly-typed section would fail the author's Zod on the host.
 *
 * NOTE for the supervisor: `--set` and `--set-json` are not yet in the option
 * table `runApp` parses with (`packages/cli/src/commands/app.ts`), which lane W3
 * does not own — the two rows to add are in its report. Until they land the flag
 * cases drive `runAppConfigure` directly with a `Parsed` built from the same
 * spec; the flagless paths (the viewer and the wizard) go all the way through
 * `runCli`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import {
  adminClient,
  parse,
  recordingIo,
  runCli,
  EXIT_OK,
  UsageError,
  type AdminClient,
  type Parsed,
} from '../src/index.ts'
import type { OptionSpec } from '../src/args.ts'
import { runAppConfigure } from '../src/commands/app-configure.ts'
import { startFakeAdmin, type FakeAdmin, type FakeRoutes } from './support/fake-admin.ts'

const APP_ID = 'spend-tracker'

/** The projection the host would send for a `z.object({...})` settings schema. */
const SCHEMA = {
  type: 'object',
  properties: {
    currency: { type: 'string', enum: ['EUR', 'USD'], default: 'EUR' },
    monthlyBudget: { type: 'integer', default: 500, description: 'Cap for the month' },
    notify: { type: 'boolean', default: true },
    label: { type: 'string' },
    thresholds: { type: 'object', properties: { warn: { type: 'integer' } } },
  },
}

/** What the fake host holds for one app, and the two routes over it. */
interface SettingsState {
  value: Record<string, unknown>
  version: number
}

function settingsRoutes(state: SettingsState): FakeRoutes {
  return (req, send, fail) => {
    const match = /^\/admin\/apps\/([^/]+)\/settings$/.exec(req.url.pathname)
    if (match === null) return false
    if (!req.authorized) {
      fail(401, 'UNAUTHORIZED', 'admin routes need Authorization: Bearer <token>')
      return true
    }
    if (match[1] === 'no-schema') {
      fail(400, 'NO_SETTINGS_SCHEMA', `"no-schema" declares no settings schema`)
      return true
    }
    if (req.method === 'GET') {
      send(200, { schema: SCHEMA, value: state.value, version: state.version })
      return true
    }
    if (req.method === 'PUT') {
      const value = (req.body as { value: Record<string, unknown> }).value
      // The host validates with the author's Zod; the fake only has to be
      // wrong in the same SHAPE, so the CLI's error path is exercised.
      if (typeof value['monthlyBudget'] === 'string') {
        fail(400, 'APP_SETTINGS_INVALID', 'monthlyBudget: expected number, received string')
        return true
      }
      state.value = value
      send(200, { value, version: state.version })
      return true
    }
    return false
  }
}

/** The option table `app.ts` must parse with for the two flags to arrive. */
const OPTIONS: OptionSpec = {
  profile: { type: 'string' },
  json: { type: 'boolean' },
  set: { type: 'string', multiple: true },
  'set-json': { type: 'string' },
}

let admin: FakeAdmin | undefined

/** A fake host with the settings routes, plus a client pointed at it. */
async function open(
  initial: Record<string, unknown> = {},
): Promise<{ client: AdminClient; home: string }> {
  const state: SettingsState = { value: initial, version: 2 }
  admin = await startFakeAdmin({}, { routes: settingsRoutes(state) })
  const home = tempHome()
  admin.publish(home)
  return { client: adminClient({ DSH_HOME: home }, fetch), home }
}

function argv(...args: string[]): Parsed {
  return parse(args, OPTIONS)
}

/** The body of the one PUT the command sent, if it sent one. */
function putBody(): Record<string, unknown> | undefined {
  const put = admin?.seen.find((request) => request.method === 'PUT')
  return put?.body as Record<string, unknown> | undefined
}

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

describe('app configure — as a viewer', () => {
  it('prints the current section and writes nothing without flags or a TTY', async () => {
    const { client } = await open({ currency: 'USD', monthlyBudget: 200 })
    const io = recordingIo()

    expect(await runAppConfigure(io, argv(APP_ID), client, { isTty: false })).toBe(EXIT_OK)

    expect(JSON.parse(io.text()) as unknown).toEqual({ currency: 'USD', monthlyBudget: 200 })
    expect(admin?.seen.some((request) => request.method === 'PUT')).toBe(false)
  })

  it('--json adds the app id and the settingsVersion around the section', async () => {
    const { client } = await open({ currency: 'EUR' })
    const io = recordingIo()

    await runAppConfigure(io, argv(APP_ID, '--json'), client, { isTty: false })

    expect(JSON.parse(io.text()) as unknown).toEqual({
      appId: APP_ID,
      value: { currency: 'EUR' },
      version: 2,
    })
  })

  it('reaches the same route through the real dispatcher', async () => {
    const { home } = await open({ currency: 'EUR' })
    const io = recordingIo({ env: { DSH_HOME: home } })
    const tty = process.stdin.isTTY
    process.stdin.isTTY = false
    try {
      expect(await runCli(['app', 'configure', APP_ID], io)).toBe(EXIT_OK)
    } finally {
      process.stdin.isTTY = tty
    }

    expect(admin?.seen.map((request) => `${request.method} ${request.url}`)).toContain(
      `GET /admin/apps/${APP_ID}/settings`,
    )
    expect(admin?.seen.every((request) => request.authorized)).toBe(true)
  })

  it('passes the host’s NO_SETTINGS_SCHEMA straight through', async () => {
    const { client } = await open()
    const io = recordingIo()

    await expect(
      runAppConfigure(io, argv('no-schema'), client, { isTty: false }),
    ).rejects.toMatchObject({ code: 'NO_SETTINGS_SCHEMA' })
  })
})

describe('app configure --set', () => {
  it('coerces each value by the JSON-Schema type of its key', async () => {
    const { client } = await open({ currency: 'EUR', monthlyBudget: 500 })
    const io = recordingIo()

    await runAppConfigure(
      io,
      argv(
        APP_ID,
        '--set',
        'currency=USD',
        '--set',
        'monthlyBudget=200',
        '--set',
        'notify=no',
        '--set',
        'label=groceries',
      ),
      client,
      { isTty: false },
    )

    // Types, not strings: the domain stores JSON and the author's Zod is what
    // reads it back.
    expect(putBody()).toEqual({
      value: {
        currency: 'USD',
        monthlyBudget: 200,
        notify: false,
        label: 'groceries',
      },
    })
  })

  it('reaches a nested field through a dotted key', async () => {
    const { client } = await open({ currency: 'EUR', thresholds: { warn: 10 } })
    const io = recordingIo()

    await runAppConfigure(io, argv(APP_ID, '--set', 'thresholds.warn=80'), client, {
      isTty: false,
    })

    expect(putBody()).toEqual({ value: { currency: 'EUR', thresholds: { warn: 80 } } })
  })

  it('refuses a value the schema’s enum does not list', async () => {
    const { client } = await open()
    const io = recordingIo()

    await expect(
      runAppConfigure(io, argv(APP_ID, '--set', 'currency=GBP'), client, { isTty: false }),
    ).rejects.toBeInstanceOf(UsageError)
    expect(admin?.seen.some((request) => request.method === 'PUT')).toBe(false)
  })

  it('refuses a non-integer for an integer field, and a malformed pair', async () => {
    const { client } = await open()
    const io = recordingIo()

    await expect(
      runAppConfigure(io, argv(APP_ID, '--set', 'monthlyBudget=12.5'), client, { isTty: false }),
    ).rejects.toThrow(/not an integer/)
    await expect(
      runAppConfigure(io, argv(APP_ID, '--set', 'monthlyBudget'), client, { isTty: false }),
    ).rejects.toThrow(/key=value/)
  })

  it('refuses a key the schema does not declare, rather than dropping it silently', async () => {
    const { client } = await open({ currency: 'EUR' })
    const io = recordingIo()

    // The host validates with the author's Zod, which STRIPS unknown keys — so
    // without this guard a typo would report success and change nothing.
    await expect(
      runAppConfigure(io, argv(APP_ID, '--set', 'curency=USD'), client, { isTty: false }),
    ).rejects.toThrow(/no setting "curency"/)
    expect(admin?.seen.some((request) => request.method === 'PUT')).toBe(false)
  })

  it('prints the stored section back, and --json prints it machine-readably', async () => {
    const { client } = await open({ currency: 'EUR' })
    const io = recordingIo()

    await runAppConfigure(io, argv(APP_ID, '--set', 'currency=USD', '--json'), client, {
      isTty: false,
    })

    expect(JSON.parse(io.text()) as unknown).toEqual({
      appId: APP_ID,
      value: { currency: 'USD' },
      version: 2,
    })
  })

  it('refuses --set together with --set-json', async () => {
    const { client } = await open()
    const io = recordingIo()

    await expect(
      runAppConfigure(io, argv(APP_ID, '--set', 'label=x', '--set-json', '{}'), client, {
        isTty: false,
      }),
    ).rejects.toThrow(/one or the other/)
  })
})

describe('app configure --set-json', () => {
  it('replaces the whole section', async () => {
    const { client } = await open({ currency: 'EUR', monthlyBudget: 500 })
    const io = recordingIo()

    await runAppConfigure(
      io,
      argv(APP_ID, '--set-json', '{"currency":"USD","notify":false}'),
      client,
      { isTty: false },
    )

    // REPLACES: the caller said what the whole section is, so a field it left
    // out is a field it deleted.
    expect(putBody()).toEqual({ value: { currency: 'USD', notify: false } })
  })

  it('refuses anything that is not a JSON object', async () => {
    const { client } = await open()
    const io = recordingIo()

    await expect(
      runAppConfigure(io, argv(APP_ID, '--set-json', '[1,2]'), client, { isTty: false }),
    ).rejects.toThrow(/JSON object/)
    await expect(
      runAppConfigure(io, argv(APP_ID, '--set-json', 'nope'), client, { isTty: false }),
    ).rejects.toThrow(/not valid JSON/)
  })

  it('reports the code the host rejected the section with', async () => {
    const { client } = await open()
    const io = recordingIo()

    await expect(
      runAppConfigure(io, argv(APP_ID, '--set-json', '{"monthlyBudget":"lots"}'), client, {
        isTty: false,
      }),
    ).rejects.toMatchObject({ code: 'APP_SETTINGS_INVALID' })
  })
})

describe('app configure — the wizard', () => {
  it('prompts once per property, shows the current value, and Enter keeps it', async () => {
    const { client } = await open({ currency: 'EUR', monthlyBudget: 500 })
    // One answer per top-level property, in schema order.
    const io = recordingIo({ answers: ['USD', '', 'no', '', ''] })

    expect(await runAppConfigure(io, argv(APP_ID), client, { isTty: true })).toBe(EXIT_OK)

    expect(putBody()).toEqual({
      value: { currency: 'USD', monthlyBudget: 500, notify: false },
    })
  })

  it('shows the current value, the description and the enum choices in the prompt', async () => {
    const { client } = await open({ currency: 'EUR' })
    const prompts: string[] = []
    const io = {
      ...recordingIo({ answers: [] }),
      readLine: async (options: { prompt?: string } = {}) => {
        prompts.push(options.prompt ?? '')
        return ''
      },
    }

    await runAppConfigure(io, argv(APP_ID), client, { isTty: true })

    expect(prompts[0]).toContain('currency ["EUR"]')
    expect(prompts[0]).toContain('(EUR|USD)')
    expect(prompts[1]).toContain('monthlyBudget [(unset)]')
    expect(prompts[1]).toContain('Cap for the month')
  })

  it('writes nothing when every prompt was answered with Enter', async () => {
    const { client } = await open({ currency: 'EUR' })
    const io = recordingIo({ answers: ['', '', '', '', ''] })

    expect(await runAppConfigure(io, argv(APP_ID), client, { isTty: true })).toBe(EXIT_OK)

    expect(io.text()).toContain('No changes.')
    expect(admin?.seen.some((request) => request.method === 'PUT')).toBe(false)
  })
})
