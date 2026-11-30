/**
 * Composition-shape gate for the two core patch bundles (`@moumantai/dsh-kernel`
 * and `@moumantai/dsh-plugin`).
 *
 * Parses both YAML patch files (`scripts/lib/patch-yaml.mjs`) and asserts on
 * rows, config values, and structural `cordis:group` isolation boundaries:
 *   - `dsh-kernel` holds shared host infrastructure only (LLM, credentials,
 *     attachments, settings, storage) — zero session/agent/tool rows.
 *   - `dsh-plugin` isolates its mini-app agent/session plane (`mmt-agent-realm`),
 *     its device WebSocket listener (`mmt-device-listener`), and its loopback
 *     CLI admin listener (`mmt-admin`) so it composes cleanly on EITHER
 *     `@moumantai/dsh-kernel` (standalone) OR `dsh-base` + `dsh-web-app` (DSH
 *     Desktop / Web).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { JsExpression, at, loadPatchFile, rowsOf } from './lib/patch-yaml.mjs'

const KERNEL_FILE = resolve('packages/dsh-kernel/cordis.patch.yml')
const PLUGIN_FILE = resolve('packages/dsh-plugin/cordis.patch.yml')
const AGENT_REALM_FILE = resolve('packages/dsh-plugin/agent-realm.cordis.yml')

const kernelPatches = loadPatchFile(KERNEL_FILE)
const pluginPatches = loadPatchFile(PLUGIN_FILE)
const agentRealmPatches = loadPatchFile(AGENT_REALM_FILE)
const kernelRows = rowsOf(kernelPatches)
const pluginRows = rowsOf(pluginPatches)
const agentRealmRows = rowsOf(agentRealmPatches)
const kernelPkg = JSON.parse(readFileSync(resolve('packages/dsh-kernel/package.json'), 'utf8'))
const pluginPkg = JSON.parse(readFileSync(resolve('packages/dsh-plugin/package.json'), 'utf8'))

const failures = []
const fail = (message) => failures.push(message)

/** The plugin spec a row mounts, or `undefined`. */
const nameOf = (rows, id) => {
  const row = rows.get(id)
  return typeof row?.name === 'string' ? row.name : undefined
}

/** Assert a row exists and mounts `name`. */
function requireRow(label, rows, id, name) {
  const actual = nameOf(rows, id)
  if (actual === undefined) fail(`${label} missing row \`${id}\` (expected name ${name})`)
  else if (actual !== name) fail(`${label} row \`${id}\` mounts ${actual}, expected ${name}`)
}

/** Assert a config value, comparing `!!js` rows on their expression text. */
function requireConfig(label, rows, id, path, expected) {
  const row = rows.get(id)
  if (row === undefined) {
    fail(`${label} missing row \`${id}\` (cannot check ${path.join('.')})`)
    return
  }
  const actual = at(row, 'config', ...path)
  const seen = actual instanceof JsExpression ? actual.js : actual
  if (seen !== expected) {
    fail(
      `${label} row \`${id}\`.config.${path.join('.')} is ${JSON.stringify(seen)}, expected ${JSON.stringify(expected)}`,
    )
  }
}

// ---------------------------------------------------------------------------
// Kernel: shared host infrastructure only
// ---------------------------------------------------------------------------
const KERNEL_REQUIRED = [
  ['@deepseek-ai/dsh-llm-deepseek-api-key', 'llm-deepseek'],
  ['@deepseek-ai/dsh-llm-pi-ai', 'llm-pi-ai'],
  ['@deepseek-ai/dsh-deepseek-llm-api-extensions', 'deepseek-llm-api-extensions'],
  ['@deepseek-ai/dsh-authorization', 'authorization'],
  ['@deepseek-ai/dsh-attachment-local', 'attachment-local'],
  ['@deepseek-ai/dsh-hmr', 'hmr'],
  ['@deepseek-ai/dsh-config-editor', 'config-editor'],
  ['@deepseek-ai/dsh-settings', 'settings'],
  ['@deepseek-ai/cordis-plugin-logger-console', 'logger-console'],
]
for (const [name, id] of KERNEL_REQUIRED) {
  if (!kernelPkg.dependencies?.[name]) fail(`dsh-kernel missing dependency ${name}`)
  requireRow('dsh-kernel', kernelRows, id, name)
}

// The default LLM route (plan §1.7). `deepseek-official` and `anthropic` are
// selectable in settings.yaml; the DEFAULT stays pi-ai `opencode-go`.
requireConfig('dsh-kernel', kernelRows, 'agent-default-model', ['provider'], 'opencode-go')
requireConfig('dsh-kernel', kernelRows, 'agent-default-model', ['model'], 'deepseek-v4.1-flash')

// P14: pi-ai publishes the Anthropic OAuth flow only when the route is configured.
if (at(kernelRows.get('llm-pi-ai'), 'config', 'providers', 'anthropic') === undefined) {
  fail('dsh-kernel row `llm-pi-ai` has no `providers.anthropic` route (plan §1.7, P14)')
}

// OpenCode Go answers 400 MissingSessionID when `x-opencode-session` is absent.
const OPENCODE_SESSION = at(
  kernelRows.get('llm-pi-ai'),
  'config',
  'providers',
  'opencode-go',
  'headers',
  'x-opencode-session',
)
if (OPENCODE_SESSION?.js !== 'globalThis.crypto.randomUUID()') {
  fail(
    'dsh-kernel row `llm-pi-ai` must send a per-process `x-opencode-session` on the ' +
      'opencode-go route (`!!js globalThis.crypto.randomUUID()`); found: ' +
      String(OPENCODE_SESSION),
  )
}

// ---------------------------------------------------------------------------
// Plugin: dedicated child-Context agent realm, isolated device & admin listeners
// ---------------------------------------------------------------------------
requireRow('dsh-plugin', pluginRows, 'mmt-agent-realm', '@moumantai/dsh-plugin/agent-realm')

const AGENT_REALM_DSH_REQUIRED = [
  ['@deepseek-ai/dsh-session', 'mmt-session'],
  ['@deepseek-ai/dsh-session-persistence-jsonl', 'mmt-sessions'],
  ['@deepseek-ai/dsh-session-projection', 'mmt-session-projection'],
  ['@deepseek-ai/dsh-session-checkpoint-policy', 'mmt-session-checkpoint-policy'],
  ['@deepseek-ai/dsh-system-prompt', 'mmt-system-prompt'],
  ['@deepseek-ai/dsh-tools', 'mmt-tools'],
  ['@deepseek-ai/dsh-tool-executor-native', 'mmt-tool-executor-native'],
  ['@deepseek-ai/dsh-tool-call-timeout-policy', 'mmt-timeout-policy'],
  ['@deepseek-ai/dsh-agent', 'mmt-agent'],
  ['@deepseek-ai/dsh-agent-loop', 'mmt-agent-loop'],
  ['@deepseek-ai/dsh-llm-retry', 'mmt-llm-retry'],
  ['@deepseek-ai/dsh-agent-preset-registry', 'mmt-agent-presets'],
  ['@deepseek-ai/dsh-agent-preset', 'mmt-preset-home'],
  ['@deepseek-ai/dsh-agent-preset', 'mmt-preset-edit'],
  ['@deepseek-ai/dsh-commands', 'mmt-commands'],
  ['@deepseek-ai/dsh-time-context', 'mmt-time-context'],
  ['@deepseek-ai/dsh-token-meter', 'mmt-token-meter'],
  ['@deepseek-ai/dsh-spill-local', 'mmt-spill-local'],
  ['@deepseek-ai/dsh-compaction-basic', 'mmt-compaction-basic'],
  ['@deepseek-ai/dsh-compaction-tool-result-pruner', 'mmt-tool-result-pruner'],
  ['@deepseek-ai/dsh-compaction-image-offload', 'mmt-image-offload'],
]
for (const [name, id] of AGENT_REALM_DSH_REQUIRED) {
  if (!pluginPkg.dependencies?.[name]) fail(`dsh-plugin missing dependency ${name}`)
  requireRow('agent-realm', agentRealmRows, id, name)
}

requireConfig(
  'agent-realm',
  agentRealmRows,
  'mmt-sessions',
  ['root'],
  "dshHomePath('moumantai/sessions')",
)
requireConfig('agent-realm', agentRealmRows, 'mmt-agent-presets', ['default'], 'mmt-home')
requireConfig('agent-realm', agentRealmRows, 'mmt-preset-home', ['id'], 'mmt-home')
requireConfig('agent-realm', agentRealmRows, 'mmt-preset-edit', ['id'], 'mmt-edit')

// Device listener: isolated webServer so it composes cleanly alongside dsh-web-app.
requireRow('dsh-plugin', pluginRows, 'mmt-device-listener', 'cordis:group')
const deviceListener = pluginRows.get('mmt-device-listener')
if (deviceListener?.group !== true) {
  fail('dsh-plugin row `mmt-device-listener` must set `group: true`')
}
if (at(deviceListener, 'isolate', 'webServer') !== true) {
  fail('dsh-plugin row `mmt-device-listener` must set `isolate: { webServer: true }`')
}
requireRow('dsh-plugin', pluginRows, 'mmt-web', '@deepseek-ai/dsh-host-webserver')
requireConfig(
  'dsh-plugin',
  pluginRows,
  'mmt-web',
  ['host'],
  "process.env.MOUMANTAI_HOST || '127.0.0.1'",
)
requireRow('dsh-plugin', pluginRows, 'mmt-device-server', '@moumantai/device-server')
requireRow('dsh-plugin', pluginRows, 'mmt-voice', '@moumantai/device-server/voice')
if (pluginRows.get('mmt-voice')?.disabled !== undefined) {
  fail(
    'dsh-plugin row `mmt-voice` must not be gated: the mock audio service is the keyless default',
  )
}
requireRow('dsh-plugin', pluginRows, 'mmt-apps-include', 'cordis:include')
requireConfig('dsh-plugin', pluginRows, 'mmt-apps-include', ['path'], './moumantai/apps.cordis.yml')
requireRow('dsh-plugin', pluginRows, 'mmt-installer', '@moumantai/runtime/app-installer')
requireConfig('dsh-plugin', pluginRows, 'mmt-installer', ['includeRow'], 'mmt-apps-include')
requireRow('dsh-plugin', pluginRows, 'mmt-registry', '@moumantai/runtime/registry')

// Admin realm: isolated loopback webServer (P13).
requireRow('dsh-plugin', pluginRows, 'mmt-admin', 'cordis:group')
requireRow('dsh-plugin', pluginRows, 'mmt-admin-web', '@deepseek-ai/dsh-host-webserver')
requireConfig('dsh-plugin', pluginRows, 'mmt-admin-web', ['host'], '127.0.0.1')
requireRow('dsh-plugin', pluginRows, 'mmt-admin-api', '@moumantai/device-server/admin')
const admin = pluginRows.get('mmt-admin')
if (admin?.group !== true) fail('dsh-plugin row `mmt-admin` must set `group: true` (P13)')
if (at(admin, 'isolate', 'webServer') !== true) {
  fail('dsh-plugin row `mmt-admin` must set `isolate: { webServer: true }` (P13)')
}

// Neither core bundle layers dsh-base directly.
for (const [label, rows] of [
  ['dsh-kernel', kernelRows],
  ['dsh-plugin', pluginRows],
  ['agent-realm', agentRealmRows],
]) {
  for (const [id, row] of rows) {
    if (row.name === '@deepseek-ai/dsh-base') fail(`${label} row \`${id}\` layers dsh-base`)
  }
}

if (failures.length) {
  for (const message of failures) console.error(message)
  console.error(`\n${failures.length} composition-shape violation(s)`)
  process.exit(1)
}

console.log(
  `dsh graph ok (${kernelRows.size} kernel rows, ${pluginRows.size} plugin rows, ${agentRealmRows.size} agent-realm rows, parsed)`,
)
