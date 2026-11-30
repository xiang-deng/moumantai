/**
 * Install gate (opt-in: `task host:install-check`, not part of `host:test`).
 *
 * The dev checkout cannot see an install failure: `moumantai init` junction-links
 * the workspace into the profile, and the natives come from the repo root's npm
 * install. This gate takes the path a user takes instead, under the pinned pnpm
 * and pnpm's own build-script policy:
 *
 *   1. `npm pack --ignore-scripts` every publishable workspace (built `lib/`
 *      required — `task host:build` first).
 *   2. Install `@moumantai/cli` into a temp prefix with pnpm, `overrides`
 *      pointing every `@moumantai/*` at its tarball (the registry stand-in).
 *   3. `moumantai init`, add the same overrides to the profile's
 *      `pnpm-workspace.yaml`, then `moumantai init --install` — the real
 *      `dsh plugin add` of both bundles. Must exit 0.
 *   4. `better-sqlite3` loads from the profile tree (its build script ran).
 *   5. `moumantai start` with a placeholder key on port 0; `moumantai healthz`
 *      answers; `moumantai app install` of the repo's test fixture app succeeds.
 *   6. A second boot with the composition gate's diagnostic row
 *      (`scripts/diag-plugin`): every loader row is ACTIVE bar the two dev rows,
 *      the fixture app's row included.
 *
 * Every child is killed as a process tree and the temp dir removed, unless
 * `--keep` (then its path is printed).
 *
 * Usage: `node --import tsx scripts/verify-install.ts [--keep]`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const PROFILE = 'moumantai'
const FIXTURE_APP = path.join(ROOT, 'packages', 'runtime', 'tests', 'fixtures', 'test-app')
const EXPECTED_DISABLED = ['mmt-dev-watch', 'mmt-drafts']
const DIAG_PREFIX = 'MMT_DIAG '
const MINUTE = 60_000
const KEEP = process.argv.includes('--keep')

/**
 * The CLI prefix is the user's own global install, not the product's profile, so
 * its build approvals are the gate's to make: the same answers the profile gets.
 */
const PREFIX_ALLOW_BUILDS = {
  'better-sqlite3': true,
  esbuild: true,
  'node-pty': true,
  koffi: true,
  '@deepseek-ai/dsh-subprocess-local': true,
  protobufjs: false,
  '@google/genai': false,
}

const children = new Set<ChildProcess>()
let tmp: string | undefined

function fail(message: string, detail?: string): never {
  console.error(`install check FAILED: ${message}`)
  if (detail) console.error(detail.slice(-6000))
  cleanup()
  process.exit(1)
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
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

function cleanup(): void {
  for (const child of children) killTree(child)
  if (tmp === undefined) return
  if (KEEP) {
    console.log(`install check: kept ${tmp}`)
    return
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  } catch {
    /* Windows can hold a handle on a just-killed host's files; the dir is disposable */
  }
}

/** `process.env` without `MOUMANTAI_*` (an ambient `MOUMANTAI_DEV=1` must not leak in). */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^MOUMANTAI_/i.test(key)) env[key] = value
  }
  return { ...env, DSH_TELEMETRY_DISABLED: '1', ...extra }
}

/**
 * Spawn a child that is tracked for teardown. `npm`/`pnpm` are `.cmd` shims on
 * Windows, which Node only spawns through a shell; arguments are quoted for it.
 */
function start(
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; shell?: boolean },
): ChildProcess & { output: () => string } {
  const quote = (a: string) => (opts.shell && /[\s&()^]/.test(a) ? `"${a}"` : a)
  const child = spawn(
    opts.shell ? [cmd, ...args].map(quote).join(' ') : cmd,
    opts.shell ? [] : args,
    {
      cwd: opts.cwd,
      env: opts.env ?? cleanEnv({}),
      shell: opts.shell ?? false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    },
  )
  children.add(child)
  child.on('exit', () => children.delete(child))
  let out = ''
  child.stdout?.on('data', (c: Buffer) => (out += c.toString()))
  child.stderr?.on('data', (c: Buffer) => (out += c.toString()))
  return Object.assign(child, { output: () => out })
}

/** Run to completion (settling on `exit`, never on `close`) with a hard deadline. */
async function run(
  label: string,
  cmd: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; shell?: boolean; timeoutMs: number },
): Promise<{ code: number | null; output: string }> {
  const child = start(cmd, args, opts)
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      killTree(child)
      fail(`${label}: no result within ${String(opts.timeoutMs / 1000)}s`, child.output())
    }, opts.timeoutMs)
    child.on('exit', (c) => {
      clearTimeout(timer)
      // Let the pipes drain; a grandchild still holding them must not hang the gate.
      setTimeout(() => resolve(c), 200)
    })
  })
  return { code, output: child.output() }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const BUILD_OUTPUTS = [
  'packages/cli/lib/bin.js',
  'packages/runtime/lib/index.js',
  'packages/dsh/lib/index.js',
  'packages/device-server/lib/index.js',
  'packages/drafts/lib/index.js',
  'packages/app-sdk/lib/index.js',
  'packages/app-tools/lib/index.js',
  'packages/voice/lib/index.js',
  'shared/protocol/lib/src/index.js',
]

/** Publishable workspace dirs, as `scripts/check-pack-contents.mjs` finds them. */
function publishable(): string[] {
  const root = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    workspaces: string[]
  }
  const dirs: string[] = []
  for (const pattern of root.workspaces) {
    const candidates = pattern.endsWith('/*')
      ? fs
          .readdirSync(path.join(ROOT, pattern.slice(0, -2)))
          .map((n) => `${pattern.slice(0, -2)}/${n}`)
      : [pattern]
    for (const dir of candidates) {
      const manifest = path.join(ROOT, dir, 'package.json')
      if (!fs.existsSync(manifest)) continue
      if ((JSON.parse(fs.readFileSync(manifest, 'utf8')) as { private?: boolean }).private) continue
      dirs.push(dir)
    }
  }
  return dirs
}

/** `overrides:` + `allowBuilds:` YAML lines for a pnpm-workspace.yaml. */
function overridesYaml(tarballs: Record<string, string>): string {
  const lines = ['overrides:']
  for (const [name, spec] of Object.entries(tarballs)) lines.push(`  '${name}': '${spec}'`)
  return `${lines.join('\n')}\n`
}

async function main(): Promise<void> {
  const missing = BUILD_OUTPUTS.filter((rel) => !fs.existsSync(path.join(ROOT, rel)))
  if (missing.length)
    fail(`no built output for ${missing.join(', ')} — run \`task host:build\` first`)

  const pnpm = spawnSync('pnpm --version', { shell: true, encoding: 'utf8', cwd: os.tmpdir() })
  if (pnpm.status !== 0) fail('pnpm is not on PATH — run under `mise exec --`', pnpm.stderr)
  console.log(`install check: pnpm ${pnpm.stdout.trim()}, node ${process.version}`)

  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-install-'))
  const tarballDir = path.join(tmp, 'tarballs')
  fs.mkdirSync(tarballDir)

  // 1. pack
  const tarballs: Record<string, string> = {}
  for (const dir of publishable()) {
    const packed = await run(
      `npm pack ${dir}`,
      'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', tarballDir],
      {
        cwd: path.join(ROOT, dir),
        shell: true,
        timeoutMs: 2 * MINUTE,
      },
    )
    if (packed.code !== 0) fail(`npm pack ${dir} exited ${String(packed.code)}`, packed.output)
    const [info] = JSON.parse(packed.output.slice(packed.output.search(/^\[/m))) as Array<{
      name: string
      filename: string
    }>
    tarballs[info!.name] = `file:${path.join(tarballDir, info!.filename).split(path.sep).join('/')}`
  }
  console.log(`install check ok: packed ${String(Object.keys(tarballs).length)} packages`)

  // 2. the CLI, as a user would install it
  const prefix = path.join(tmp, 'cli')
  fs.mkdirSync(prefix)
  fs.writeFileSync(
    path.join(prefix, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { '@moumantai/cli': tarballs['@moumantai/cli'] },
    }),
  )
  const allow = Object.entries(PREFIX_ALLOW_BUILDS).map(([k, v]) => `  '${k}': ${String(v)}`)
  fs.writeFileSync(
    path.join(prefix, 'pnpm-workspace.yaml'),
    `${overridesYaml(tarballs)}allowBuilds:\n${allow.join('\n')}\n`,
  )
  const cliInstall = await run('pnpm install (CLI prefix)', 'pnpm', ['install'], {
    cwd: prefix,
    shell: true,
    timeoutMs: 15 * MINUTE,
  })
  if (cliInstall.code !== 0)
    fail(`pnpm install of the CLI exited ${String(cliInstall.code)}`, cliInstall.output)
  // The bin shim pnpm wrote — what a user's shell runs — not lib/bin.js at its
  // real path: the launch through pnpm's links is part of what is under test.
  const shim = path.join(prefix, 'node_modules', '.bin', 'moumantai')
  // The dsh launcher the CLI itself resolves: Node resolves from the CLI's real
  // location in pnpm's store, so this lookup has to start there too.
  const cliPackage = fs.realpathSync(
    path.join(prefix, 'node_modules', '@moumantai', 'cli', 'package.json'),
  )
  const dshBin = path.join(
    path.dirname(createRequire(cliPackage).resolve('@deepseek-ai/dsh/package.json')),
    'lib',
    'bin.js',
  )
  console.log('install check ok: CLI installed from tarballs')

  // 3. init, then init --install against a fresh home
  const home = path.join(tmp, 'home')
  const work = path.join(tmp, 'work')
  fs.mkdirSync(work)
  const env = cleanEnv({ DSH_HOME: home })
  const mmt = (label: string, args: string[], timeoutMs = 2 * MINUTE) =>
    run(label, shim, args, { cwd: work, env, timeoutMs, shell: true })

  const init = await mmt('moumantai init', ['init', '--profile', PROFILE])
  if (init.code !== 0) fail(`moumantai init exited ${String(init.code)}`, init.output)
  // Exit 0 is not enough: a bin that never ran its entry exits 0 and prints nothing.
  if (!init.output.includes(`Profile "${PROFILE}" created`)) {
    fail('moumantai init exited 0 but created no profile', init.output || '(no output)')
  }
  const profileDir = path.join(home, 'profiles', PROFILE)
  // The registry stand-in: the profile resolves `@moumantai/*` to the tarballs.
  fs.appendFileSync(
    path.join(profileDir, 'pnpm-workspace.yaml'),
    `\n# install check: registry stand-in for the unpublished @moumantai/* packages\n${overridesYaml(tarballs)}`,
  )
  const install = await mmt(
    'moumantai init --install',
    ['init', '--profile', PROFILE, '--install'],
    15 * MINUTE,
  )
  if (install.code !== 0)
    fail(`moumantai init --install exited ${String(install.code)}`, install.output)
  if (!install.output.includes('bundles:   installed'))
    fail('init --install did not report the bundles installed', install.output)
  console.log('install check ok: `moumantai init --install` exit 0')

  // 4. the native binding pnpm had to build
  const probe = await run(
    'better-sqlite3 load',
    process.execPath,
    [
      '-e',
      `const r = require('node:module').createRequire(${JSON.stringify(path.join(profileDir, 'package.json'))});` +
        `const D = r('better-sqlite3'); const db = new D(':memory:');` +
        `console.log('sqlite ' + db.prepare('select sqlite_version() v').get().v); db.close()`,
    ],
    { cwd: work, timeoutMs: MINUTE },
  )
  if (probe.code !== 0) fail('better-sqlite3 does not load from the profile', probe.output)
  console.log(`install check ok: better-sqlite3 loads from the profile (${probe.output.trim()})`)

  // 5. start, healthz, app install
  const appDir = path.join(tmp, 'apps', 'test-app')
  fs.cpSync(FIXTURE_APP, appDir, { recursive: true })
  const hostEnv = cleanEnv({
    DSH_HOME: home,
    MOUMANTAI_PORT: '0',
    OPENCODE_API_KEY: 'placeholder-not-a-real-key',
  })
  const host = start(shim, ['start', '--profile', PROFILE], {
    cwd: work,
    env: hostEnv,
    shell: true,
  })
  const upBy = Date.now() + 2 * MINUTE
  for (;;) {
    if (host.exitCode !== null)
      fail(`moumantai start exited ${String(host.exitCode)}`, host.output())
    if (fs.existsSync(path.join(home, 'moumantai', 'admin.json'))) {
      const health = await mmt('moumantai healthz', ['healthz'], MINUTE)
      if (health.code === 0) break
    }
    if (Date.now() > upBy) fail('the host never answered `moumantai healthz`', host.output())
    await sleep(1000)
  }
  console.log('install check ok: host up, `moumantai healthz` exit 0')
  const app = await mmt('moumantai app install', ['app', 'install', appDir], 10 * MINUTE)
  if (app.code !== 0 || !app.output.includes('Installed "test-app"')) {
    fail(
      `moumantai app install exited ${String(app.code)}`,
      `${app.output}\n--- host ---\n${host.output()}`,
    )
  }
  console.log(`install check ok: ${app.output.trim().split('\n')[0]}`)
  killTree(host)
  await new Promise((r) =>
    host.exitCode !== null || host.signalCode !== null ? r(undefined) : host.once('exit', r),
  )

  // 6. every row active, the app's included
  const diagLink = path.join(home, 'profiles', 'node_modules', '@moumantai', 'diag')
  fs.mkdirSync(path.dirname(diagLink), { recursive: true })
  fs.symlinkSync(
    path.join(ROOT, 'scripts', 'diag-plugin'),
    diagLink,
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  const patch = path.join(tmp, 'diag.patch.yml')
  fs.writeFileSync(patch, "- insert:\n    - id: mmt-diag\n      name: '@moumantai/diag'\n")
  const diagHost = start(process.execPath, [dshBin, '--profile', PROFILE, '--patch', patch], {
    cwd: work,
    env: hostEnv,
  })
  const diagBy = Date.now() + 2 * MINUTE
  let report:
    | {
        settled: boolean
        error?: string
        fibers: Array<{ id: string; name: string; state: string }>
      }
    | undefined
  while (report === undefined) {
    const line = diagHost
      .output()
      .split('\n')
      .find((l) => l.includes(DIAG_PREFIX))
    if (line !== undefined) {
      try {
        report = JSON.parse(line.slice(line.indexOf(DIAG_PREFIX) + DIAG_PREFIX.length))
      } catch {
        /* partial line */
      }
    }
    if (report === undefined && (diagHost.exitCode !== null || Date.now() > diagBy)) {
      fail(`no ${DIAG_PREFIX.trim()} line from the diagnostic boot`, diagHost.output())
    }
    await sleep(250)
  }
  killTree(diagHost)
  const bare = (id: string) => id.slice(id.lastIndexOf(':') + 1)
  const problems = report.fibers
    .filter((f) => f.state !== (EXPECTED_DISABLED.includes(bare(f.id)) ? 'disabled' : 'active'))
    .map((f) => `${f.id} (${f.name}) = ${f.state}`)
  if (!report.settled) problems.push('loader tree never settled')
  if (!report.fibers.some((f) => bare(f.id) === 'mmt-app-test-app' && f.state === 'active')) {
    problems.push('no active mmt-app-test-app row')
  }
  if (problems.length)
    fail(`${String(problems.length)} row problem(s): ${problems.join('; ')}`, diagHost.output())
  const mmtRows = report.fibers.filter((f) => bare(f.id).startsWith('mmt-')).length
  console.log(
    `install check ok: ${String(report.fibers.length)} loader rows (${String(mmtRows)} mmt-*), all active bar ${EXPECTED_DISABLED.join(', ')}`,
  )

  cleanup()
  console.log('install check green')
}

process.on('SIGINT', () => fail('interrupted'))
void main().catch((error: unknown) => fail(String(error instanceof Error ? error.stack : error)))
