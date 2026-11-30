/**
 * "Which model will run, and does it have a credential?", answered without
 * asking anything.
 *
 * `moumantai init` finishes by saying whether the host will be able to reach a
 * model, because the alternative — a profile that initializes cleanly and then
 * fails on the first message — is the single most common way a fresh install
 * looks broken. It must stay NON-interactive: `init` is scripted in CI and run
 * over ssh, so it reports and never prompts. `moumantai auth <provider>` is the
 * command that asks.
 *
 * It mirrors what the booted tree resolves, from the same files and with the
 * same parsers DSH uses for them:
 *
 *  - the kernel bundle's `cordis.patch.yml` (`yaml`) is the composition base:
 *    which provider routes exist, the reference each reads (`apiKeyEnv`), and
 *    the `agent-default-model` row's provider and model. Its `!!js` tags only
 *    raise parser warnings; the expressions come back as their source text and
 *    are never evaluated;
 *  - `$DSH_HOME/settings.yaml` (legacy pre-0.2.2 homes not yet imported on
 *    boot), `$DSH_HOME/cordis.patch.yml`, and `<profileDir>/cordis.patch.yml`
 *    (where DSH 0.2.2's `dsh-settings` / `dsh-config-editor` saves
 *    `agent-default-model` and `llm-pi-ai.providers` edits) are layered in
 *    DSH's precedence order;
 *  - `$DSH_HOME/.credentials.yaml` goes through `dsh-credentials-local`'s own
 *    `parseCredentialsDocument`, so a document this reports on is one the host
 *    would accept. Stored references under `refs:` take precedence over
 *    inherited environment variables (DSH 0.2.2 `stored-credentials-precedence`).
 *    That parser necessarily sees the values; this module keeps only the KEYS
 *    of `records:` (`llm-pi-ai/<provider>`, what a login writes) and `refs:`
 *    (`OPENCODE_API_KEY`, what the Models page and `apiKeyEnv` resolve), and
 *    lets the rest go out of scope. A document the parser refuses is reported
 *    in `problems` — its diagnostics never quote a value — rather than failing
 *    `init`.
 *
 * @module @moumantai/cli/credentials-check
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parseDocument } from 'yaml'
import { parseCredentialsDocument } from '@deepseek-ai/dsh-credentials-local'

const require = createRequire(import.meta.url)

/** One model route and whether a credential for it is present. */
export interface CredentialStatus {
  /** The pi-ai provider id (`anthropic`), or the plugin scope for a direct route. */
  provider: string
  /** The credential record key a login writes (`llm-pi-ai/anthropic`), when there is one. */
  key?: string
  /** The credential reference this route reads (`apiKeyEnv`), when it declares one. */
  envVar?: string
  /** Where the credential was found (`credentials-file`: a record, or a reference under `refs:`). */
  source: 'env' | 'credentials-file' | 'none'
}

/** The model a new agent will use, and where that choice came from. */
export interface EffectiveModel {
  provider: string
  model: string
  /** `settings`: overridden in profile/home `cordis.patch.yml` (or legacy `settings.yaml`); `kernel`: the bundle's base. */
  source: 'settings' | 'kernel'
  /** Whether the route for {@link provider} has a credential. */
  configured: boolean
}

/** The whole report. */
export interface CredentialReport {
  /** The kernel patch file the routes were read from. */
  patchFile?: string
  /** The user settings/patch file that supplied the active model override, when any. */
  settingsFile?: string
  /** `$DSH_HOME/.credentials.yaml`, whether or not it exists. */
  credentialsFile: string
  /** One row per route, in composition order. */
  routes: CredentialStatus[]
  /** Whether at least one route has a credential. */
  anyConfigured: boolean
  /** The model in effect, when the kernel names a default. */
  model?: EffectiveModel
  /** A home document the host would refuse to read, one line each. */
  problems: string[]
}

/** A parsed mapping, loosely typed: these documents are user-edited. */
type Mapping = Record<string, unknown>

/**
 * The kernel bundle's row list, if it can be resolved.
 * @returns the absolute path, or `undefined` when the bundle is not installed.
 */
export function kernelPatchFile(): string | undefined {
  try {
    return require.resolve('@moumantai/dsh-kernel/cordis.patch.yml')
  } catch {
    return undefined
  }
}

function asMapping(value: unknown): Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Mapping)
    : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Parse one YAML document to plain data. Warnings (the kernel's `!!js` tags)
 * are not failures; an error is.
 * @throws the first parse error.
 */
function parseYaml(text: string): unknown {
  const document = parseDocument(text)
  const [error] = document.errors
  if (error !== undefined) throw error
  return document.toJS()
}

/** Shallowly merge plain mappings recursively, matching DSH's `mergeLayers`. */
function mergeMappings(under: Mapping, over: Mapping): Mapping {
  const out: Mapping = { ...under }
  for (const [key, value] of Object.entries(over)) {
    const existing = out[key]
    if (
      typeof existing === 'object' &&
      existing !== null &&
      !Array.isArray(existing) &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      out[key] = mergeMappings(existing as Mapping, value as Mapping)
    } else if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

/** Every row the kernel patch inserts, by id. */
function kernelRows(patchYaml: string): Map<string, Mapping> {
  const rows = new Map<string, Mapping>()
  const patches = patchYaml === '' ? [] : parseYaml(patchYaml)
  for (const patch of Array.isArray(patches) ? patches : []) {
    const insert = asMapping(patch)['insert']
    for (const row of Array.isArray(insert) ? insert : []) {
      const id = asString(asMapping(row)['id'])
      if (id !== undefined) rows.set(id, asMapping(row))
    }
  }
  return rows
}

/** Extract per-row `config` patches from a `cordis.patch.yml` document (both `id` updates and `insert` rows). */
function patchConfigs(patchYaml: string): Map<string, Mapping> {
  const configs = new Map<string, Mapping>()
  const patches = patchYaml.trim() === '' ? [] : parseYaml(patchYaml)
  for (const patch of Array.isArray(patches) ? patches : []) {
    const entry = asMapping(patch)
    const id = asString(entry['id'])
    const config = asMapping(entry['config'])
    if (id !== undefined && Object.keys(config).length > 0) {
      configs.set(id, mergeMappings(configs.get(id) ?? {}, config))
    }
    const insert = entry['insert']
    for (const row of Array.isArray(insert) ? insert : []) {
      const rowMap = asMapping(row)
      const rowId = asString(rowMap['id'])
      const rowCfg = asMapping(rowMap['config'])
      if (rowId !== undefined && Object.keys(rowCfg).length > 0) {
        configs.set(rowId, mergeMappings(configs.get(rowId) ?? {}, rowCfg))
      }
    }
  }
  return configs
}

/** The `config` block of one kernel row. */
function rowConfig(rows: Map<string, Mapping>, id: string): Mapping {
  return asMapping(rows.get(id)?.['config'])
}

/** The pi-ai provider ids the kernel configures, in file order. */
export function piAiProviders(patchYaml: string): string[] {
  return Object.keys(asMapping(rowConfig(kernelRows(patchYaml), 'llm-pi-ai')['providers']))
}

/** Every `apiKeyEnv` the kernel declares, in file order. */
export function apiKeyEnvVars(patchYaml: string): string[] {
  const out: string[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit)
    else if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'apiKeyEnv' && typeof child === 'string') out.push(child)
        else visit(child)
      }
    }
  }
  for (const row of kernelRows(patchYaml).values()) visit(row)
  return out
}

/**
 * The keys stored in one section of a credentials document, parsed the way the
 * host's credentials provider parses it.
 *
 * @param file - `$DSH_HOME/.credentials.yaml`.
 * @param section - `records` (`<scope>/<id>` keys a login writes) or `refs`
 *   (reference names such as `OPENCODE_API_KEY`, which the Models page writes).
 * @returns the keys; empty when the file is absent.
 * @throws when `dsh-credentials-local` would refuse the document.
 */
export function storedCredentialKeys(
  file: string,
  section: 'records' | 'refs' = 'records',
): string[] {
  if (!existsSync(file)) return []
  return [...parseCredentialsDocument(readFileSync(file, 'utf8'), file)[section].keys()]
}

/**
 * Report which model routes have a credential, and which model is in effect.
 *
 * @param home - the harness home holding `.credentials.yaml` and optional home-level overrides.
 * @param env - the environment whose `apiKeyEnv` variables are checked.
 * @param profileDir - optional active profile directory holding `cordis.patch.yml`.
 * @returns the report.
 */
export function checkCredentials(
  home: string,
  env: Record<string, string | undefined>,
  profileDir?: string,
): CredentialReport {
  const problems: string[] = []
  const credentialsFile = path.join(home, '.credentials.yaml')
  const patchFile = kernelPatchFile()
  const yaml =
    patchFile !== undefined && existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
  const rows = kernelRows(yaml)

  let records = new Set<string>()
  let refs = new Set<string>()
  try {
    records = new Set(storedCredentialKeys(credentialsFile, 'records'))
    refs = new Set(storedCredentialKeys(credentialsFile, 'refs'))
  } catch (error) {
    problems.push(messageOf(error))
  }

  // Layer user overrides in DSH precedence order: legacy `$DSH_HOME/settings.yaml`
  // (un-migrated pre-0.2.2 homes) → `$DSH_HOME/cordis.patch.yml` → `<profileDir>/cordis.patch.yml`.
  let userProviders: Mapping = {}
  let userModel: Mapping = {}
  let modelSourceFile: string | undefined

  const legacySettingsFile = path.join(home, 'settings.yaml')
  try {
    if (existsSync(legacySettingsFile)) {
      const legacy = asMapping(parseYaml(readFileSync(legacySettingsFile, 'utf8')))
      const legacyProviders = asMapping(asMapping(legacy['llm-pi-ai'])['providers'])
      if (Object.keys(legacyProviders).length > 0) {
        userProviders = mergeMappings(userProviders, legacyProviders)
      }
      const legacyModel = asMapping(legacy['agent-default-model'])
      if (
        asString(legacyModel['provider']) !== undefined ||
        asString(legacyModel['model']) !== undefined
      ) {
        userModel = mergeMappings(userModel, legacyModel)
        modelSourceFile = legacySettingsFile
      }
    }
  } catch (error) {
    problems.push(`settings: ${legacySettingsFile}: ${messageOf(error)}`)
  }

  const patchLayers = [
    path.join(home, 'cordis.patch.yml'),
    ...(profileDir !== undefined ? [path.join(profileDir, 'cordis.patch.yml')] : []),
  ]
  for (const layerFile of patchLayers) {
    if (!existsSync(layerFile)) continue
    try {
      const configs = patchConfigs(readFileSync(layerFile, 'utf8'))
      const layerProviders = asMapping(configs.get('llm-pi-ai')?.['providers'])
      if (Object.keys(layerProviders).length > 0) {
        userProviders = mergeMappings(userProviders, layerProviders)
      }
      const layerModel = configs.get('agent-default-model')
      if (
        layerModel !== undefined &&
        (asString(layerModel['provider']) !== undefined ||
          asString(layerModel['model']) !== undefined)
      ) {
        userModel = mergeMappings(userModel, layerModel)
        modelSourceFile = layerFile
      }
    } catch (error) {
      problems.push(`settings: ${layerFile}: ${messageOf(error)}`)
    }
  }

  // DSH 0.2.2 resolves stored `.credentials.yaml` references before ambient env vars.
  const sourceOf = (envVar: string | undefined): CredentialStatus['source'] =>
    envVar === undefined
      ? 'none'
      : refs.has(envVar)
        ? 'credentials-file'
        : (env[envVar] ?? '') !== ''
          ? 'env'
          : 'none'

  // Kernel routes first, then any route the user layer declares on top; the
  // user layer's fields win per provider, as `mergeLayers` has it.
  const kernelProviders = asMapping(rowConfig(rows, 'llm-pi-ai')['providers'])
  const routes: CredentialStatus[] = []
  for (const provider of new Set([
    ...Object.keys(kernelProviders),
    ...Object.keys(userProviders),
  ])) {
    const key = `llm-pi-ai/${provider}`
    const envVar =
      asString(asMapping(userProviders[provider])['apiKeyEnv']) ??
      asString(asMapping(kernelProviders[provider])['apiKeyEnv'])
    const source = records.has(key) ? 'credentials-file' : sourceOf(envVar)
    routes.push({ provider, key, source, ...(envVar === undefined ? {} : { envVar }) })
  }
  // Direct (non-pi-ai) routes contribute only their environment variable.
  const claimed = new Set(routes.map((r) => r.envVar).filter((v): v is string => v !== undefined))
  for (const envVar of apiKeyEnvVars(yaml)) {
    if (claimed.has(envVar)) continue
    routes.push({
      provider: envVar
        .toLowerCase()
        .replace(/_api_key$/, '')
        .replace(/_/g, '-'),
      envVar,
      source: sourceOf(envVar),
    })
  }

  const model = effectiveModel(rowConfig(rows, 'agent-default-model'), userModel, routes)
  return {
    ...(patchFile === undefined ? {} : { patchFile }),
    ...(modelSourceFile === undefined ? {} : { settingsFile: modelSourceFile }),
    credentialsFile,
    routes,
    anyConfigured: routes.some((r) => r.source !== 'none'),
    ...(model === undefined ? {} : { model }),
    problems,
  }
}

/**
 * The model a new agent gets: the kernel's `agent-default-model` row config as
 * the base, with the `agent-default-model` section of `settings.yaml` merged
 * over it key by key — the precedence `dsh-agent-default-model` gets from
 * `ctx.settings.installSection`.
 */
function effectiveModel(
  base: Mapping,
  user: Mapping,
  routes: readonly CredentialStatus[],
): EffectiveModel | undefined {
  const chosen = { provider: asString(user['provider']), model: asString(user['model']) }
  const provider = chosen.provider ?? asString(base['provider'])
  const model = chosen.model ?? asString(base['model'])
  if (provider === undefined || model === undefined) return undefined
  const route = routes.find((r) => r.provider === provider)
  return {
    provider,
    model,
    source: chosen.provider !== undefined || chosen.model !== undefined ? 'settings' : 'kernel',
    configured: route !== undefined && route.source !== 'none',
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
