/**
 * Composition gate.
 *
 * Boots a throwaway DSH profile (`moumantai-test`) against the BUILT `lib/`
 * output of this checkout — plain Node, no TS loader anywhere on the product
 * path — and proves three things:
 *
 *   1. `--dump-config` composes, mounts no forbidden plugin family, and carries
 *      the device-server keep-alive row.
 *   2. Every loader entry reaches `active`, except the two rows that are
 *      SUPPOSED to be off (`EXPECTED_DISABLED`). A diagnostic row
 *      (`scripts/diag-plugin`, mounted through `--patch`) walks the loader
 *      entry tree once it stops moving and prints one JSON line.
 *   3. The device server actually listens while the host is up. The child binds
 *      port 0 and the gate reads the bound port off the device server's own
 *      log line: a port picked here and handed over could be taken in between.
 *   4. The agent presets keep the file tools where they belong: the shipped
 *      `mmt-edit` composes exactly DSH's sandboxed file stack, every service of
 *      it behind its group's `isolate` realm, and neither `mmt-home` nor any
 *      preset derived for an app (`CAPABILITY_ROWS`) carries one of those rows.
 *
 * Rules 2 and 3 run twice, as two `LEGS`: the default boot, and a
 * `MOUMANTAI_DEV=1` boot (`moumantai dev`) in which the two dev rows must be
 * `active` too — otherwise a dev row that stopped mounting would sit behind its
 * own exemption forever. Every host gets an env with `MOUMANTAI_*` scrubbed and
 * only the leg's own values set, so an ambient `MOUMANTAI_DEV=1` in the shell
 * cannot flip the default leg's result.
 *
 * Rule 2 used to accept `disabled` for ANY row, which made the gate blind to
 * the failure it exists to catch: a row that stops mounting — because someone
 * disabled it, or because its `disabled: !!js …` expression started evaluating
 * true — reported green. It now needs an explicit reason to be off.
 *
 * The row roster is checked from two directions on purpose. `moumantaiRowIds()`
 * (the same function `moumantai auth` uses to disable the host rows) reads the
 * composition, so a row ADDED to a bundle is covered without editing this file;
 * `REQUIRED_ROWS` is hard-coded, so a row DELETED from a bundle cannot take its
 * own assertion with it.
 *
 * Usage: `node --import tsx scripts/verify-dsh-composition.ts [--patch <file>]`.
 * The `--patch` layers are appended last, after the diagnostic row — that is how
 * the gate's own mutation proof disables a row and expects exit 1.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  dshArgv,
  initCompanionProfile,
  initMoumantaiProfile,
  moumantaiRowIds,
  REPO_ROOT,
} from '@moumantai/cli'
import { CAPABILITY_ROWS, presetRows } from '@moumantai/runtime'
import { at, loadPatchFile, rowsOf } from './lib/patch-yaml.mjs'

const PROFILE = 'moumantai-test'

/**
 * The only rows allowed to be `disabled` in a default boot, with the reason.
 * Both are gated on `MOUMANTAI_DEV=1` (`moumantai dev`), which the default leg
 * does not set. Anything else off is a failure.
 */
const EXPECTED_DISABLED = ['mmt-dev-watch', 'mmt-drafts']

interface Leg {
  name: string
  /** `MOUMANTAI_*` values for this boot; everything else `MOUMANTAI_*` is scrubbed. */
  env: Record<string, string>
  /** Rows that must be `disabled`; every other row must be `active`. */
  disabled: string[]
}

const LEGS: Leg[] = [
  { name: 'default', env: {}, disabled: EXPECTED_DISABLED },
  { name: 'dev', env: { MOUMANTAI_DEV: '1' }, disabled: [] },
]

/** `process.env` without any `MOUMANTAI_*` key, plus `extra`. */
function hostEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^MOUMANTAI_/i.test(key)) env[key] = value
  }
  return { ...env, ...extra }
}

/**
 * Every Moumantai row the composition must contain, hard-coded so that
 * deleting a row from a bundle fails here instead of quietly shrinking the
 * host. Group children (`mmt-admin-*`) are included: the loader gives them ids
 * in the parent tree (P13), so they are ordinary rows as far as this is
 * concerned.
 */
const REQUIRED_ROWS = [
  'mmt-control-store',
  'mmt-devices',
  'mmt-directory',
  'mmt-builds',
  'mmt-databases',
  'mmt-installer',
  'mmt-registry',
  'mmt-activator',
  'mmt-home',
  'mmt-faces',
  'mmt-refresh',
  'mmt-agent-realm',
  'mmt-timer',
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
  'mmt-llm-retry',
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
  'mmt-apps-include',
  'mmt-ui-actions',
  'mmt-app-agents',
  'mmt-agent-binding',
  'mmt-delegation',
  'mmt-chat',
  'mmt-device-listener',
  'mmt-web',
  'mmt-device-server',
  'mmt-voice',
  'mmt-dev-watch',
  'mmt-drafts',
  'mmt-admin',
  'mmt-admin-web',
  'mmt-admin-api',
]

/** The bundle patch files the composition is built from. */
const BUNDLE_PATCHES = [
  'packages/dsh-kernel/cordis.patch.yml',
  'packages/dsh-plugin/cordis.patch.yml',
]
/** The dedicated child-Context YAML loaded by `mmt-agent-realm`. */
const AGENT_REALM_YAML = 'packages/dsh-plugin/agent-realm.cordis.yml'

/**
 * A loader entry id is `<tree>:<row>` and a row id may not contain `:` (P3),
 * so the bare row id is the last segment.
 */
const bareId = (id: string): string => id.slice(id.lastIndexOf(':') + 1)

/** Extra `--patch` files from argv, used by the gate's mutation proof. */
function extraPatches(argv: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--patch' && argv[i + 1] !== undefined) out.push(path.resolve(argv[i + 1]!))
  }
  return out
}

/**
 * Plugin families the HOST PROFILE must never mount (plan §1.7); `dsh-host-webserver`
 * is allowed. Scope: the profile's `--dump-config` only. A per-app agent preset is a
 * separate composition, and the capability map deliberately derives `dsh-web`,
 * `dsh-web-fetch-http` and `dsh-tool-web` into an app's preset when it is granted
 * `http` — that is the model-facing web fetch, not a host row, and this list does
 * not (and must not) reach into presets. The presets have their own rule
 * ({@link checkPresets}): the file stack lives in `mmt-edit` and nowhere else.
 */
const FORBIDDEN = [
  'dsh-tool-bash',
  'dsh-tool-pwsh',
  'dsh-tool-fs',
  'dsh-tool-str-replace-editor',
  'dsh-tool-web',
  'dsh-tool-subagent',
  'dsh-tool-todo',
  'dsh-tool-jobs',
  'dsh-sandbox',
  'dsh-subprocess',
  'dsh-terminal',
  'dsh-web-search',
  'dsh-web-fetch',
  'dsh-sdk-',
  'dsh-acp',
  'dsh-mcp-',
  'dsh-session-title',
  'dsh-session-query',
  'dsh-session-telemetry',
  'dsh-jobs-local',
  'dsh-workspace',
  'dsh-typert',
  'dsh-api-gateway',
]

/**
 * Exactly what `mmt-edit` composes: DSH's sandboxed file stack. Its group must
 * isolate every service these publish, or `dsh-agent-preset-registry` refuses
 * the mount (a service in the root realm is process-global) — and, worse, a
 * host reader would resolve the edit agent's filesystem.
 */
const EDIT_PRESET_ROWS = [
  '@deepseek-ai/dsh-fs-observation-policy',
  '@deepseek-ai/dsh-fs-sandbox',
  '@deepseek-ai/dsh-sandbox-policy',
  '@deepseek-ai/dsh-subprocess-local',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tool-fs-search',
  '@deepseek-ai/dsh-user-approval',
  '@deepseek-ai/dsh-working-directory',
]
const EDIT_PRESET_REALMS = ['approval', 'fs', 'sandboxPolicy', 'subprocess', 'workingDirectory']

/** Entry points that must exist before the profile can boot under plain Node. */
const BUILD_OUTPUTS = [
  'packages/cli/lib/index.js',
  'packages/runtime/lib/index.js',
  'packages/dsh/lib/index.js',
  'packages/device-server/lib/index.js',
  'packages/drafts/lib/index.js',
  'packages/app-sdk/lib/index.js',
  'packages/app-tools/lib/index.js',
  'shared/protocol/lib/src/index.js',
]

const DIAG_PREFIX = 'MMT_DIAG '
const BOOT_TIMEOUT_MS = 60_000
/**
 * What the device server logs once it is on the socket (`packages/device-server`,
 * `ctx.logger.info('device socket on <host>:<port> …')`), with the OS-assigned
 * port the child bound when `MOUMANTAI_PORT` is 0.
 */
const DEVICE_SOCKET_LINE = /device socket on \S+:(\d+)/

function fail(message: string, detail?: string): never {
  console.error(`composition FAILED: ${message}`)
  if (detail) console.error(detail)
  process.exit(1)
}

function build(): void {
  const tsc = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
  const result = spawnSync(process.execPath, [tsc, '-b'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 600_000,
  })
  const missing = BUILD_OUTPUTS.filter((rel) => !existsSync(path.join(REPO_ROOT, rel)))
  if (missing.length) {
    fail(`build produced no output for ${missing.join(', ')}`, result.stdout || result.stderr)
  }
  if (result.status !== 0) {
    console.warn('composition: `tsc -b` reported type errors; lib/ was emitted, continuing')
    console.warn((result.stdout || '').split('\n').slice(0, 5).join('\n'))
  }
}

function link(target: string, dest: string): void {
  if (existsSync(dest)) return
  mkdirSync(path.dirname(dest), { recursive: true })
  symlinkSync(target, dest, process.platform === 'win32' ? 'junction' : 'dir')
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ port, host: '127.0.0.1' }, () => {
      sock.end()
      resolve(true)
    })
    sock.on('error', () => resolve(false))
  })
}

interface DiagRow {
  id: string
  name: string
  state: string
}

interface DiagReport {
  settled: boolean
  error?: string
  fibers: DiagRow[]
}

function dumpConfig(home: string): void {
  const [bin, ...args] = dshArgv(['--profile', PROFILE, '--dump-config'])
  const dump = spawnSync(bin, args, {
    cwd: REPO_ROOT,
    env: hostEnv({ DSH_HOME: home }),
    encoding: 'utf8',
    timeout: 120_000,
  })
  if (dump.status !== 0) {
    fail(`dsh --profile ${PROFILE} --dump-config exited ${dump.status}`, dump.stderr || dump.stdout)
  }
  const text = `${dump.stdout}\n${dump.stderr}`
  // Parse the composed entry list so `@deepseek-ai/dsh-agent-preset` rows
  // (specifically `mmt-preset-edit`, checked by `checkPresets` below) are not
  // confused with host-level rows mounted on the root tree.
  const dumpFile = path.join(home, 'dump-config.yml')
  writeFileSync(dumpFile, dump.stdout, 'utf8')
  const entries = loadPatchFile(dumpFile)
  const hostNames: string[] = []
  const collectHostNames = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const row of list) {
      if (!row || typeof row !== 'object') continue
      const rec = row as Record<string, unknown>
      const name = typeof rec.name === 'string' ? rec.name : ''
      if (name === '@deepseek-ai/dsh-agent-preset') continue
      if (name) hostNames.push(name)
      if ((rec.group === true || name === 'cordis:group') && Array.isArray(rec.config)) {
        collectHostNames(rec.config)
      }
    }
  }
  collectHostNames(entries)
  const hits = FORBIDDEN.filter((f) => hostNames.some((n) => n.includes(f)))
  if (hits.length) fail(`forbidden families in dump-config: ${hits.join(', ')}`)
  if (!hostNames.includes('@moumantai/device-server')) {
    fail('dump-config missing the device-server keep-alive row')
  }
  console.log('composition ok: dump-config clean (no forbidden families, device-server present)')
}

/**
 * Assert the roster before booting anything: every `REQUIRED_ROWS` id has to be
 * in the composition, and every `EXPECTED_DISABLED` id has to be a row that
 * exists (a stale exemption is a standing licence for a missing row).
 */
function checkRoster(): string[] {
  const patches = [...BUNDLE_PATCHES, AGENT_REALM_YAML].flatMap((rel) =>
    loadPatchFile(path.join(REPO_ROOT, rel)),
  )
  const declared = moumantaiRowIds(patches)
  const known = new Set(declared)
  const missing = REQUIRED_ROWS.filter((id) => !known.has(id))
  if (missing.length) {
    fail(
      `composition declares no row for ${missing.join(', ')}`,
      `bundles searched: ${BUNDLE_PATCHES.join(', ')}`,
    )
  }
  const staleExemption = EXPECTED_DISABLED.filter((id) => !known.has(id))
  if (staleExemption.length) {
    fail(`EXPECTED_DISABLED names rows that no longer exist: ${staleExemption.join(', ')}`)
  }
  console.log(
    `composition ok: ${declared.length} mmt-* rows declared, ${REQUIRED_ROWS.length} required present`,
  )
  return declared
}

/** The plugin rows of one preset entry list, group children included. */
function presetEntryNames(entries: Array<Record<string, unknown>>): {
  top: Array<Record<string, unknown>>
  rows: Map<string, Record<string, unknown>>
  names: string[]
} {
  const rows = rowsOf([{ insert: entries }])
  const names = [...rows.values()]
    .map((row) => row.name)
    .filter((name): name is string => typeof name === 'string' && name !== 'cordis:group')
  return { top: entries, rows, names }
}

/**
 * Rule 4: the file stack is `mmt-edit`'s alone.
 */
function checkPresets(_home: string): void {
  const pluginRows = rowsOf(loadPatchFile(path.join(REPO_ROOT, AGENT_REALM_YAML)))
  const editPlugins = at(pluginRows.get('mmt-preset-edit'), 'config', 'plugins')
  if (!Array.isArray(editPlugins)) fail('dsh-plugin row `mmt-preset-edit` has no `config.plugins`')
  const edit = presetEntryNames(editPlugins as Array<Record<string, unknown>>)
  const names = [...edit.names].sort()
  if (JSON.stringify(names) !== JSON.stringify(EDIT_PRESET_ROWS)) {
    fail(`mmt-edit composes [${names.join(', ')}], expected [${EDIT_PRESET_ROWS.join(', ')}]`)
  }
  const groups = [...edit.rows.values()].filter((row) => row.name === 'cordis:group')
  if (groups.length !== 1 || edit.top.length !== 1 || edit.top[0] !== groups[0]) {
    fail(
      'mmt-edit must be ONE cordis:group holding every row (a row outside it publishes into the root realm)',
    )
  }
  const isolate = at(groups[0], 'isolate') as Record<string, unknown> | undefined
  const realms = Object.keys(isolate ?? {})
    .filter((key) => isolate?.[key] === true)
    .sort()
  if (JSON.stringify(realms) !== JSON.stringify(EDIT_PRESET_REALMS)) {
    fail(`mmt-edit isolates [${realms.join(', ')}], expected [${EDIT_PRESET_REALMS.join(', ')}]`)
  }

  const homePlugins = (at(pluginRows.get('mmt-preset-home'), 'config', 'plugins') ?? []) as Array<
    Record<string, unknown>
  >
  const offenders = presetEntryNames(homePlugins)
    .names.filter((name) => EDIT_PRESET_ROWS.includes(name))
    .map((name) => `mmt-home: ${name}`)
  const capabilities = Object.keys(CAPABILITY_ROWS)
  for (const grants of [...capabilities.map((cap) => [cap]), capabilities]) {
    const appNames = presetEntryNames(
      presetRows(grants) as unknown as Array<Record<string, unknown>>,
    ).names
    for (const name of appNames) {
      if (!EDIT_PRESET_ROWS.includes(name)) continue
      offenders.push(`app preset [${grants.join(', ')}]: ${name}`)
    }
  }
  if (offenders.length) fail(`file-stack rows outside mmt-edit: ${offenders.join('; ')}`)
  console.log(
    `composition ok: mmt-edit composes the ${EDIT_PRESET_ROWS.length} file-stack rows behind one isolated group; mmt-home and every app preset carry none`,
  )
}

async function bootAndDiagnose(
  leg: Leg,
  home: string,
  tmp: string,
  declared: string[],
): Promise<void> {
  console.log(`composition: booting the ${leg.name} leg`)
  link(
    path.join(REPO_ROOT, 'scripts', 'diag-plugin'),
    path.join(home, 'profiles', 'node_modules', '@moumantai', 'diag'),
  )
  const patch = path.join(tmp, 'diag.patch.yml')
  writeFileSync(patch, "- insert:\n    - id: mmt-diag\n      name: '@moumantai/diag'\n", 'utf8')

  const patchArgs = [patch, ...extraPatches(process.argv.slice(2))].flatMap((p) => ['--patch', p])
  const [bin, ...args] = dshArgv(['--profile', PROFILE, ...patchArgs])
  const child = spawn(bin, args, {
    cwd: REPO_ROOT,
    env: hostEnv({ ...leg.env, DSH_HOME: home, MOUMANTAI_PORT: '0' }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })

  let output = ''
  let report: DiagReport | undefined
  let port: number | undefined
  const collect = (chunk: Buffer) => {
    output += chunk.toString()
    port ??= Number(DEVICE_SOCKET_LINE.exec(output)?.[1]) || undefined
    for (const line of output.split('\n')) {
      const at = line.indexOf(DIAG_PREFIX)
      if (at < 0) continue
      try {
        report = JSON.parse(line.slice(at + DIAG_PREFIX.length)) as DiagReport
      } catch {
        /* partial line; the next chunk completes it */
      }
    }
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  let exited = false
  child.on('exit', () => {
    exited = true
  })

  let listening = false
  const deadline = Date.now() + BOOT_TIMEOUT_MS
  try {
    while (Date.now() < deadline && report === undefined) {
      if (!listening && port !== undefined) listening = await portOpen(port)
      if (exited && report === undefined) break
      await new Promise((r) => setTimeout(r, 200))
    }
  } finally {
    killTree(child)
  }

  if (report === undefined) {
    const where = exited ? 'exited' : 'still running'
    fail(
      `no ${DIAG_PREFIX.trim()} line within ${BOOT_TIMEOUT_MS / 1000}s (child ${where})`,
      output.slice(-4096),
    )
  }
  console.log(`${DIAG_PREFIX}${JSON.stringify(report)}`)
  if (!listening) {
    const why = port === undefined ? 'never logged its port' : `never listened on ${port}`
    fail(`device server ${why}`, output.slice(-4096))
  }
  console.log(`composition ok [${leg.name}]: DeviceServer listening on ${port}`)

  if (report.error) fail(`diagnostic row failed: ${report.error}`, output.slice(-4096))
  if (report.fibers.length === 0) fail('diagnostic row saw no loader entries', output.slice(-4096))

  const problems: string[] = []
  const exempt = new Set(leg.disabled)
  const seen = new Set<string>()
  for (const fiber of report.fibers) {
    const id = bareId(fiber.id)
    seen.add(id)
    const want = exempt.has(id) ? 'disabled' : 'active'
    if (fiber.state !== want) {
      problems.push(`${fiber.id} (${fiber.name}) = ${fiber.state}, expected ${want}`)
    }
  }
  // A declared row that never became an entry at all: the loader could not
  // resolve its `name`, which never surfaces as a bad fiber state.
  for (const id of declared) {
    if (!seen.has(id)) problems.push(`${id} declared in a bundle but absent from the loader tree`)
  }
  if (problems.length) {
    fail(`${problems.length} row problem(s): ${problems.join('; ')}`, output.slice(-4096))
  }
  if (!report.settled) fail('loader tree never settled', output.slice(-4096))
  const off = leg.disabled.length
    ? `${leg.disabled.join(', ')} disabled as declared`
    : 'none disabled'
  console.log(`composition ok [${leg.name}]: ${report.fibers.length} loader rows (${off})`)
}

/** Companion rows added on top of `dsh-plugin` in the DSH Web/Desktop companion leg. */
const COMPANION_ROWS = [
  'mmt-companion-api',
  'mmt-dsh-session-bridge',
  'mmt-companion-skill',
  'mmt-companion-tools',
  'mmt-companion-ui',
]

async function bootCompanionLeg(
  home: string,
  tmp: string,
  pluginDeclared: string[],
): Promise<void> {
  const companionProfile = 'web'
  initCompanionProfile(path.join(home, 'profiles', companionProfile))
  console.log('composition: booting the companion (dsh-base + dsh-web-app + dsh-companion) leg')
  link(
    path.join(REPO_ROOT, 'scripts', 'diag-plugin'),
    path.join(home, 'profiles', 'node_modules', '@moumantai', 'diag'),
  )
  writeFileSync(
    path.join(home, 'profiles', companionProfile, 'cordis.patch.yml'),
    "- insert:\n    - id: mmt-diag\n      name: '@moumantai/diag'\n",
    'utf8',
  )

  const [bin, ...args] = dshArgv(['web', '--port', '0', '--no-open'])
  const child = spawn(bin, args, {
    cwd: REPO_ROOT,
    env: hostEnv({ DSH_HOME: home, MOUMANTAI_PORT: '0' }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })

  let output = ''
  let report: DiagReport | undefined
  let devicePort: number | undefined
  const collect = (chunk: Buffer) => {
    output += chunk.toString()
    devicePort ??= Number(DEVICE_SOCKET_LINE.exec(output)?.[1]) || undefined
    for (const line of output.split('\n')) {
      const at = line.indexOf(DIAG_PREFIX)
      if (at < 0) continue
      try {
        report = JSON.parse(line.slice(at + DIAG_PREFIX.length)) as DiagReport
      } catch {
        /* partial line */
      }
    }
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  let exited = false
  child.on('exit', () => {
    exited = true
  })

  let listening = false
  let adminFilePort: number | undefined
  const adminJsonPath = path.join(home, 'moumantai', 'admin.json')
  const deadline = Date.now() + BOOT_TIMEOUT_MS
  try {
    while (Date.now() < deadline && (report === undefined || !listening)) {
      if (adminFilePort === undefined && existsSync(adminJsonPath)) {
        try {
          const raw = JSON.parse((await import('node:fs')).readFileSync(adminJsonPath, 'utf8')) as {
            url?: string
            port?: number
          }
          if (typeof raw.port === 'number' && raw.port > 0) {
            adminFilePort = raw.port
          } else if (typeof raw.url === 'string') {
            const parsedPort = Number(new URL(raw.url).port)
            if (parsedPort > 0) adminFilePort = parsedPort
          }
        } catch {
          /* partial write */
        }
      }
      if (!listening && adminFilePort !== undefined) {
        try {
          const res = await fetch(`http://127.0.0.1:${adminFilePort}/healthz`)
          if (res.ok) {
            const body = (await res.json()) as { devicePort?: number }
            if (typeof body.devicePort === 'number' && body.devicePort > 0) {
              devicePort = body.devicePort
              listening = await portOpen(devicePort)
            }
          }
        } catch {
          /* not ready yet */
        }
      }
      if (exited && report === undefined) break
      await new Promise((r) => setTimeout(r, 200))
    }
  } finally {
    killTree(child)
  }

  if (report === undefined) {
    fail(
      `companion leg: no ${DIAG_PREFIX.trim()} line within ${BOOT_TIMEOUT_MS / 1000}s`,
      output.slice(-4096),
    )
  }
  if (!listening) {
    fail('companion leg: device server never listened alongside dsh-web-app', output.slice(-4096))
  }
  const byId = new Map<string, DiagRow>()
  for (const fiber of report.fibers) byId.set(bareId(fiber.id), fiber)
  const expectedMmt = [...pluginDeclared, ...COMPANION_ROWS]
  const exempt = new Set(EXPECTED_DISABLED)
  const problems: string[] = []
  for (const id of expectedMmt) {
    const row = byId.get(id)
    const want = exempt.has(id) ? 'disabled' : 'active'
    if (!row) problems.push(`${id} absent from companion loader tree`)
    else if (row.state !== want)
      problems.push(`${row.id} (${row.name}) = ${row.state}, expected ${want}`)
  }
  if (problems.length) {
    fail(
      `companion leg: ${problems.length} row problem(s): ${problems.join('; ')}`,
      output.slice(-4096),
    )
  }
  console.log(
    `composition ok [companion]: DeviceServer listening on ${devicePort} alongside dsh-web-app (${expectedMmt.length} mmt-* rows verified active/exempt out of ${report.fibers.length} total rows)`,
  )
}

async function main(): Promise<void> {
  const declared = checkRoster()
  build()
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mmt-comp-'))
  try {
    for (const [i, leg] of LEGS.entries()) {
      // A fresh home per leg: the dev leg must not inherit the default leg's state.
      const home = path.join(tmp, `home-${leg.name}`)
      process.env.DSH_HOME = home
      initMoumantaiProfile(path.join(home, 'profiles', PROFILE))
      if (i === 0) {
        dumpConfig(home)
        checkPresets(home)
      }
      await bootAndDiagnose(leg, home, tmp, declared)
    }
    const companionHome = path.join(tmp, 'home-companion')
    process.env.DSH_HOME = companionHome
    await bootCompanionLeg(companionHome, tmp, declared)
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {
      /* Windows keeps sqlite/WAL handles briefly; the temp dir is disposable */
    }
  }
  console.log('composition gate green')
}

void main()
