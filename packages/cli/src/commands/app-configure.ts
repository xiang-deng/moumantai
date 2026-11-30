/**
 * `moumantai app configure <id>` — edit an app's settings, schema-driven, over
 * the app-settings domain (T7.10 / D3).
 *
 * Three ways in, and which one runs is decided by what was typed rather than by
 * a mode flag:
 *
 *  - `--set key=value` (repeatable) — one field at a time, coerced by the JSON
 *    Schema type the host reports for that key. Dotted keys reach nested
 *    objects.
 *  - `--set-json '<object>'` — the whole section at once, for a script.
 *  - neither, on a TTY — one prompt per top-level property showing the current
 *    value; Enter keeps it. This is v1's wizard (`promptAppConfigWizard`),
 *    minus the context tier (see the module note below).
 *  - neither, without a TTY — print the current section and exit 0. `configure`
 *    in a pipeline is a viewer, not a prompt that hangs on a closed stdin.
 *
 * The schema is the *host's* projection of the app's Zod (`zodToJsonSchema`),
 * which drops pure value refinements — so coercion here decides only the JSON
 * TYPE of a value, and the author's own Zod, on the host, decides whether it is
 * acceptable. A rejected section comes back as `APP_SETTINGS_INVALID` with the
 * offending fields named in its message.
 *
 * Not ported from v1: the second tier of v1's wizard, which also edited the
 * app's LLM-visible *context* record (`moumantai_app_context_v1`). Context is
 * written by tools and by the agent in v2; a CLI over it is a separate verb, not
 * a hidden half of this one.
 *
 * @module @moumantai/cli/commands/app-configure
 */
import {
  EXIT_OK,
  UsageError,
  flag,
  optionalString,
  requirePositional,
  type Parsed,
} from '../args.ts'
import type { AdminClient } from '../admin-client.ts'
import type { Io } from '../io.ts'
import {
  getAppSettings,
  putAppSettings,
  type AppSettingsView,
  type JsonSchemaNode,
} from '../admin-client-app-settings.ts'

/** Test seam: what the command cannot ask the {@link Io} for. */
export interface AppConfigureOptions {
  /** Whether stdin is a terminal; defaults to `process.stdin.isTTY`. */
  isTty?: boolean
}

/**
 * `moumantai app configure <id>`.
 *
 * @param io - the terminal.
 * @param parsed - the parsed arguments after the subcommand.
 * @param client - the admin client for the running host.
 * @param options - the TTY seam.
 * @returns the exit code.
 * @throws {UsageError} on a malformed `--set`, a `--set-json` that is not an
 *   object, or both flags at once.
 */
export async function runAppConfigure(
  io: Io,
  parsed: Parsed,
  client: AdminClient,
  options: AppConfigureOptions = {},
): Promise<number> {
  const appId = requirePositional(parsed, 0, 'app-id')
  const json = flag(parsed, 'json')
  const sets = stringList(parsed, 'set')
  const wholeSection = optionalString(parsed, 'set-json')
  if (wholeSection !== undefined && sets.length > 0) {
    throw new UsageError('--set and --set-json set the same thing; pass one or the other')
  }

  const current = await getAppSettings(client, appId)

  const next =
    wholeSection !== undefined
      ? parseSection(wholeSection)
      : sets.length > 0
        ? applySets(current, sets)
        : (options.isTty ?? process.stdin.isTTY === true)
          ? await promptSection(io, appId, current)
          : undefined

  // No flags, no TTY (or a wizard nobody changed anything in): report, do not write.
  if (next === undefined) {
    printSection(io, appId, current, json)
    return EXIT_OK
  }

  const saved = await putAppSettings(client, appId, next)
  printSection(io, appId, saved, json, `Settings for "${appId}" updated.`)
  return EXIT_OK
}

/** Print one section, in the shape `--json` asked for. */
function printSection(
  io: Io,
  appId: string,
  section: { value: Record<string, unknown>; version: number },
  json: boolean,
  headline?: string,
): void {
  if (json) {
    io.out(JSON.stringify({ appId, value: section.value, version: section.version }, undefined, 2))
    return
  }
  if (headline !== undefined) io.out(headline)
  io.out(JSON.stringify(section.value, undefined, 2))
}

/** `--set` values, however `parseArgs` handed them over. */
function stringList(parsed: Parsed, name: string): string[] {
  const raw = parsed.values[name]
  if (raw === undefined) return []
  const list = Array.isArray(raw) ? raw : [raw]
  return list.filter((entry): entry is string => typeof entry === 'string')
}

/** `--set-json` — the whole section, which must be a JSON object. */
function parseSection(raw: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new UsageError(`--set-json is not valid JSON: ${describe(error)}`)
  }
  if (!isRecord(parsed)) throw new UsageError('--set-json must be a JSON object')
  return parsed
}

/** Fold every `--set key=value` onto a copy of the current section. */
function applySets(current: AppSettingsView, sets: string[]): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current.value }
  for (const entry of sets) {
    const at = entry.indexOf('=')
    if (at <= 0) throw new UsageError(`--set expects key=value, got "${entry}"`)
    const key = entry.slice(0, at)
    const raw = entry.slice(at + 1)
    const path = pathOf(current.schema, key)
    assertDeclared(current.schema, key, path)
    setAt(next, path, coerce(raw, nodeAt(current.schema, path), `--set ${key}`))
  }
  return next
}

/**
 * Refuse a top-level key the schema does not declare.
 *
 * Without this a typo is SILENT: the host validates with the author's Zod,
 * which strips unknown keys rather than rejecting them, so `--set curency=USD`
 * would report success and change nothing. Only the first segment is checked —
 * a nested object may legitimately be open-ended.
 */
function assertDeclared(schema: JsonSchemaNode, key: string, path: string[]): void {
  const properties = propertiesOf(schema)
  if (properties === undefined || schema['additionalProperties'] === true) return
  const head = path[0]!
  if (head in properties) return
  throw new UsageError(
    `--set ${key}: this app has no setting "${head}" (it has ${Object.keys(properties).join(', ')})`,
  )
}

/**
 * One prompt per top-level property; Enter keeps the current value.
 *
 * @returns the new section, or `undefined` when nothing was changed.
 */
async function promptSection(
  io: Io,
  appId: string,
  current: AppSettingsView,
): Promise<Record<string, unknown> | undefined> {
  const properties = propertiesOf(current.schema)
  if (properties === undefined || Object.keys(properties).length === 0) {
    throw new UsageError(
      `"${appId}" declares settings that are not a plain object; set them with --set-json '<object>'`,
    )
  }
  io.out(`Configure "${appId}" — Enter keeps the current value.`)
  const next: Record<string, unknown> = { ...current.value }
  let changed = false
  for (const [name, node] of Object.entries(properties)) {
    const answer = (
      await io.readLine({ prompt: `  ${name} ${hintOf(node, current.value[name])}: ` })
    ).trim()
    if (answer === '') continue
    next[name] = coerce(answer, node, name)
    changed = true
  }
  if (!changed) io.out('No changes.')
  return changed ? next : undefined
}

/** `[current] — description (a|b)`, the part of a prompt after the field name. */
function hintOf(node: JsonSchemaNode, currentValue: unknown): string {
  const shown = currentValue === undefined ? '(unset)' : JSON.stringify(currentValue)
  const description = typeof node['description'] === 'string' ? ` — ${node['description']}` : ''
  const choices = Array.isArray(node['enum'])
    ? ` (${node['enum'].map((value) => String(value)).join('|')})`
    : ''
  return `[${shown}]${description}${choices}`
}

/**
 * How a `--set` key addresses the section.
 *
 * A key the schema declares verbatim wins over splitting on dots, so an app
 * whose author wrote `"api.base"` as one property name is still reachable.
 */
function pathOf(schema: JsonSchemaNode, key: string): string[] {
  if (propertiesOf(schema)?.[key] !== undefined) return [key]
  return key.split('.')
}

/** Write one value at a dotted path, cloning each level rather than mutating it. */
function setAt(target: Record<string, unknown>, path: string[], value: unknown): void {
  let node = target
  for (const key of path.slice(0, -1)) {
    const existing = node[key]
    const child: Record<string, unknown> = isRecord(existing) ? { ...existing } : {}
    node[key] = child
    node = child
  }
  node[path[path.length - 1]!] = value
}

/** The schema node describing a dotted path, when the schema declares one. */
function nodeAt(schema: JsonSchemaNode, path: string[]): JsonSchemaNode | undefined {
  let node: JsonSchemaNode | undefined = schema
  for (const key of path) {
    if (node === undefined) return undefined
    node = propertiesOf(node)?.[key]
  }
  return node
}

/**
 * A node's declared properties.
 *
 * `oneOf` branches are merged because that is what the projection emits for a
 * `z.union` and for `.nullable()`: the object branch carries the properties and
 * the `null` branch carries none.
 */
function propertiesOf(node: JsonSchemaNode): Record<string, JsonSchemaNode> | undefined {
  const direct = node['properties']
  if (isRecord(direct)) return direct as Record<string, JsonSchemaNode>
  const branches = node['oneOf']
  if (!Array.isArray(branches)) return undefined
  const merged: Record<string, JsonSchemaNode> = {}
  for (const branch of branches) {
    if (!isRecord(branch)) continue
    for (const [name, child] of Object.entries(propertiesOf(branch) ?? {})) {
      if (!(name in merged)) merged[name] = child
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

/**
 * Turn one typed line into the JSON value its schema node calls for.
 *
 * Only the TYPE is decided here. Range, length and format live in the author's
 * Zod on the host, which is also what rejects a wrong-typed value the schema
 * could not describe — so an unknown node coerces loosely (JSON if it parses,
 * the raw string otherwise) rather than guessing.
 *
 * @param raw - what was typed.
 * @param node - the schema node for the key, when there is one.
 * @param label - how to name the key in a failure message.
 * @returns the coerced value.
 * @throws {UsageError} when the node names a type the line cannot be.
 */
function coerce(raw: string, node: JsonSchemaNode | undefined, label: string): unknown {
  if (node === undefined) return parseLoose(raw)

  const choices = node['enum']
  if (Array.isArray(choices)) {
    const hit = choices.find((value) => String(value) === raw)
    if (hit === undefined) {
      throw new UsageError(
        `${label}: "${raw}" is not one of ${choices.map((value) => String(value)).join(', ')}`,
      )
    }
    return hit
  }

  switch (node['type']) {
    case 'string':
      return raw
    case 'boolean': {
      const yes = ['true', 'yes', 'y', '1', 'on']
      const no = ['false', 'no', 'n', '0', 'off']
      const lowered = raw.toLowerCase()
      if (yes.includes(lowered)) return true
      if (no.includes(lowered)) return false
      throw new UsageError(`${label}: "${raw}" is not a boolean (true/false)`)
    }
    case 'integer':
    case 'number': {
      const value = Number(raw)
      if (!Number.isFinite(value)) throw new UsageError(`${label}: "${raw}" is not a number`)
      if (node['type'] === 'integer' && !Number.isInteger(value)) {
        throw new UsageError(`${label}: "${raw}" is not an integer`)
      }
      return value
    }
    case 'null':
      if (raw === 'null' || raw === '') return null
      throw new UsageError(`${label}: "${raw}" is not null`)
    case 'array':
    case 'object': {
      const parsed = tryJson(raw)
      if (parsed === undefined) throw new UsageError(`${label}: expected JSON, got "${raw}"`)
      return parsed
    }
    default:
      break
  }

  // A union (`z.union`, `.nullable()`): the first branch that accepts the line
  // wins, which puts `null` and the scalar branches in the author's own order.
  const branches = node['oneOf']
  if (Array.isArray(branches)) {
    for (const branch of branches) {
      if (!isRecord(branch)) continue
      try {
        return coerce(raw, branch, label)
      } catch {
        continue
      }
    }
    throw new UsageError(`${label}: "${raw}" does not match any accepted type`)
  }
  return parseLoose(raw)
}

/** JSON when it parses as JSON, the raw string otherwise. */
function parseLoose(raw: string): unknown {
  const parsed = tryJson(raw)
  return parsed === undefined ? raw : parsed
}

function tryJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
