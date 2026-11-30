/**
 * Capability → agent-preset derivation.
 *
 * An app package carries **no DSH artefact**. The only thing it may ask for from
 * the agent world is a capability, and this module is the single place that turns
 * a capability into (a) the DSH rows a per-app preset composes and (b) the global
 * tool names that app's agent is allowed to keep after `tools.restrict`.
 *
 * Two probe results shape the design:
 *
 *  - **P1** — a preset directory authored while the host runs is picked up on the
 *    next mount, but every rewrite of `agent.cordis.yml` mints a standing-mount
 *    generation that is never reclaimed while the process lives. So the preset is
 *    written ONCE at install and rewritten only when the capability set changes;
 *    an artifact-only update never touches it.
 *  - **P7** — `tools.restrict({ allow })` may name only tools the scope INHERITS.
 *    An app's own tools and its synthesized `view_*` tools are registered on the
 *    agent's own layer and are structurally exempt, so naming them in the
 *    allow-list throws. {@link allowList} therefore returns global names only.
 *
 * @module @moumantai/runtime/app/presets
 */
import { MoumantaiRuntimeError } from '../errors.ts'
import fs from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import path from 'node:path'
import type { AppCapability } from '@moumantai/app'

/**
 * Preset ids are a DIRECTORY NAME, so they are narrower than loader row ids:
 * `dsh-agent-presets` enforces `^[a-z0-9][a-z0-9-]*$` as a containment boundary.
 * App ids are kebab-case, so `mmt-<appId>` always fits; the guard is here for
 * ids that arrive from somewhere other than a validated manifest.
 */
const PRESET_ID_RE = /^[a-z0-9][a-z0-9-]*$/

/** An id that cannot be a preset directory name. */
export class InvalidPresetIdError extends MoumantaiRuntimeError {
  readonly code = 'INVALID_PRESET_ID'
  constructor(readonly value: string) {
    super(`preset id ${JSON.stringify(value)} must match ${String(PRESET_ID_RE)}`)
    this.name = 'InvalidPresetIdError'
  }
}

/**
 * The agent-preset directory name for one app.
 *
 * @param appId - the wire app id.
 * @returns `mmt-<appId>`.
 * @throws {InvalidPresetIdError} when the result would escape the preset root.
 */
export function presetIdFor(appId: string): string {
  const id = `mmt-${appId}`
  if (!PRESET_ID_RE.test(id)) throw new InvalidPresetIdError(id)
  return id
}

/** One plugin row of a preset composition. Plain data — passed to `agentPresets.register` or YAML. */
export interface DshRow {
  id: string
  name: string
  group?: boolean
  isolate?: Record<string, boolean>
  config?: Record<string, unknown> | readonly DshRow[]
}

/** What one capability buys in the agent world. */
export interface CapabilityGrantRows {
  /** DSH rows composed into the app's preset. */
  rows: readonly DshRow[]
  /** Global tool names the app's agent keeps after `tools.restrict({ allow })`. */
  globalTools: readonly string[]
}

/** A capability the SDK does not define; refused at install rather than ignored. */
export class UnknownCapabilityError extends MoumantaiRuntimeError {
  readonly code = 'UNKNOWN_CAPABILITY'
  constructor(readonly capability: string) {
    super(`unknown capability ${JSON.stringify(capability)}`)
    this.name = 'UnknownCapabilityError'
  }
}

/**
 * The capability map, keyed by the names `@moumantai/app`'s `APP_CAPABILITIES`
 * declares. A capability with no agent-world consequence maps to empty lists —
 * it is a runtime facade (`http`'s client, the asset cache, secrets) and the entry
 * is what proves the capability is KNOWN.
 *
 * `http` is the one that also reaches the model: an app granted it may have its
 * agent fetch a page, through DSH's own anonymous-fetch provider rather than the
 * app's budgeted client.
 */
export const CAPABILITY_ROWS: Record<AppCapability, CapabilityGrantRows> = {
  http: {
    rows: [
      {
        id: 'web-group',
        name: 'cordis:group',
        group: true,
        isolate: { web: true },
        config: [
          { id: 'web', name: '@deepseek-ai/dsh-web', config: { fetchProvider: 'http' } },
          { id: 'web-fetch-http', name: '@deepseek-ai/dsh-web-fetch-http' },
          {
            id: 'tool-web',
            name: '@deepseek-ai/dsh-tool-web',
            config: { fetch: true, search: false },
          },
        ],
      },
    ],
    globalTools: ['web_fetch'],
  },
  assets: { rows: [], globalTools: [] },
  credentials: { rows: [], globalTools: [] },
  notifications: { rows: [], globalTools: [] },
  background: { rows: [], globalTools: [] },
}

/**
 * Look one capability up, refusing an unknown name.
 *
 * @param capability - the capability an app manifest requested.
 * @returns its rows and global tool names.
 * @throws {UnknownCapabilityError} when the SDK defines no such capability.
 */
function capabilityRows(capability: string): CapabilityGrantRows {
  const entry = (CAPABILITY_ROWS as Record<string, CapabilityGrantRows | undefined>)[capability]
  if (!entry) throw new UnknownCapabilityError(capability)
  return entry
}

/**
 * The DSH rows one grant set composes, de-duplicated by row id and in capability
 * order.
 *
 * @param grants - granted capabilities.
 * @returns the composition rows.
 * @throws {UnknownCapabilityError} for an unknown capability.
 */
export function presetRows(grants: readonly string[]): DshRow[] {
  const byId = new Map<string, DshRow>()
  for (const cap of grants) {
    for (const row of capabilityRows(cap).rows) {
      if (!byId.has(row.id)) byId.set(row.id, row)
    }
  }
  return [...byId.values()]
}

/**
 * The `tools.restrict({ allow })` list for one grant set: **global** DSH tool
 * names only.
 *
 * An empty result means the app's agent should see no inherited global at all.
 * The caller must not turn that into `restrict({ allow: [] })` — an empty filter
 * is rejected at this pin — but into a `deny` of the live restrictable set (P7).
 *
 * @param grants - granted capabilities.
 * @returns sorted, de-duplicated global tool names.
 * @throws {UnknownCapabilityError} for an unknown capability.
 */
export function allowList(grants: readonly string[]): string[] {
  const names = new Set<string>()
  for (const cap of grants) for (const tool of capabilityRows(cap).globalTools) names.add(tool)
  return [...names].sort()
}

/** What one app's preset directory holds. */
export interface PresetSpec {
  displayName: string
  description: string
  grants: readonly string[]
}

/** The outcome of a {@link writePreset} call. */
export interface PresetWriteResult {
  /** The preset id — the directory name `agentPresets` discovers. */
  presetId: string
  /** Absolute path of the preset directory. */
  dir: string
  /** Whether `agent.cordis.yml` was (re)written. `false` = the generation was preserved. */
  written: boolean
  /** The capability set the composition on disk now reflects. */
  capabilities: string[]
}

/** The composition file `dsh-agent-presets` discovers a directory by. */
const COMPOSITION_FILE = 'agent.cordis.yml'
/** The optional display-metadata file beside it. */
const METADATA_FILE = 'preset.yml'

/**
 * Write (or deliberately keep) one app's preset directory.
 *
 * The composition is rewritten only when the capability set differs from
 * `previousCapabilities`, because every rewrite leaks a standing-mount
 * generation (P1). Display metadata is cheap and has no generation, so it is
 * kept current unconditionally.
 *
 * @param root - the `agentPresets` root, i.e. `$DSH_HOME/moumantai/presets`.
 * @param appId - the app the preset belongs to.
 * @param spec - display text and the granted capabilities.
 * @param previousCapabilities - the set the composition on disk was generated
 * from; `undefined` forces a write (first install, or an unknown history).
 * @returns what was written.
 */
export async function writePreset(
  root: string,
  appId: string,
  spec: PresetSpec,
  previousCapabilities?: readonly string[],
): Promise<PresetWriteResult> {
  const presetId = presetIdFor(appId)
  const dir = path.join(root, presetId)
  const composition = path.join(dir, COMPOSITION_FILE)
  const capabilities = [...spec.grants]
  const unchanged =
    previousCapabilities !== undefined &&
    fs.existsSync(composition) &&
    sameSet(previousCapabilities, capabilities)

  fs.mkdirSync(dir, { recursive: true })
  // Atomic, because `dsh-agent-presets` reads this directory on its own
  // schedule — it re-scans on the next `list()`/`resolve()` (P1), which can
  // land between two `writeFileSync` calls. A half-written `agent.cordis.yml`
  // is a YAML parse error that takes the app's agent down, and the preset is
  // deliberately never rewritten afterwards (every rewrite leaks a standing
  // mount generation), so the broken state would persist until reinstall.
  await writeFileAtomic(path.join(dir, METADATA_FILE), renderMetadata(spec), { mode: 0o644 })
  if (unchanged) return { presetId, dir, written: false, capabilities }
  await writeFileAtomic(composition, renderEntryList(presetRows(capabilities)), { mode: 0o644 })
  return { presetId, dir, written: true, capabilities }
}

/**
 * Delete one app's preset directory.
 *
 * @param root - the `agentPresets` root.
 * @param appId - the app whose preset to remove.
 * @returns whether a directory existed.
 */
export function removePreset(root: string, appId: string): boolean {
  const dir = path.join(root, presetIdFor(appId))
  if (!fs.existsSync(dir)) return false
  fs.rmSync(dir, { recursive: true, force: true })
  return true
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const left = [...a].sort()
  const right = [...b].sort()
  return left.every((v, i) => v === right[i])
}

function renderMetadata(spec: PresetSpec): string {
  const lines = [`name: ${scalar(spec.displayName)}`]
  if (spec.description) lines.push(`description: ${scalar(spec.description)}`)
  return `${lines.join('\n')}\n`
}

/**
 * Render a preset composition as the loader's entry-list YAML.
 *
 * Hand-rolled rather than taken from a YAML library: the value space is fixed
 * (strings, numbers, booleans, and one level of plain objects), the mini-app
 * plane takes no dependency for it, and `!!js` — which a library round-trip would
 * have to preserve — is deliberately never emitted here.
 *
 * @param rows - the composition rows.
 * @returns the file contents, ending in a newline.
 */
export function renderEntryList(rows: readonly DshRow[], indent = ''): string {
  if (rows.length === 0) return '[]\n'
  const out: string[] = []
  for (const row of rows) {
    out.push(`${indent}- id: ${scalar(row.id)}`)
    out.push(`${indent}  name: ${scalar(row.name)}`)
    if (row.group === true) out.push(`${indent}  group: true`)
    if (row.isolate && Object.keys(row.isolate).length > 0) {
      out.push(`${indent}  isolate:`)
      for (const [key, value] of Object.entries(row.isolate)) {
        out.push(`${indent}    ${key}: ${scalar(value)}`)
      }
    }
    const config = row.config
    if (Array.isArray(config)) {
      if (config.length === 0) {
        out.push(`${indent}  config: []`)
      } else {
        out.push(`${indent}  config:`)
        out.push(renderEntryList(config, `${indent}    `).replace(/\n$/, ''))
      }
    } else if (config && Object.keys(config).length > 0) {
      out.push(`${indent}  config:`)
      for (const [key, value] of Object.entries(config)) {
        out.push(`${indent}    ${key}: ${scalar(value)}`)
      }
    }
  }
  return `${out.join('\n')}\n`
}

/** Quote a scalar the way the entry-list dialect needs; refuse anything unmappable. */
function scalar(value: unknown): string {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value !== 'string') {
    throw new TypeError(
      `preset composition values must be string, number or boolean; got ${typeof value}`,
    )
  }
  return `'${value.replace(/'/g, "''")}'`
}
