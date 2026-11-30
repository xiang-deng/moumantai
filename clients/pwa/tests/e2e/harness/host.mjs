#!/usr/bin/env node
/**
 * The E2E's host process: `moumantai init`, then `dsh --profile moumantai-test`.
 *
 * `with_server.py` runs this as one `--server`, so everything the host needs
 * before it can boot has to happen here rather than in a shell chain (cmd.exe
 * and sh disagree about quoting, and the harness is used on both).
 *
 * Three steps, in this order:
 *
 *  1. `node packages/cli/lib/bin.js init --profile moumantai-test` — the REAL
 *     CLI, from built `lib/`, on the temp `$DSH_HOME`. Running the shipped
 *     command is the point: if `init` cannot make a bootable profile, the E2E
 *     must fail here and not in a fixture.
 *  2. junction `@moumantai/dsh-test-llm` into the profile's module fallback.
 *     `init` deliberately links only the ten SHIPPED packages
 *     (`packages/cli/src/checkout.ts`), and the mock LLM must never be one of
 *     them — so the test harness links it, exactly as
 *     `packages/test-support/src/profile.ts` does for the in-process host.
 *  3. exec the `dsh` launcher under plain Node with `--patch e2e.patch.yml`.
 *
 * Signals are forwarded and the launcher's exit code is propagated, so
 * `with_server.py`'s tree kill is a fallback rather than the normal path.
 *
 * @module clients/pwa/tests/e2e/harness/host
 */
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** `clients/pwa/tests/e2e/harness` → the checkout root. */
const REPO_ROOT = path.resolve(HERE, '..', '..', '..', '..', '..')
const PROFILE = process.env.MOUMANTAI_E2E_PROFILE ?? 'moumantai-test'
const PATCH = path.join(HERE, 'e2e.patch.yml')

/** Test-only packages the shipped `init` must not link, and this harness must. */
const TEST_PACKAGES = [['@moumantai/dsh-test-llm', 'packages/dsh-test-llm']]

function fail(message) {
  process.stderr.write(`host.mjs: ${message}\n`)
  process.exit(1)
}

const home = process.env.DSH_HOME
if (!home) fail('DSH_HOME is not set (run this through scripts/with_server.py --temp-dsh-home)')

// 1. The shipped CLI makes the profile.
const cliBin = path.join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js')
if (!existsSync(cliBin)) fail(`${cliBin} is missing — run \`npm run build\` first`)
const init = spawnSync(process.execPath, [cliBin, 'init', '--profile', PROFILE], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
})
if (init.status !== 0) fail(`moumantai init exited ${String(init.status)}`)

// 2. The mock LLM, linked only for the test profile.
const fallback = path.join(home, 'profiles', 'node_modules')
for (const [name, rel] of TEST_PACKAGES) {
  const dest = path.join(fallback, ...name.split('/'))
  if (existsSync(dest)) continue
  mkdirSync(path.dirname(dest), { recursive: true })
  symlinkSync(path.join(REPO_ROOT, rel), dest, process.platform === 'win32' ? 'junction' : 'dir')
  process.stdout.write(`host.mjs: linked ${name}\n`)
}

// 3. The launcher, under plain Node — no TS loader on the product path.
const require = createRequire(import.meta.url)
const dshBin = path.join(
  path.dirname(require.resolve('@deepseek-ai/dsh/package.json')),
  'lib',
  'bin.js',
)
process.stdout.write(`host.mjs: dsh --profile ${PROFILE} --patch ${PATCH}\n`)
const child = spawn(process.execPath, [dshBin, '--profile', PROFILE, '--patch', PATCH], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal)
  })
}
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
child.on('error', (error) => fail(`failed to spawn dsh: ${error.message}`))
