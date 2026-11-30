/**
 * Module-shape guard for the agent-plane rows (T3.13).
 *
 * A Loader row is only as good as its module's exported shape, and a broken one
 * fails at boot with a stack ten frames inside `cordis-plugin-loader`. This test
 * imports every `@moumantai/dsh*` and `@moumantai/drafts` row named in
 * `packages/dsh-plugin/cordis.patch.yml`
 * — through its published `exports` map, exactly as the Loader resolves it — and
 * asserts the two shapes Cordis accepts, plus the repo rule that a row carrying
 * a `config:` block must validate it with a Standard Schema.
 *
 * It also proves the three guards TOGETHER cover every non-builtin row, so a new
 * package cannot appear in the composition unguarded. `mmt-drafts` is guarded
 * here rather than in `packages/drafts/tests/`: it is one row with no suite of
 * its own, and the coverage assertion below is only meaningful when nothing is
 * exempt from it.
 */
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertPluginShape,
  configSchemaOf,
  isStandardSchema,
  PLUGIN_PATCH,
  readPatchRows,
  UNVALIDATED_CONFIG_ROWS,
  type PatchRow,
} from '@moumantai/test-support'

const AGENT_REALM_PATCH = path.resolve(path.dirname(PLUGIN_PATCH), 'agent-realm.cordis.yml')
const rows = [...readPatchRows(PLUGIN_PATCH), ...readPatchRows(AGENT_REALM_PATCH)]
const agentRows = rows.filter((r) => r.name.startsWith('@moumantai/dsh'))
// `mmt-drafts` is `disabled:` unless `MOUMANTAI_DEV=1`, which is exactly why it
// needs the guard: a row nothing boots in a default run is a row whose module
// shape nothing else would ever notice breaking.
const draftsRows = rows.filter((r) => r.name === '@moumantai/drafts')
const guardedRows = [...agentRows, ...draftsRows]

describe('agent-plane row modules', () => {
  it('names the agent-realm host row and all five agent-plane rows', () => {
    expect(agentRows.map((r) => r.id).sort()).toEqual(
      [
        'mmt-agent-binding',
        'mmt-agent-realm',
        'mmt-app-agents',
        'mmt-chat',
        'mmt-delegation',
        'mmt-ui-actions',
      ].sort(),
    )
  })

  it.each(guardedRows.map((r): [string, PatchRow] => [`${r.id} → ${r.name}`, r]))(
    '%s is a valid Cordis plugin module',
    async (_label, row) => {
      const module = (await import(row.name)) as Record<string, unknown>
      assertPluginShape(row, module)
    },
  )

  it.each(guardedRows.map((r): [string, PatchRow] => [`${r.id} → ${r.name}`, r]))(
    '%s validates its config with a Standard Schema',
    async (_label, row) => {
      const module = (await import(row.name)) as Record<string, unknown>
      const schema = configSchemaOf(module)
      if (schema !== undefined) expect(isStandardSchema(schema)).toBe(true)
      // Unconditional: `UNVALIDATED_CONFIG_ROWS` is empty, so a `config:` block
      // with no schema is a failure, not an entry on a list.
      if (row.hasConfig) {
        expect(
          UNVALIDATED_CONFIG_ROWS.has(row.id),
          `${row.id} is exempt from config validation`,
        ).toBe(false)
        expect(
          schema,
          `${row.id} carries a config: block but exports no Config schema`,
        ).toBeDefined()
      }
    },
  )

  it('the test LLM row is a valid plugin module too', async () => {
    const module = (await import('@moumantai/dsh-test-llm')) as Record<string, unknown>
    assertPluginShape(
      { id: 'mmt-test-llm', name: '@moumantai/dsh-test-llm', hasConfig: true },
      module,
    )
    expect(isStandardSchema(configSchemaOf(module))).toBe(true)
  })

  it('every Moumantai row is covered by one of the module-shape guards', () => {
    // `packages/runtime/tests/module-shape.test.ts` owns the `@moumantai/runtime`
    // half and `packages/device-server/tests/module-shape.test.ts` the shell's;
    // this file owns `@moumantai/dsh*` and `@moumantai/drafts`. `cordis:` names
    // are Loader builtins with no module of their own, and a `@deepseek-ai/*`
    // row is DSH's module, guarded by DSH.
    //
    // The expectation is `[]` and stays `[]`: an exemption here is a row that
    // can break its export shape and only find out at boot, which is the exact
    // failure this file exists to prevent.
    const uncovered = rows
      .filter((r) => !r.name.startsWith('cordis:'))
      .filter((r) => !r.name.startsWith('@deepseek-ai/'))
      .filter((r) => !r.name.startsWith('@moumantai/dsh'))
      .filter((r) => !r.name.startsWith('@moumantai/runtime'))
      .filter((r) => !r.name.startsWith('@moumantai/device-server'))
      .filter((r) => r.name !== '@moumantai/drafts')
      .map((r) => `${r.id} (${r.name})`)
    expect(uncovered).toEqual([])
  })
})
