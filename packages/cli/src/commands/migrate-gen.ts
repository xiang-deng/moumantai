/**
 * `moumantai app migrate-gen <path>` — regenerate one app's Drizzle migrations.
 *
 * The only `app` subcommand that does not touch the host: it edits the app's own
 * source tree, which is a thing an author does before installing. The work is in
 * `@moumantai/app-tools`; this is the terminal around it.
 *
 * @module @moumantai/cli/commands/migrate-gen
 */
import path from 'node:path'
import {
  migrateGen,
  planMigrateGen,
  MigrateGenError,
  type MigrateGenFailure,
  type MigrateGenRunner,
} from '@moumantai/app-tools'
import {
  EXIT_ERROR,
  EXIT_OK,
  GLOBAL_OPTIONS,
  flag,
  parse,
  requirePositional,
  type OptionSpec,
} from '../args.ts'
import type { Io } from '../io.ts'

const OPTIONS: OptionSpec = { ...GLOBAL_OPTIONS, 'dry-run': { type: 'boolean' } }

/**
 * Run `drizzle-kit generate` for an app package.
 *
 * @param io - the terminal.
 * @param argv - arguments after `migrate-gen`.
 * @param options - an alternative drizzle-kit runner, for tests.
 * @returns 0 when drizzle-kit succeeded.
 */
export async function runMigrateGen(
  io: Io,
  argv: string[],
  options: { run?: MigrateGenRunner } = {},
): Promise<number> {
  const parsed = parse(argv, OPTIONS)
  const target = path.resolve(io.cwd, requirePositional(parsed, 0, 'path'))
  const json = flag(parsed, 'json')

  try {
    if (flag(parsed, 'dry-run')) {
      // Plan only: what would run, and where the migrations would land.
      const plan = planMigrateGen(target)
      if (json) io.out(JSON.stringify({ plan, dryRun: true }, undefined, 2))
      else {
        io.out(`would run: drizzle-kit ${plan.argv.join(' ')}`)
        io.out(`  cwd:    ${plan.packageDir}`)
        io.out(`  out:    ${plan.out}`)
        io.out(
          plan.configFile === undefined
            ? `  schema: ${plan.schema ?? ''}`
            : `  config: ${plan.configFile}`,
        )
      }
      return EXIT_OK
    }

    const result = migrateGen(target, options.run === undefined ? {} : { run: options.run })
    if (json) {
      io.out(JSON.stringify(result, undefined, 2))
    } else {
      io.out(`${result.command}   (cwd ${result.plan.packageDir})`)
      if (result.output.trim() !== '') io.out(result.output.trimEnd())
      if (result.status !== 0) {
        io.err(`drizzle-kit exited ${String(result.status ?? 'by signal')}`)
        if (result.failure !== undefined) {
          for (const line of failureLines(result.failure, result.plan.packageDir)) io.err(line)
        }
        if (result.usedNpx) {
          io.err(
            'drizzle-kit ran through npx, which resolves drizzle-orm from its own install directory ' +
              'and reports "Please install latest version of drizzle-orm" even when the app has it. ' +
              `Add drizzle-kit to ${path.basename(result.plan.packageDir)}'s devDependencies and re-run.`,
          )
        }
        return EXIT_ERROR
      }
      if (result.failure !== undefined) {
        for (const line of failureLines(result.failure, result.plan.packageDir)) io.err(line)
        return EXIT_ERROR
      }
      if (result.created.length === 0) {
        io.out('No schema change: nothing to generate.')
      } else {
        io.out(`Generated ${result.created.map((f) => path.join(result.plan.out, f)).join(', ')}`)
        io.out(`Journal:   ${result.journal.join(', ')}`)
      }
    }
    if (result.failure !== undefined) return EXIT_ERROR
    return result.status === 0 ? EXIT_OK : EXIT_ERROR
  } catch (error) {
    if (error instanceof MigrateGenError) {
      io.err(error.message)
      return EXIT_ERROR
    }
    throw error
  }
}

/**
 * What to say about a run that cannot be trusted.
 *
 * drizzle-kit exits 0 when it cannot load the schema at all, so "it worked" and
 * "it never looked" are the same status. The author has to be told which,
 * because the fix is completely different — and the old message ("No schema
 * change: nothing to generate") actively pointed the wrong way.
 *
 * @param failure - the classification from `migrateGen`.
 * @param packageDir - the app package, for the suggested command.
 * @returns lines for stderr, most specific first.
 */
function failureLines(failure: MigrateGenFailure, packageDir: string): string[] {
  switch (failure.kind) {
    case 'module-not-found':
      return [
        `drizzle-kit could not load the schema: ${failure.message}`,
        `  "${failure.module}" does not resolve from ${packageDir}.`,
        '  drizzle-kit reports this as success, so no migration was generated and none was missing.',
        `  Install the app's dependencies (npm install / pnpm install) in ${packageDir}, then re-run.`,
      ]
    case 'compile-error':
      return [
        `drizzle-kit could not compile the schema: ${failure.message}`,
        `  Fix the schema module in ${packageDir}, then re-run. No migration was generated.`,
      ]
    case 'needs-terminal':
      return [
        `${failure.message}.`,
        `  Run the command printed above from ${packageDir}, in a terminal, to answer it.`,
      ]
    case 'silent':
      return [
        `drizzle-kit ${failure.message}.`,
        '  Treating that as a failure: only its own "No schema changes" line means the schema is unchanged.',
        `  Re-run with the command printed above, from ${packageDir}, to see its full output.`,
      ]
  }
}
