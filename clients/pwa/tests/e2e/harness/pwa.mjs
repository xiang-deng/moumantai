#!/usr/bin/env node
/**
 * The E2E's PWA server: `vite build`, then `vite preview` on the built `dist/`.
 *
 * Serving the production bundle rather than the dev server is deliberate — the
 * service worker, the hashed assets and the `import.meta.env` substitution only
 * exist in a real build, and those are part of what the E2E is proving ships.
 *
 * Vite is invoked through its own bin under plain Node instead of
 * `npm run build && npm run preview`: `with_server.py` hands its `--server`
 * string to a shell (cmd.exe on Windows), and a two-command chain with nested
 * quotes crossing go-task's shell, Python and cmd.exe is the one place this
 * harness does not need to be clever. `npm run build`'s `tsc --noEmit` half is
 * skipped here on purpose; the gate chain runs `pwa:typecheck` separately.
 *
 * Environment:
 *   PWA_PORT         port to serve on (default 4183)
 *   VITE_WS_URL      baked into the bundle as the default server URL
 *   PWA_SKIP_BUILD   `1` to serve whatever `dist/` already holds (local loop)
 *
 * @module clients/pwa/tests/e2e/harness/pwa
 */
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** `clients/pwa/tests/e2e/harness` → `clients/pwa`. */
const PWA_DIR = path.resolve(HERE, '..', '..', '..')
const PORT = process.env.PWA_PORT ?? '4183'

function fail(message) {
  process.stderr.write(`pwa.mjs: ${message}\n`)
  process.exit(1)
}

const require = createRequire(path.join(PWA_DIR, 'package.json'))
let viteBin
try {
  viteBin = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js')
} catch {
  fail('cannot resolve vite from clients/pwa — run `npm ci` first')
}
if (!existsSync(viteBin)) fail(`${viteBin} is missing`)

if (process.env.PWA_SKIP_BUILD !== '1') {
  process.stdout.write(`pwa.mjs: vite build (VITE_WS_URL=${process.env.VITE_WS_URL ?? ''})\n`)
  const build = spawnSync(process.execPath, [viteBin, 'build'], { cwd: PWA_DIR, stdio: 'inherit' })
  if (build.status !== 0) fail(`vite build exited ${String(build.status)}`)
}

process.stdout.write(`pwa.mjs: vite preview on 127.0.0.1:${PORT}\n`)
const child = spawn(
  process.execPath,
  [viteBin, 'preview', '--host', '127.0.0.1', '--port', PORT, '--strictPort'],
  { cwd: PWA_DIR, stdio: 'inherit' },
)
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal)
  })
}
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
child.on('error', (error) => fail(`failed to spawn vite preview: ${error.message}`))
