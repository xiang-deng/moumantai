/**
 * Read the row list out of a Moumantai `cordis.patch.yml`.
 *
 * Deliberately a small hand parser rather than a YAML dependency: the two patch
 * files are hand-maintained row lists in one fixed shape (`- id:` / `name:` /
 * optional `config:`), the `!!js` tags a real YAML load would choke on are
 * irrelevant here, and a test-support package that pulls in a parser to read two
 * files it also asserts the shape of is a worse trade than twenty lines.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from './profile.ts'

/** One row as the patch file declares it. */
export interface PatchRow {
  /** Row id (`mmt-app-agents`). */
  id: string
  /** Plugin specifier (`@moumantai/dsh/app-agents`, `cordis:include`). */
  name: string
  /** Whether the row carries a `config:` block that a `Config` schema must validate. */
  hasConfig: boolean
  /**
   * Top-level keys inside the row's `config:` block, in file order.
   *
   * Needed to assert what a row does NOT configure. "The device server has no
   * port of its own" is a composition invariant — two rows naming a port is how
   * `port: 0` silently became 3000 — and `hasConfig` alone cannot express it.
   * A `config:` that is a LIST (a `cordis:group`'s children) yields `[]`.
   *
   * Optional on the INTERFACE only, so a test that hand-builds a row literal
   * does not have to name it; {@link readPatchRows} always populates it, and
   * {@link configKeysOf} is the accessor that makes the difference invisible.
   */
  configKeys?: string[]
  /** The row's `disabled:` line, verbatim, when it has one. */
  disabled?: string
}

/** The Moumantai host bundle's row list. */
export const PLUGIN_PATCH = path.join(REPO_ROOT, 'packages', 'dsh-plugin', 'cordis.patch.yml')

/**
 * Parse one patch file's rows.
 * @param file - absolute path of a `cordis.patch.yml`.
 * @returns the rows in file order.
 */
export function readPatchRows(file: string): PatchRow[] {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const rows: PatchRow[] = []
  let current: PatchRow | undefined
  /** The `configKeys` array of `current`, so the parser never re-narrows it. */
  let keys: string[] = []
  let indent = 0
  /** Indent of the `config:` line while its block is being read; `-1` = not in one. */
  let configIndent = -1
  for (const line of lines) {
    const start = /^(\s*)-\s+id:\s*([A-Za-z0-9._-]+)\s*$/.exec(line)
    if (start) {
      keys = []
      current = { id: start[2]!, name: '', hasConfig: false, configKeys: keys }
      indent = start[1]!.length
      configIndent = -1
      rows.push(current)
      continue
    }
    if (current === undefined) continue
    const leading = /^(\s*)\S/.exec(line)
    if (leading !== null && leading[1]!.length <= indent) {
      // Dedent past the row's own body: this row is finished.
      current = undefined
      configIndent = -1
      continue
    }
    if (configIndent < 0) {
      const name = /^\s*name:\s*'?([^'\n]+?)'?\s*$/.exec(line)
      if (name) current.name = name[1]!
    }
    const config = /^(\s*)config:\s*$/.exec(line)
    if (config) {
      current.hasConfig = true
      configIndent = config[1]!.length
      continue
    }
    if (configIndent >= 0 && leading !== null) {
      if (leading[1]!.length <= configIndent) {
        // Back out to the row's own level: the config block is finished.
        configIndent = -1
      } else {
        // Only the block's OWN keys, not nested ones, and not a list item
        // (a group's `config:` is its child rows).
        const key = /^(\s*)([A-Za-z_][A-Za-z0-9_-]*):/.exec(line)
        if (key !== null && key[1]!.length === configIndent + 2) keys.push(key[2]!)
      }
    }
    const disabled = /^\s*disabled:\s*(.+?)\s*$/.exec(line)
    if (disabled) current.disabled = disabled[1]!
  }
  return rows.filter((r) => r.name !== '')
}

/**
 * The config keys of one row, for a row that may have been hand-built.
 *
 * @param row - a parsed or synthetic row.
 * @returns its config keys, or `[]`.
 */
export function configKeysOf(row: PatchRow): string[] {
  return row.configKeys ?? []
}
