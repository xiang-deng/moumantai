/**
 * Module-shape guard for the mini-app-plane rows (T3.13, lane G owns this file
 * in both packages).
 *
 * Same contract as `packages/dsh/tests/module-shape.test.ts`: import every
 * `@moumantai/runtime` row named in `packages/dsh-plugin/cordis.patch.yml`
 * through its published `exports` map — the way the Loader resolves it — and
 * assert it is a shape Cordis can mount, with a Standard Schema behind any
 * `config:` block.
 */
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

const runtimeRows = readPatchRows(PLUGIN_PATCH).filter((r) =>
  r.name.startsWith('@moumantai/runtime'),
)

describe('mini-app-plane row modules', () => {
  it('names every runtime row the composition mounts', () => {
    expect(runtimeRows.length).toBeGreaterThanOrEqual(7)
    expect(runtimeRows.map((r) => r.id)).toContain('mmt-control-store')
    expect(runtimeRows.map((r) => r.id)).toContain('mmt-activator')
  })

  it.each(runtimeRows.map((r): [string, PatchRow] => [`${r.id} → ${r.name}`, r]))(
    '%s is a valid Cordis plugin module',
    async (_label, row) => {
      const module = (await import(row.name)) as Record<string, unknown>
      assertPluginShape(row, module)
    },
  )

  it.each(runtimeRows.map((r): [string, PatchRow] => [`${r.id} → ${r.name}`, r]))(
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
})
