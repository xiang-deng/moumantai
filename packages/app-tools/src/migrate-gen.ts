/**
 * `drizzle-kit generate` for one app package — the replacement for v1's
 * `npm run db:generate -- <app-id>`.
 *
 * The v1 wrapper lived in the server checkout and hard-coded `../apps/<id>/`,
 * which only worked for apps that happened to live beside the server. A v2 app
 * is a package installed from anywhere, so the flags are derived from the
 * package itself:
 *
 *  - an app that ships its own `drizzle.config.*` is authoritative; the config
 *    is honoured verbatim and `drizzle-kit generate` runs with no flags at all,
 *    exactly as a developer would run it by hand in that directory;
 *  - otherwise the flags are synthesized: `--dialect sqlite`, `--schema` at the
 *    package's `schema.ts`, `--out` at `<packageDir>/drizzle`, which is the one
 *    directory the installer reads migrations from
 *    (`packageDir/drizzle/meta/_journal.json`).
 *
 * drizzle-kit itself is **the app's** dependency, not Moumantai's: it runs at
 * authoring time only, and pinning it here would force every app onto the
 * version this repo happened to choose. So it is found the way the app's own
 * code would find it — Node module resolution from the package directory,
 * which holds in an npm workspace and in pnpm's store alike — and its `bin`
 * script is run under this Node, with no shell in between, so an abort kills
 * drizzle-kit itself.
 *
 * The `npx` fallback exists so a missing binary is a diagnosable run rather than
 * a refusal, but it is **not** a working setup: measured against drizzle-kit
 * 0.31.10, `npx --yes drizzle-kit generate` exits 1 with "Please install latest
 * version of drizzle-orm", because drizzle-kit resolves `drizzle-orm` from its
 * own npx install directory rather than from the app's. {@link MigrateGenResult.usedNpx}
 * carries that fact so the CLI can say what to do about it.
 *
 * ## Exit status is not the whole answer
 *
 * drizzle-kit exits **0** when it cannot load the schema module at all — an
 * unresolvable `@moumantai/app` import in a package whose dependencies were
 * never installed prints `Cannot find module '@moumantai/app'` and returns
 * success. Reading only `status` there made the CLI print "No schema change:
 * nothing to generate", which is the most misleading thing it could say: the
 * author reads it as "my schema is already committed" and installs an app whose
 * migrations do not describe its tables. So the output is classified too
 * ({@link MigrateGenResult.failure}), and the ONLY thing that counts as a
 * legitimate no-op is drizzle-kit's own "No schema changes" line.
 *
 * @module @moumantai/app-tools/migrate-gen
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

/** Config filenames drizzle-kit itself looks for, in its own precedence order. */
const CONFIG_NAMES = [
  'drizzle.config.ts',
  'drizzle.config.mts',
  'drizzle.config.cts',
  'drizzle.config.js',
  'drizzle.config.mjs',
  'drizzle.config.cjs',
  'drizzle.config.json',
] as const

/** Where a package's schema module may live, in the order they are tried. */
const SCHEMA_CANDIDATES = [
  'schema.ts',
  'src/schema.ts',
  'schema/index.ts',
  'src/schema/index.ts',
] as const

/** The migrations directory name the runtime reads (`packageDir/drizzle`). */
export const MIGRATIONS_DIRNAME = 'drizzle'

/** What will be run, resolved from the package. */
export interface MigrateGenPlan {
  /** The app package directory. */
  packageDir: string
  /** The app id from `package.json#moumantai.id`, when the package declares one. */
  appId?: string
  /** The package's own drizzle config, when it has one. */
  configFile?: string
  /** Absolute schema module, when the flags had to be synthesized. */
  schema?: string
  /** Absolute migrations output directory. */
  out: string
  /** The `drizzle-kit` arguments, `generate` first. */
  argv: string[]
}

/** One `drizzle-kit generate` run. */
export interface MigrateGenResult {
  /** What was run. */
  plan: MigrateGenPlan
  /** The command line, for the report. */
  command: string
  /** drizzle-kit's exit status. */
  status: number | null
  /** Combined stdout + stderr. */
  output: string
  /** `.sql` files that appeared in `out` during the run. */
  created: string[]
  /** Journal tags after the run, in order. */
  journal: string[]
  /** Journal tags this run added. */
  addedTags: string[]
  /** Whether drizzle-kit had to be fetched through `npx` (see the module note). */
  usedNpx: boolean
  /**
   * Set when the run must not be reported as success, whatever `status` said.
   * See {@link classifyMigrateGen}.
   */
  failure?: MigrateGenFailure
}

/**
 * Why a run cannot be trusted.
 *
 * - `module-not-found` — drizzle-kit never loaded the schema, because a bare
 *   import in the app's own source tree does not resolve. Almost always an app
 *   whose dependencies were never installed.
 * - `compile-error` — the schema module loaded and failed: a TypeScript or
 *   esbuild transform error.
 * - `silent` — status 0, nothing written, and no "No schema changes" line. The
 *   run did something other than diff the schema, and there is nothing to
 *   report but that.
 * - `needs-terminal` — drizzle-kit had to ask whether a table or column was
 *   renamed or is new, and refuses to prompt without a TTY — which a spawned
 *   run never has.
 */
export type MigrateGenFailure =
  | { kind: 'module-not-found'; module: string; message: string }
  | { kind: 'compile-error'; message: string }
  | { kind: 'silent'; message: string }
  | { kind: 'needs-terminal'; message: string }

/** The package is not a Moumantai app, or has no schema to diff. */
export class MigrateGenError extends Error {
  readonly code = 'MIGRATE_GEN'
  constructor(message: string) {
    super(message)
    this.name = 'MigrateGenError'
  }
}

/**
 * How drizzle-kit will be invoked for one package.
 *
 * @param packageDir - the app package directory.
 * @returns the plan.
 * @throws {MigrateGenError} when the package has neither a drizzle config nor a
 * schema module the flags could be synthesized from.
 */
export function planMigrateGen(packageDir: string): MigrateGenPlan {
  const dir = path.resolve(packageDir)
  if (!fs.existsSync(path.join(dir, 'package.json'))) {
    throw new MigrateGenError(`${dir} has no package.json; pass the app package directory`)
  }
  const appId = readAppId(dir)

  const configFile = CONFIG_NAMES.map((name) => path.join(dir, name)).find((file) =>
    fs.existsSync(file),
  )
  if (configFile !== undefined) {
    // The app owns the config: run it the way its author does.
    return {
      packageDir: dir,
      ...(appId === undefined ? {} : { appId }),
      configFile,
      out: path.resolve(dir, outFromConfig(configFile) ?? MIGRATIONS_DIRNAME),
      argv: ['generate'],
    }
  }

  const schema = SCHEMA_CANDIDATES.map((rel) => path.join(dir, rel)).find((file) =>
    fs.existsSync(file),
  )
  if (schema === undefined) {
    throw new MigrateGenError(
      `${dir} has no drizzle config and no schema module (looked for ${SCHEMA_CANDIDATES.join(', ')})`,
    )
  }
  const out = path.join(dir, MIGRATIONS_DIRNAME)
  return {
    packageDir: dir,
    ...(appId === undefined ? {} : { appId }),
    schema,
    out,
    // Relative paths so the printed command is the one a user can retype from
    // inside the package directory.
    argv: [
      'generate',
      '--dialect',
      'sqlite',
      '--schema',
      posix(path.relative(dir, schema)),
      '--out',
      posix(path.relative(dir, out)),
    ],
  }
}

/** How the runner is invoked; injected so a test can drive it without drizzle-kit. */
export type MigrateGenRunner = (command: {
  bin: string
  args: string[]
  cwd: string
  shell: boolean
}) => { status: number | null; output: string }

/**
 * Run `drizzle-kit generate` for one app package.
 *
 * @param packageDir - the app package directory.
 * @param options - an alternative runner, and drizzle-kit's `bin` script (default: {@link resolveDrizzleKit}).
 * @returns the plan, drizzle-kit's output, and the migrations that appeared.
 * @throws {MigrateGenError} from {@link planMigrateGen}.
 */
export function migrateGen(
  packageDir: string,
  options: { run?: MigrateGenRunner; drizzleKitBin?: string } = {},
): MigrateGenResult {
  const pending = prepareRun(packageDir, options.drizzleKitBin)
  const { status, output } = (options.run ?? defaultRunner)(pending.command)
  return settleRun(pending, status, output)
}

/**
 * {@link migrateGen} without blocking the event loop — for a caller that runs
 * inside a long-lived process (the host's draft tools), where a synchronous
 * drizzle-kit run would stall every connection for its whole duration.
 *
 * @param packageDir - the app package directory.
 * @param options - cancellation, and drizzle-kit's `bin` script (default: {@link resolveDrizzleKit}).
 * @returns what {@link migrateGen} returns.
 * @throws {MigrateGenError} from {@link planMigrateGen}; the abort reason when
 * `signal` fires (the child is killed).
 */
export async function migrateGenAsync(
  packageDir: string,
  options: { signal?: AbortSignal; drizzleKitBin?: string } = {},
): Promise<MigrateGenResult> {
  const pending = prepareRun(packageDir, options.drizzleKitBin)
  const { status, output } = await spawnRunner(pending.command, options.signal)
  return settleRun(pending, status, output)
}

/** One run, planned, with what the migrations directory held before it. */
interface PendingRun {
  plan: MigrateGenPlan
  command: Parameters<MigrateGenRunner>[0]
  before: ReadonlySet<string>
  tagsBefore: readonly string[]
}

function prepareRun(packageDir: string, drizzleKitBin: string | undefined): PendingRun {
  const plan = planMigrateGen(packageDir)
  const script = drizzleKitBin ?? resolveDrizzleKit(plan.packageDir)
  const cwd = plan.packageDir
  return {
    plan,
    command:
      script === 'npx'
        ? // `npx` is a `.cmd` shim on Windows, which only a shell can run.
          {
            bin: 'npx',
            args: ['--yes', 'drizzle-kit', ...plan.argv],
            cwd,
            shell: process.platform === 'win32',
          }
        : { bin: process.execPath, args: [script, ...plan.argv], cwd, shell: false },
    before: new Set(sqlFiles(plan.out)),
    tagsBefore: journalTags(plan.out),
  }
}

function settleRun(pending: PendingRun, status: number | null, output: string): MigrateGenResult {
  const { plan, command } = pending
  const tagsAfter = journalTags(plan.out)
  const created = sqlFiles(plan.out).filter((file) => !pending.before.has(file))
  const addedTags = tagsAfter.filter((tag) => !pending.tagsBefore.includes(tag))
  const failure = classifyMigrateGen({ status, output, created, addedTags })
  return {
    plan,
    command: `${command.bin} ${command.args.join(' ')}`,
    status,
    output,
    created,
    journal: tagsAfter,
    addedTags,
    usedNpx: command.bin === 'npx',
    ...(failure === undefined ? {} : { failure }),
  }
}

/** drizzle-kit's own way of saying "the schema and the migrations agree". */
const NO_SCHEMA_CHANGES = /No schema changes/i

/**
 * Output patterns that mean drizzle-kit never got as far as diffing a schema.
 *
 * The first capture group, where there is one, is the module it could not find,
 * so the message can name it instead of telling the author to read the log.
 */
const MODULE_NOT_FOUND = [
  /Cannot find module ['"]([^'"]+)['"]/,
  /Cannot find package ['"]([^'"]+)['"]/,
  /Failed to resolve entry for package ['"]([^'"]+)['"]/,
  /Could not resolve ['"]([^'"]+)['"]/,
  /ERR_MODULE_NOT_FOUND/,
] as const

/** drizzle-kit refusing to prompt, which it only does to ask about a rename. */
const NEEDS_TERMINAL = /Interactive prompts require a TTY/

/** Output patterns that mean the schema module loaded and then failed. */
const COMPILE_ERROR = [
  /Transform failed with \d+ error/,
  /error TS\d{4}/,
  /SyntaxError:/,
  /ReferenceError:/,
] as const

/**
 * Decide whether a finished run may be reported as success.
 *
 * @param run - drizzle-kit's status and output plus what appeared on disk.
 * @returns the failure, or `undefined` when the run is trustworthy.
 */
export function classifyMigrateGen(run: {
  status: number | null
  output: string
  created: readonly string[]
  addedTags: readonly string[]
}): MigrateGenFailure | undefined {
  if (NEEDS_TERMINAL.test(run.output)) {
    return {
      kind: 'needs-terminal',
      message:
        'drizzle-kit has to ask whether a table or column was renamed or is new, and cannot ' +
        'ask without a terminal — run it in one, or make the change without a rename (add the ' +
        'new column in one migration, drop the old one in the next)',
    }
  }
  for (const pattern of MODULE_NOT_FOUND) {
    const match = pattern.exec(run.output)
    if (match) {
      return {
        kind: 'module-not-found',
        module: match[1] ?? 'a dependency',
        message: (match[0] ?? '').trim(),
      }
    }
  }
  for (const pattern of COMPILE_ERROR) {
    const match = pattern.exec(run.output)
    if (match) return { kind: 'compile-error', message: (match[0] ?? '').trim() }
  }
  // A non-zero status is already a failure the caller reports on its own terms.
  if (run.status !== 0) return undefined
  if (run.created.length > 0 || run.addedTags.length > 0) return undefined
  if (NO_SCHEMA_CHANGES.test(run.output)) return undefined
  return {
    kind: 'silent',
    message: 'drizzle-kit exited 0, wrote nothing, and did not report an unchanged schema',
  }
}

/** How long one drizzle-kit run may take before it is killed. */
const RUN_TIMEOUT_MS = 300_000

/** Characters of drizzle-kit output a spawned run keeps: the tail, where its verdict is. */
const OUTPUT_CHARS = 64 * 1024

const defaultRunner: MigrateGenRunner = ({ bin, args, cwd, shell }) => {
  const result = spawnSync(bin, args, { cwd, shell, encoding: 'utf8', timeout: RUN_TIMEOUT_MS })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function spawnRunner(
  { bin, args, cwd, shell }: Parameters<MigrateGenRunner>[0],
  signal: AbortSignal | undefined,
): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      shell,
      timeout: RUN_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    })
    let output = ''
    // Bounded: this runs inside the host, and a chatty run would grow it for
    // as long as the timeout lets it.
    const collect = (chunk: string): void => {
      output = (output + chunk).slice(-OUTPUT_CHARS)
    }
    child.stdout.setEncoding('utf8').on('data', collect)
    child.stderr.setEncoding('utf8').on('data', collect)
    child.once('error', reject)
    child.once('close', (status) => resolve({ status, output }))
  })
}

/**
 * Locate the `drizzle-kit` the app itself would import — {@link resolvePackageBin}
 * for `drizzle-kit`.
 *
 * @param packageDir - the app package directory.
 * @returns the absolute `bin` script, or the literal `npx` when the app has none.
 */
export function resolveDrizzleKit(packageDir: string): string {
  return resolvePackageBin(packageDir, 'drizzle-kit') ?? 'npx'
}

/**
 * Locate a tool the package itself would import: the first
 * `<name>/package.json` on Node's lookup path from the package, and the script
 * its `bin` names. The lookup path, not `require.resolve`, because a package
 * need not export `./package.json` (drizzle-kit does not). It holds in an npm
 * workspace and in pnpm's store alike, where a dependency is the package's
 * sibling and there is no `node_modules/.bin` on the way up. Run the script
 * with `process.execPath`, no shell.
 *
 * @param packageDir - the directory to resolve from.
 * @param name - the package that ships the tool.
 * @param bin - the `bin` entry to take; defaults to `name`.
 * @returns the absolute `bin` script, or `undefined` when nothing resolves.
 */
export function resolvePackageBin(
  packageDir: string,
  name: string,
  bin: string = name,
): string | undefined {
  const lookup = createRequire(path.join(path.resolve(packageDir), 'package.json'))
  for (const modules of lookup.resolve.paths(name) ?? []) {
    const root = path.join(modules, name)
    let pkg: { bin?: string | Record<string, string> }
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as typeof pkg
    } catch {
      continue
    }
    const script = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[bin]
    if (script !== undefined) return path.join(root, script)
  }
  return undefined
}

/** `.sql` files in a migrations directory, sorted. */
function sqlFiles(out: string): string[] {
  try {
    return fs
      .readdirSync(out)
      .filter((name) => name.endsWith('.sql'))
      .sort()
  } catch {
    return []
  }
}

/** Journal tags, in journal order. */
export function journalTags(out: string): string[] {
  try {
    const journal = JSON.parse(
      fs.readFileSync(path.join(out, 'meta', '_journal.json'), 'utf8'),
    ) as {
      entries?: Array<{ tag?: unknown }>
    }
    return (journal.entries ?? [])
      .map((entry) => String(entry.tag ?? ''))
      .filter((tag) => tag !== '')
  } catch {
    return []
  }
}

function readAppId(packageDir: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as {
      moumantai?: { id?: unknown }
    }
    return typeof pkg.moumantai?.id === 'string' ? pkg.moumantai.id : undefined
  } catch {
    return undefined
  }
}

/**
 * The `out:` an app's own drizzle config declares.
 *
 * A regex rather than an import: the config is TypeScript in the *app's*
 * dependency graph, and evaluating it here would need the app's own loader and
 * `drizzle-kit`'s `defineConfig`. Only the directory matters, and drizzle-kit
 * itself is the thing that reads the config for real — this value only decides
 * where the report looks for what was written.
 */
function outFromConfig(configFile: string): string | undefined {
  try {
    const text = fs.readFileSync(configFile, 'utf8')
    return /\bout\s*:\s*['"`]([^'"`]+)['"`]/.exec(text)?.[1]
  } catch {
    return undefined
  }
}

function posix(p: string): string {
  return p.split(path.sep).join('/')
}
