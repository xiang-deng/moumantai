/**
 * In-process boot of the composed `moumantai-test` profile.
 *
 * This is the same composition `dsh --profile moumantai-test` mounts — bundle
 * patch layers in `dsh.profile.bundles` order, then the profile's own layer,
 * then overlays — driven through `@deepseek-ai/dsh-app-boot`'s `boot()` instead
 * of the `dsh` launcher, so a test holds the real root `Context` and can talk to
 * every service directly. Everything the launcher does that a test must NOT
 * inherit (process signal handlers, `installFailLoud`'s `process.exit`, the user
 * patch-file watchers) is deliberately left out.
 */
import { createRequire } from 'node:module'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import {
  boot,
  createRuntimeResolution,
  loadProfile,
  PluginPackages,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { ensureDir, removeHome, tempHome } from './home.ts'
import { initTestProfile } from './profile.ts'

const require = createRequire(import.meta.url)

/** Diagnostic prefix on every boot failure this module raises. */
const BIN_NAME = 'moumantai-test'

/** The profile the composition gate and every composition test boot. */
export const TEST_PROFILE = 'moumantai-test'

/** Root config filename inside a profile directory (dsh's `PROFILE_ROOT_FILENAME`). */
const PROFILE_ROOT_FILENAME = 'cordis.yml'

/**
 * The empty entry list every profile tree patches over. Same intent as dsh's
 * own `PROFILE_ROOT_CONFIG`: the whole composition is patch layers, and the file
 * exists only so the Loader has an include root to anchor `baseUrl` at the
 * profile directory.
 */
const PROFILE_ROOT_CONFIG =
  '# moumantai-test profile root — an empty entry list; the tree is patch layers.\n[]\n'

/** The default agent preset the kernel's `agent-presets` row names. */
export const DEFAULT_PRESET_ID = 'mmt-home'

/** What {@link bootTestHost} accepts. */
export interface BootTestHostOptions {
  /** Reuse an existing `$DSH_HOME` (a restart test passes the first boot's home). */
  home?: string
  /** Extra patch layers applied last, after the test overlay. */
  patch?: PatchOptions[]
  /** Environment applied for the boot and restored on dispose. */
  env?: Record<string, string | undefined>
  /**
   * The USER settings layer, written to `<home>/settings.yaml` before boot.
   *
   * One section per namespace, exactly as an operator would write it:
   * `{ 'moumantai-device-server': { pairingRequired: false } }`. This is the
   * layer above the composition `base` (a row's `config:` block, which
   * {@link BootTestHostOptions.patch} still sets), so it is how a test says
   * "the operator turned this off" rather than "the composition shipped it
   * off" — and the only way to exercise the layering `moumantai config show`
   * reports.
   */
  settings?: Record<string, unknown>
  /** Reply the mock LLM route serves once its script queue is empty. */
  reply?: string
  /** Mount `@moumantai/dsh-test-llm` and point the default model at it. Default `true`. */
  mockLlm?: boolean
  /**
   * Keep `home` on disk when this host disposes. Set it on the FIRST boot of a
   * restart test; the second boot (which passes `home`) then cleans up.
   */
  keepHome?: boolean
}

/** A booted in-process host. */
export interface TestHost {
  /** The settled root context — every service, exactly as the launcher would have it. */
  ctx: Context
  /**
   * The isolated `mmt-agent-realm` context where Moumantai's mini-app agents,
   * tools, commands, presets, system prompt, and session persistence live.
   */
  agentCtx: Context
  /** The `$DSH_HOME` this host runs on; pass it back to boot a restart on the same data. */
  home: string
  /** Absolute profile directory (`<home>/profiles/moumantai-test`). */
  profileDir: string
  /** The port the device server listens on — OS-assigned, read back after boot. */
  port: number
  /** Dispose the tree, restore the environment, and remove `home` unless `keepHome`. */
  dispose(): Promise<void>
}

/** Absolute package.json path of the installed `dsh` — `loadProfile`'s first anchor. */
function installAnchor(): string {
  return require.resolve('@deepseek-ai/dsh/package.json')
}

/**
 * Write the default agent preset the kernel's `agent-presets` row names.
 * `dsh-agent-presets` fails loud at MOUNT time on a missing default, so the
 * directory has to exist before any agent is created. `moumantai init` owns
 * this in production (Stage 5 CLI); the test host owns it here. The edit
 * agent's `mmt-edit` ships inside `@moumantai/drafts` and is not written.
 * @param home - the harness home whose `moumantai/presets` root is seeded.
 * @returns the default preset's directory.
 */
export function writeDefaultPreset(home: string): string {
  const dir = ensureDir(path.join(home, 'moumantai', 'presets', DEFAULT_PRESET_ID))
  const file = path.join(dir, 'agent.cordis.yml')
  if (!existsSync(file)) writeFileSync(file, '[]\n', 'utf8')
  const meta = path.join(dir, 'preset.yml')
  if (!existsSync(meta)) {
    writeFileSync(meta, 'name: Moumantai Home\ndescription: Moumantai home agent preset\n', 'utf8')
  }
  return dir
}

/**
 * Write the user settings layer `dsh-settings-file` will load at boot.
 *
 * JSON text into a `.yaml` file on purpose: JSON is valid YAML, the provider
 * derives its format from the extension and parses with the same loader either
 * way, and `@moumantai/test-support` staying free of a YAML dependency to write
 * one flat document is the better trade (the same call `patch.ts` makes about
 * reading the patch files).
 *
 * @param home - the harness home the provider resolves its document under.
 * @param document - one section per namespace, or `undefined` to write nothing.
 */
const LEGACY_SETTINGS_NS: Record<string, string> = {
  'moumantai-device-server': 'mmt-device-server',
  'moumantai-devices': 'mmt-devices',
  'moumantai-registry': 'mmt-registry',
}

function writeSettingsDocument(profileDir: string, document?: Record<string, unknown>): void {
  if (document === undefined) return
  const patches = Object.entries(document).map(([ns, config]) => ({
    id: LEGACY_SETTINGS_NS[ns] ?? ns,
    config,
  }))
  writeFileSync(
    path.join(profileDir, 'cordis.patch.yml'),
    JSON.stringify(patches, undefined, 2),
    'utf8',
  )
}

/** Row ids hosted inside the isolated child `mmt-agent-realm` Context. */
const AGENT_REALM_ROW_IDS = new Set([
  'mmt-session',
  'mmt-sessions',
  'mmt-session-projection',
  'mmt-session-checkpoint-policy',
  'mmt-system-prompt',
  'mmt-tools',
  'mmt-tool-executor-native',
  'mmt-timeout-policy',
  'mmt-agent',
  'mmt-agent-loop',
  'mmt-agent-presets',
  'mmt-preset-home',
  'mmt-preset-edit',
  'mmt-commands',
  'mmt-time-context',
  'mmt-token-meter',
  'mmt-spill-local',
  'mmt-compaction-basic',
  'mmt-tool-result-pruner',
  'mmt-image-offload',
  'mmt-ui-actions',
  'mmt-app-agents',
  'mmt-agent-binding',
  'mmt-delegation',
  'mmt-chat',
])

/** Route patches targeting inner `mmt-agent-realm` rows into its `config.patches`. */
function routeAgentRealmPatches(patches: PatchOptions[]): PatchOptions[] {
  const outer: PatchOptions[] = []
  const inner: PatchOptions[] = []
  for (const patch of patches) {
    if (typeof patch.id === 'string' && AGENT_REALM_ROW_IDS.has(patch.id)) {
      inner.push(patch)
    } else {
      outer.push(patch)
    }
  }
  if (inner.length > 0) {
    outer.push({ id: 'mmt-agent-realm', config: { patches: inner } })
  }
  return outer
}

/** The overlay that turns the shipped composition into a testable one. */
function testOverlay(reply: string, mockLlm: boolean): PatchOptions[] {
  // Pairing off as the row's composition `base`; the device port is not a row
  // key (`MOUMANTAI_PORT` carries it to `mmt-web`), so nothing else belongs here.
  const overlay: PatchOptions[] = [{ id: 'mmt-device-server', config: { pairingRequired: false } }]
  if (mockLlm) {
    overlay.push({
      insert: [
        {
          id: 'mmt-test-llm',
          name: '@moumantai/dsh-test-llm',
          config: { provider: 'mock', reply },
        },
      ],
    })
    overlay.push({ id: 'agent-default-model', config: { provider: 'mock', model: 'mock' } })
  }
  return overlay
}

function restore(saved: Map<string, string | undefined>): void {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * Boot the composed `moumantai-test` profile in this process.
 *
 * @param options - home reuse, extra patches, environment, mock-LLM reply.
 * @returns the settled context plus its home, port, and disposer.
 * @throws the labelled `boot()` error when any row fails to activate.
 */
export async function bootTestHost(options: BootTestHostOptions = {}): Promise<TestHost> {
  const home = options.home ?? tempHome()
  const keep = options.keepHome === true
  const profileDir = path.join(home, 'profiles', TEST_PROFILE)

  const env: Record<string, string | undefined> = {
    DSH_HOME: home,
    // Port 0: `mmt-web` binds an OS-assigned port and reports it as
    // `webServer.port`, read back below. Probing for a free port first and
    // handing it over left a window in which a concurrent test could take it
    // (`EADDRINUSE` under `--maxWorkers=24`).
    MOUMANTAI_PORT: '0',
    // No `MOUMANTAI_PAIRING_REQUIRED`: the row expression it drove is gone
    // (T7.10 / D1). The test overlay sets `pairingRequired: false` as the
    // composition layer, and `options.settings` is the user layer above it.
    MOUMANTAI_DEV: undefined,
    DSH_TELEMETRY_DISABLED: '1',
    ...options.env,
  }
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  let ctx: Context
  try {
    initTestProfile(profileDir)
    writeSettingsDocument(profileDir, options.settings)
    // The `mmt-apps-include` row writes `<profile>/moumantai/apps.cordis.yml`
    // through an atomic `.tmp` rename, which needs the directory to exist.
    // `moumantai init` owns this in production (Stage 5 CLI).
    ensureDir(path.join(profileDir, 'moumantai'))

    const anchor = installAnchor()
    const profile = loadProfile(BIN_NAME, TEST_PROFILE, anchor, home)
    const rootConfig = path.join(profile.dir, PROFILE_ROOT_FILENAME)
    writeFileSync(rootConfig, PROFILE_ROOT_CONFIG, 'utf8')

    // Put `testOverlay` and `options.patch` BEFORE `profile.patches` when
    // `options.settings` was supplied so the profile's own `cordis.patch.yml`
    // stays the user layer above the composition base.
    const overlays: PatchOptions[] = routeAgentRealmPatches([
      ...testOverlay(options.reply ?? 'mock reply', options.mockLlm !== false),
      ...(options.patch ?? []),
    ])
    const patches: PatchOptions[] =
      options.settings !== undefined
        ? [...profile.layers.flatMap((layer) => layer.patches), ...overlays, ...profile.patches]
        : [...profile.layers.flatMap((layer) => layer.patches), ...profile.patches, ...overlays]
    const profileContext: ProfileContext = {
      name: TEST_PROFILE,
      dir: profile.dir,
      patchPath: profile.patchPath,
      installAnchor: anchor,
      startedBundles: profile.layers.map((layer) => layer.packageName),
      cwd: process.cwd(),
      home,
      overlays: [],
      telemetryDisabledEnv: process.env['DSH_TELEMETRY_DISABLED'],
    }
    const resolution = await createRuntimeResolution({
      installAnchor: anchor,
      profile,
      home,
    })
    ctx = await boot(BIN_NAME, rootConfig, structuredClone(patches), async (hostCtx) => {
      hostCtx.provide('profileContext', profileContext)
      await hostCtx.plugin(PluginPackages, { resolution })
    })
  } catch (error) {
    restore(saved)
    if (!keep) removeHome(home)
    throw error
  }

  const booted = ctx
  // Structural: `mmt-web` lives inside `mmt-device-listener`'s isolated
  // `webServer` realm, while `mmtDeviceServer` publishes to root with `.port`.
  const { port } = (booted as unknown as { mmtDeviceServer: { port: number } }).mmtDeviceServer
  const agentCtx = (booted as unknown as { mmtAgentRealm: { ctx: Context } }).mmtAgentRealm.ctx
  let disposed = false
  return {
    ctx: booted,
    agentCtx,
    home,
    profileDir,
    port,
    async dispose() {
      if (disposed) return
      disposed = true
      try {
        await booted.fiber.dispose()
      } finally {
        restore(saved)
        if (!keep) removeHome(home)
      }
    },
  }
}
