/**
 * Module-shape guard for the shell's rows.
 *
 * Same contract as the agent- and mini-app-plane guards: import every row the
 * composition names for this package, through its published `exports` map — the
 * way the Loader resolves it — and assert it is one of the two shapes Cordis can
 * mount, with a Standard Schema behind any `config:` block. A broken shape
 * otherwise fails at boot with a stack ten frames inside `cordis-plugin-loader`.
 *
 * Together with `packages/dsh/tests/module-shape.test.ts` and
 * `packages/runtime/tests/module-shape.test.ts` this covers every Moumantai row
 * in the patch file — that coverage claim is asserted there.
 */
import { describe, expect, it } from 'vitest'
import {
  assertPluginShape,
  configKeysOf,
  configSchemaOf,
  isStandardSchema,
  PLUGIN_PATCH,
  readPatchRows,
  UNVALIDATED_CONFIG_ROWS,
  type PatchRow,
} from '@moumantai/test-support'

const shellRows = readPatchRows(PLUGIN_PATCH).filter((r) =>
  r.name.startsWith('@moumantai/device-server'),
)

describe('shell row modules', () => {
  it('names the device server, the voice row and the admin API', () => {
    expect(shellRows.map((r) => r.id).sort()).toEqual([
      'mmt-admin-api',
      'mmt-device-server',
      'mmt-voice',
    ])
    expect(shellRows.map((r) => r.name).sort()).toEqual([
      '@moumantai/device-server',
      '@moumantai/device-server/admin',
      '@moumantai/device-server/voice',
    ])
  })

  it.each(shellRows.map((r): [string, PatchRow] => [`${r.id} → ${r.name}`, r]))(
    '%s is a valid Cordis plugin module',
    async (_label, row) => {
      const module = (await import(row.name)) as Record<string, unknown>
      assertPluginShape(row, module)
    },
  )

  it.each(shellRows.map((r): [string, PatchRow] => [`${r.id} → ${r.name}`, r]))(
    '%s validates its config with a Standard Schema',
    async (_label, row) => {
      const module = (await import(row.name)) as Record<string, unknown>
      const schema = configSchemaOf(module)
      expect(isStandardSchema(schema)).toBe(true)
      // The device server carried a `config:` block with no schema through
      // stages 3–4; T5.1 closed that, so it must not be on the exemption list.
      expect(UNVALIDATED_CONFIG_ROWS.has(row.id)).toBe(false)
    },
  )

  it('the device-server row no longer configures a port of its own', () => {
    // The socket is `mmt-web`'s. Two rows naming a port is exactly how
    // `port: 0` used to become 3000, so the invariant is about a key that must
    // be ABSENT -- which is why `readPatchRows` reports the config keys and
    // this case reads them rather than asserting `hasConfig: true`, which was
    // true either way.
    const rows = readPatchRows(PLUGIN_PATCH)
    const row = rows.find((r) => r.id === 'mmt-device-server')
    const keys = configKeysOf(row!)
    // It does configure the things that ARE its own -- asserted first, so a
    // parser that stopped reporting keys fails here rather than making the
    // `not.toContain` lines below pass vacuously. `devMode` is the whole list:
    // it is a per-invocation switch (`moumantai dev`), not a preference, so it
    // stays row config while every operator knob moved to the
    // `moumantai-device-server` settings namespace (T7.10 / D1).
    expect(keys).toEqual(['devMode'])
    expect(keys).not.toContain('pairingRequired')
    expect(keys).not.toContain('port')
    expect(keys).not.toContain('host')

    // Exactly one row on this listener names the port, and it is the web server.
    const naming = rows.filter((r) => configKeysOf(r).includes('port'))
    expect(naming.map((r) => r.id)).toEqual(['mmt-web', 'mmt-admin-web'])
    expect(new Set(naming.map((r) => r.name))).toEqual(new Set(['@deepseek-ai/dsh-host-webserver']))
  })

  it('every device-server config key is one the row schema accepts', async () => {
    // A key the schema does not know is silently STRIPPED by zod, so a typo in
    // the patch file is a setting that quietly does nothing.
    const row = readPatchRows(PLUGIN_PATCH).find((r) => r.id === 'mmt-device-server')
    const module = (await import('@moumantai/device-server')) as {
      Config: ((value?: unknown) => Record<string, unknown>) & {
        parse?(value: unknown): Record<string, unknown>
      }
    }
    const declared = Object.keys(
      typeof module.Config.parse === 'function' ? module.Config.parse({}) : module.Config({}),
    )
    const keys = configKeysOf(row!)
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) expect(declared, key).toContain(key)
  })
})
