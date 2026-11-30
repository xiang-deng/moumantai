/**
 * `moumantai` — the dispatcher behind the bin.
 *
 * Every command is `(io, argv) => Promise<number>` and returns its exit code
 * rather than calling `process.exit`, so the whole surface is testable in-process
 * with a recording {@link Io}. The only `process.exit` in the package is the
 * entry module, `bin.ts`.
 *
 * Failures are mapped once, here, so a command never has to remember which exit
 * code a class of failure carries:
 *
 * | failure | code |
 * |---|---|
 * | success | 0 |
 * | the command ran and failed (host said no, drizzle-kit failed, …) | 1 |
 * | bad usage, or the host is not running | 2 |
 *
 * @module @moumantai/cli/cli
 */
import { EXIT_ERROR, EXIT_OK, EXIT_UNAVAILABLE, USAGE, UsageError } from './args.ts'
import { AdminApiError, HostNotRunningError } from './admin-client.ts'
import { stdioIo, type Io } from './io.ts'
import { runApp } from './commands/app.ts'
import { runAuth } from './commands/auth.ts'
import { runDevice } from './commands/device.ts'
import { runConfig, runHealthz, runWorkspace } from './commands/host.ts'
import { runImportV1 } from './commands/import-v1.ts'
import { runInit } from './commands/init.ts'
import { runStart } from './commands/start.ts'
import { runRegistry } from './commands/registry.ts'
import { runDb } from './commands/db.ts'

/**
 * A verb this CLI does not have. A {@link UsageError} subclass so it prints the
 * banner and exits 2 like every other bad invocation, but with its own code in
 * the `--json` envelope.
 */
class UnknownCommandError extends UsageError {
  constructor(command: string) {
    super(`unknown command "${command}"`)
    this.name = 'UnknownCommandError'
  }
}

/**
 * Run one `moumantai` invocation.
 *
 * @param argv - arguments after the bin name.
 * @param io - the terminal; defaults to the real one.
 * @returns the exit code.
 */
export async function runCli(argv: string[], io: Io = stdioIo()): Promise<number> {
  const [command, ...rest] = argv
  // Read straight off `argv`: the failure may be the parse itself, so there is
  // no `Parsed` to ask, and `--json` is a global flag on every command.
  const json = argv.includes('--json') || argv.includes('--json=true')
  try {
    switch (command) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(USAGE)
        return EXIT_OK
      case 'init':
        return await runInit(io, rest)
      case 'start':
        return await runStart(io, rest)
      case 'dev':
        return await runStart(io, rest, { dev: true })
      case 'auth':
        return await runAuth(io, rest)
      case 'app':
        return await runApp(io, rest)
      case 'device':
        return await runDevice(io, rest)
      case 'registry':
        return await runRegistry(io, rest)
      case 'db':
        return await runDb(io, rest)
      case 'config':
        return await runConfig(io, rest)
      case 'workspace':
        return await runWorkspace(io, rest)
      case 'healthz':
        return await runHealthz(io, rest)
      case 'import-v1':
        return await runImportV1(io, rest)
      default:
        return report(io, new UnknownCommandError(String(command)), json)
    }
  } catch (error) {
    return report(io, error, json)
  }
}

/**
 * Turn one thrown failure into a printed diagnosis and an exit code.
 *
 * With `--json` the failure is ONE line of `{ error: { code, message } }` on
 * stderr and nothing else — no banner, no parenthetical detail. A script that
 * asked for JSON gets JSON on both paths or the flag is a trap: `moumantai app
 * list --json | jq` used to work until the host was down, at which point it
 * fed `jq` a usage banner. The exit code is unchanged either way.
 *
 * @param io - the terminal.
 * @param error - the thrown value.
 * @param json - whether `--json` was passed.
 * @returns the exit code.
 */
function report(io: Io, error: unknown, json = false): number {
  const [code, exit, detail] = classify(error)
  const message = error instanceof Error ? error.message : String(error)
  if (json) {
    io.err(JSON.stringify({ error: { code, message } }))
    return exit
  }
  // The host's own code is worth printing for an API failure (a script may
  // branch on it); for a usage or transport failure the prose is the whole
  // answer and the code would be noise.
  io.err(error instanceof AdminApiError ? `${code}: ${message}` : message)
  if (error instanceof UsageError) io.err(USAGE)
  if (detail !== undefined) io.err(`  (${detail})`)
  return exit
}

/**
 * The stable code and exit status for one failure.
 *
 * @param error - the thrown value.
 * @returns `[code, exitCode, detail?]`.
 */
function classify(error: unknown): [string, number, string?] {
  if (error instanceof UnknownCommandError) return ['UNKNOWN_COMMAND', EXIT_UNAVAILABLE]
  if (error instanceof UsageError) return ['USAGE', EXIT_UNAVAILABLE]
  if (error instanceof HostNotRunningError) {
    return ['HOST_NOT_RUNNING', EXIT_UNAVAILABLE, error.detail]
  }
  if (error instanceof AdminApiError) return [error.code, EXIT_ERROR]
  return ['ERROR', EXIT_ERROR]
}
