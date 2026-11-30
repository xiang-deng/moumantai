/**
 * `moumantai app migrate-gen <path>`.
 *
 * The generation itself belongs to drizzle-kit, which is the **app's** own
 * authoring dependency and is deliberately not vendored here (see
 * `packages/app-tools/src/migrate-gen.ts`). What this suite pins is everything
 * Moumantai decides around it, which is the part that used to be wrong in v1:
 * which schema file, which output directory, which flags, and what counts as
 * "a migration was generated".
 *
 * The runner is injected in the run case so the suite has no network and no
 * dependency on which drizzle-kit version happens to be installed; the fake
 * writes what drizzle-kit writes (a `.sql` file plus a journal entry), and the
 * assertions are on Moumantai's own before/after detection.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  migrateGen,
  planMigrateGen,
  MigrateGenError,
  type MigrateGenRunner,
} from '@moumantai/app-tools'
import { EXIT_ERROR, EXIT_OK, recordingIo, runCli, runMigrateGen } from '../src/index.ts'

const FIXTURE = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  'runtime',
  'tests',
  'fixtures',
  'test-app',
)
const temps: string[] = []
/** Newline, spelled so this file needs no escapes inside its fake drizzle-kit output. */
const NL = String.fromCharCode(10)

/** A writable copy of the fixture app, so a generated migration lands in /tmp. */
function fixtureCopy(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mmt-app-'))
  temps.push(dir)
  const pkg = path.join(dir, 'test-app')
  cpSync(FIXTURE, pkg, { recursive: true })
  return pkg
}

/** The schema change a migration is expected to describe. */
function addColumn(packageDir: string): void {
  const file = path.join(packageDir, 'schema.ts')
  const source = readFileSync(file, 'utf8')
  writeFileSync(
    file,
    source.replace('  ...timestamps(),', "  pinned: text('pinned'),\n  ...timestamps(),"),
    'utf8',
  )
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* temp */
    }
  }
})

describe('planMigrateGen', () => {
  it('synthesizes sqlite flags from the package when it ships no drizzle config', () => {
    const dir = fixtureCopy()
    const plan = planMigrateGen(dir)

    expect(plan.appId).toBe('test-app')
    expect(plan.configFile).toBeUndefined()
    expect(plan.schema).toBe(path.join(dir, 'schema.ts'))
    // The installer reads migrations from `packageDir/drizzle/meta/_journal.json`,
    // so that is the one directory generation may write to.
    expect(plan.out).toBe(path.join(dir, 'drizzle'))
    expect(plan.argv).toEqual([
      'generate',
      '--dialect',
      'sqlite',
      '--schema',
      'schema.ts',
      '--out',
      'drizzle',
    ])
  })

  it("defers to an app's own drizzle config and runs generate with no flags", () => {
    const dir = fixtureCopy()
    writeFileSync(
      path.join(dir, 'drizzle.config.ts'),
      "export default { dialect: 'sqlite', schema: './schema.ts', out: './migrations' }\n",
      'utf8',
    )
    const plan = planMigrateGen(dir)

    expect(plan.configFile).toBe(path.join(dir, 'drizzle.config.ts'))
    expect(plan.argv).toEqual(['generate'])
    expect(plan.out).toBe(path.join(dir, 'migrations'))
  })

  it('refuses a directory that is not an app package', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mmt-empty-'))
    temps.push(dir)
    expect(() => planMigrateGen(dir)).toThrow(MigrateGenError)
  })
})

describe('migrateGen', () => {
  it('reports the migration and journal entry that appeared during the run', () => {
    const dir = fixtureCopy()
    addColumn(dir)

    // Stands in for drizzle-kit: writes exactly what `generate` writes.
    const run: MigrateGenRunner = ({ bin, cwd, args }) => {
      // drizzle-kit's `bin` script, run under this Node.
      expect(bin).toBe(process.execPath)
      expect(args).toEqual([
        'drizzle-kit',
        'generate',
        '--dialect',
        'sqlite',
        '--schema',
        'schema.ts',
        '--out',
        'drizzle',
      ])
      const out = path.join(cwd, 'drizzle')
      writeFileSync(
        path.join(out, '0001_add_pinned.sql'),
        'ALTER TABLE `notes` ADD `pinned` text;\n',
        'utf8',
      )
      const journalFile = path.join(out, 'meta', '_journal.json')
      const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: unknown[] }
      journal.entries.push({
        idx: 1,
        version: '6',
        when: 1_777_100_001_000,
        tag: '0001_add_pinned',
        breakpoints: true,
      })
      writeFileSync(journalFile, JSON.stringify(journal, undefined, 2), 'utf8')
      return { status: 0, output: '1 tables\n' }
    }

    const result = migrateGen(dir, { run, drizzleKitBin: 'drizzle-kit' })

    expect(result.status).toBe(0)
    expect(result.created).toEqual(['0001_add_pinned.sql'])
    expect(result.addedTags).toEqual(['0001_add_pinned'])
    expect(result.journal).toEqual(['0000_init', '0001_add_pinned'])
  })

  it('reports "nothing to generate" when the schema did not move', () => {
    const dir = fixtureCopy()
    const run: MigrateGenRunner = () => ({
      status: 0,
      output: 'No schema changes, nothing to migrate\n',
    })
    const result = migrateGen(dir, { run, drizzleKitBin: 'drizzle-kit' })

    expect(result.created).toEqual([])
    expect(result.addedTags).toEqual([])
    expect(result.journal).toEqual(['0000_init'])
    // The one line that legitimately means "nothing to do".
    expect(result.failure).toBeUndefined()
  })

  it('refuses a status-0 run whose output says the schema never loaded', () => {
    const dir = fixtureCopy()
    // What drizzle-kit 0.31.10 does when the app's dependencies were never
    // installed: it prints the resolution failure and exits **0**. Reading only
    // the status made the CLI say "No schema change", which the author reads as
    // "already committed".
    const run: MigrateGenRunner = () => ({
      status: 0,
      output: "Error: Cannot find module '@moumantai/app' -- Require stack: schema.ts",
    })
    const result = migrateGen(dir, { run, drizzleKitBin: 'drizzle-kit' })

    expect(result.status).toBe(0)
    expect(result.created).toEqual([])
    expect(result.failure).toEqual({
      kind: 'module-not-found',
      module: '@moumantai/app',
      message: "Cannot find module '@moumantai/app'",
    })
  })

  it('refuses a status-0 run that wrote nothing and never said the schema was unchanged', () => {
    const dir = fixtureCopy()
    const run: MigrateGenRunner = () => ({ status: 0, output: 'Reading config file' })
    expect(migrateGen(dir, { run, drizzleKitBin: 'drizzle-kit' }).failure?.kind).toBe('silent')
  })

  it('reports a compile error rather than a missing module', () => {
    const dir = fixtureCopy()
    const run: MigrateGenRunner = () => ({
      status: 0,
      output: 'Transform failed with 1 error: schema.ts:4:2: ERROR: Expected close paren',
    })
    expect(migrateGen(dir, { run, drizzleKitBin: 'drizzle-kit' }).failure).toEqual({
      kind: 'compile-error',
      message: 'Transform failed with 1 error',
    })
  })

  it('falls back to npx, so drizzle-kit stays the app package’s dependency', () => {
    const dir = fixtureCopy()
    let seen: { bin: string; args: string[] } | undefined
    const run: MigrateGenRunner = ({ bin, args }) => {
      seen = { bin, args }
      return { status: 0, output: '' }
    }
    const result = migrateGen(dir, { run })
    // The temp copy has no `node_modules/.bin/drizzle-kit` above it.
    expect(seen?.bin).toBe('npx')
    expect(seen?.args.slice(0, 3)).toEqual(['--yes', 'drizzle-kit', 'generate'])
    // An empty output is not a no-op either — it is a run that said nothing.
    expect(result.failure?.kind).toBe('silent')
  })
})

describe('moumantai app migrate-gen', () => {
  it('--dry-run prints the exact command without running anything', async () => {
    const dir = fixtureCopy()
    const io = recordingIo({ env: {}, cwd: path.dirname(dir) })

    expect(await runCli(['app', 'migrate-gen', 'test-app', '--dry-run'], io)).toBe(EXIT_OK)

    const text = io.text()
    expect(text).toContain(
      'would run: drizzle-kit generate --dialect sqlite --schema schema.ts --out drizzle',
    )
    expect(text).toContain(path.join(dir, 'drizzle'))
  })

  it('explains why the npx fallback fails, measured against drizzle-kit 0.31.10', async () => {
    const dir = fixtureCopy()
    const io = recordingIo({ env: {}, cwd: path.dirname(dir) })
    // What drizzle-kit really prints when npx resolves drizzle-orm from its own
    // install directory instead of the app's.
    const run: MigrateGenRunner = () => ({
      status: 1,
      output: 'Please install latest version of drizzle-orm\n',
    })

    expect(await runMigrateGen(io, ['test-app'], { run })).toBe(EXIT_ERROR)

    const err = io.stderr.join('\n')
    expect(err).toContain('drizzle-kit exited 1')
    expect(err).toContain("Add drizzle-kit to test-app's devDependencies")
  })

  it('says a rename needs a terminal when drizzle-kit refuses to prompt', async () => {
    const dir = fixtureCopy()
    const io = recordingIo({ env: {}, cwd: path.dirname(dir) })
    const run: MigrateGenRunner = () => ({
      status: 1,
      output: 'Error: Interactive prompts require a TTY terminal (process.stdin.isTTY …)\n',
    })

    expect(await runMigrateGen(io, ['test-app'], { run })).toBe(EXIT_ERROR)
    expect(io.stderr.join(NL)).toMatch(/renamed or is new, and cannot ask without a terminal/)
  })

  it('exits 1 and names the module when drizzle-kit could not load the schema', async () => {
    const dir = fixtureCopy()
    const io = recordingIo({ env: {}, cwd: path.dirname(dir) })
    // The regression this pins: drizzle-kit exits 0, so the CLI used to print
    // "No schema change: nothing to generate" and exit 0 with no migration.
    const run: MigrateGenRunner = () => ({
      status: 0,
      output: "Error: Cannot find module '@moumantai/app'",
    })

    expect(await runMigrateGen(io, ['test-app'], { run })).toBe(EXIT_ERROR)

    const err = io.stderr.join(NL)
    expect(err).toContain('could not load the schema')
    expect(err).toContain('@moumantai/app')
    expect(io.text()).not.toContain('No schema change')
  })

  it('explains a directory it cannot generate for, and exits 1', async () => {
    const empty = mkdtempSync(path.join(os.tmpdir(), 'mmt-empty-'))
    temps.push(empty)
    const io = recordingIo({ env: {}, cwd: empty })

    expect(await runCli(['app', 'migrate-gen', '.'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('has no package.json')
  })
})
