/**
 * How `migrateGen` finds and runs drizzle-kit.
 *
 * drizzle-kit is the app's own dependency, so it is found the way the app's
 * code would find it — Node module resolution from the app directory — and its
 * `bin` script is run under this Node. The layout that matters is pnpm's (how
 * `dsh plugin add` installs): a package's dependencies are its siblings in the
 * virtual store, so they resolve, but there is no `node_modules/.bin` on the
 * way up from the package.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { migrateGenAsync, resolveDrizzleKit } from '../src/migrate-gen.ts'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // Windows can hold a killed child's cwd past its exit; a leaked temp dir is harmless.
    }
  }
})

/**
 * `<root>/node_modules/.pnpm/app@1.0.0/node_modules/{app,drizzle-kit}` — the
 * app and its dependency side by side, with no `.bin` directory anywhere.
 *
 * @param bin - the fake drizzle-kit's `bin.cjs` body.
 * @returns the app package directory.
 */
function pnpmLayout(bin: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mmt-pnpm-'))
  temps.push(root)
  const store = path.join(root, 'node_modules', '.pnpm', 'app@1.0.0', 'node_modules')
  const app = path.join(store, 'app')
  mkdirSync(app, { recursive: true })
  writeFileSync(
    path.join(app, 'package.json'),
    JSON.stringify({ name: 'app', moumantai: { id: 'app' } }),
  )
  writeFileSync(path.join(app, 'schema.ts'), 'export {}\n')

  const kit = path.join(store, 'drizzle-kit')
  mkdirSync(kit)
  // Like the real one: `./package.json` is not in `exports`, so resolving the
  // package by subpath would fail — the lookup must not depend on it.
  writeFileSync(
    path.join(kit, 'package.json'),
    JSON.stringify({
      name: 'drizzle-kit',
      bin: { 'drizzle-kit': './bin.cjs' },
      exports: { '.': './index.js' },
    }),
  )
  writeFileSync(path.join(kit, 'bin.cjs'), bin)
  return app
}

describe('resolveDrizzleKit', () => {
  it("finds the app's drizzle-kit in a pnpm layout, where no .bin is on the way up", () => {
    const app = pnpmLayout('')
    expect(resolveDrizzleKit(app)).toBe(path.join(path.dirname(app), 'drizzle-kit', 'bin.cjs'))
  })

  it('answers npx when the app has no drizzle-kit', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mmt-none-'))
    temps.push(dir)
    writeFileSync(path.join(dir, 'package.json'), '{}')
    expect(resolveDrizzleKit(dir)).toBe('npx')
  })
})

describe('migrateGenAsync', () => {
  it('runs the resolved drizzle-kit under this Node with the planned arguments', async () => {
    const app = pnpmLayout(
      "console.log('argv ' + process.argv.slice(2).join(' '))\n" +
        "console.log('No schema changes, nothing to migrate')\n",
    )
    const result = await migrateGenAsync(app)

    expect(result.status).toBe(0)
    expect(result.usedNpx).toBe(false)
    expect(result.output).toContain(
      'argv generate --dialect sqlite --schema schema.ts --out drizzle',
    )
    expect(result.failure).toBeUndefined()
  })

  it('names the question drizzle-kit could not ask without a terminal (a rename)', async () => {
    // drizzle-kit asks "created or renamed?" for an ambiguous column or table,
    // and with no TTY it refuses; the run must say that, not "exit 1".
    const app = pnpmLayout(
      "console.error('Error: Interactive prompts require a TTY terminal (process.stdin.isTTY or process.stdout.isTTY is false).')\n" +
        'process.exit(1)\n',
    )
    const result = await migrateGenAsync(app)
    expect(result.failure).toMatchObject({ kind: 'needs-terminal' })
    expect(result.failure?.message).toMatch(/renamed/)
  })

  it('keeps only the tail of a runaway output', async () => {
    const app = pnpmLayout(
      "process.stdout.write('x'.repeat(1_000_000))\nconsole.log('No schema changes')\n",
    )
    const result = await migrateGenAsync(app)
    expect(result.output.length).toBeLessThanOrEqual(64 * 1024)
    expect(result.output).toContain('No schema changes')
    expect(result.failure).toBeUndefined()
  })

  it('kills drizzle-kit itself when the signal fires, not just a shell around it', async () => {
    const app = pnpmLayout(
      "require('node:fs').writeFileSync('pid', String(process.pid))\n" +
        'setInterval(() => {}, 1000)\n',
    )
    const pidFile = path.join(app, 'pid')
    const controller = new AbortController()
    const run = migrateGenAsync(app, { signal: controller.signal })
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '')
    const pid = Number(readFileSync(pidFile, 'utf8'))

    controller.abort()
    await expect(run).rejects.toThrow()
    await waitFor(() => !alive(pid))
  }, 30_000)
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
