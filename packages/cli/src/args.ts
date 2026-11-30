/**
 * Argument parsing for `moumantai`, over `node:util.parseArgs`.
 *
 * No dependency: the surface is a fixed set of verbs with a handful of flags,
 * and `parseArgs` already does the tokenizing. What this module adds is the two
 * things `parseArgs` deliberately does not: a typed {@link UsageError} carrying
 * the exit code the contract assigns to bad usage, and accessors that refuse a
 * flag whose value is missing rather than silently reading `undefined`.
 *
 * @module @moumantai/cli/args
 */
import { parseArgs, type ParseArgsConfig } from 'node:util'

/** Everything went as asked. */
export const EXIT_OK = 0
/** The command ran and failed. */
export const EXIT_ERROR = 1
/** Bad usage, or the host is not running. */
export const EXIT_UNAVAILABLE = 2

/** The option table one command accepts. */
export type OptionSpec = NonNullable<ParseArgsConfig['options']>

/** A command was invoked in a way the parser or the command rejects. */
export class UsageError extends Error {
  readonly code = 'USAGE'
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

/** One parsed command line. */
export interface Parsed {
  /** Positional arguments after the verb, in order. */
  positionals: string[]
  /** Flag values, as `parseArgs` returned them. */
  values: Record<string, string | boolean | (string | boolean)[] | undefined>
}

/**
 * Parse one command's arguments.
 *
 * @param argv - the arguments after the verb (and subverb).
 * @param options - the flags this command accepts.
 * @returns the positionals and flag values.
 * @throws {UsageError} on an unknown flag or a missing value.
 */
export function parse(argv: string[], options: OptionSpec = {}): Parsed {
  try {
    const parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true })
    return { positionals: [...parsed.positionals], values: parsed.values as Parsed['values'] }
  } catch (error) {
    throw new UsageError(parserMessage(error))
  }
}

/**
 * One line of diagnosis for a `parseArgs` failure.
 *
 * `parseArgs` reports a negative number (`--minutes -5`) as three lines of
 * "argument is ambiguous / did you forget to specify the option argument", which
 * describes its own tokenizer rather than the user's mistake. The whole banner
 * is printed after this, so what is needed here is one line that says what to
 * type instead.
 *
 * @param error - whatever `parseArgs` threw.
 * @returns a single-line message.
 */
function parserMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && message.includes('ambiguous')) {
    const flag = /'(--[^']+)'/.exec(message)?.[1] ?? '--flag'
    return `${flag} needs its value attached when the value starts with a dash: ${flag}=<value>`
  }
  return message.split('\n')[0] ?? message
}

/** Global flags every command accepts. */
export const GLOBAL_OPTIONS: OptionSpec = {
  profile: { type: 'string' },
  json: { type: 'boolean' },
}

/**
 * A required string flag.
 * @param parsed - the parsed command line.
 * @param name - the flag name.
 * @returns the value.
 * @throws {UsageError} when the flag is absent.
 */
export function requireString(parsed: Parsed, name: string): string {
  const value = parsed.values[name]
  if (typeof value !== 'string' || value === '') throw new UsageError(`--${name} is required`)
  return value
}

/**
 * An optional string flag.
 * @param parsed - the parsed command line.
 * @param name - the flag name.
 * @returns the value, or `undefined`.
 */
export function optionalString(parsed: Parsed, name: string): string | undefined {
  const value = parsed.values[name]
  return typeof value === 'string' ? value : undefined
}

/**
 * A boolean flag.
 * @param parsed - the parsed command line.
 * @param name - the flag name.
 * @returns whether it was passed.
 */
export function flag(parsed: Parsed, name: string): boolean {
  return parsed.values[name] === true
}

/**
 * An integer flag.
 * @param parsed - the parsed command line.
 * @param name - the flag name.
 * @returns the parsed number, or `undefined` when the flag is absent.
 * @throws {UsageError} when the value is not an integer.
 */
export function optionalInt(parsed: Parsed, name: string): number | undefined {
  const raw = optionalString(parsed, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value)) throw new UsageError(`--${name} must be an integer, got "${raw}"`)
  return value
}

/**
 * A subcommand, checked against the ones its command knows BEFORE anything
 * connects: a typo is answered as a typo, not as "the host is not running".
 *
 * @param command - the command, for the message.
 * @param sub - the word the user typed.
 * @param known - the subcommands the command dispatches.
 * @returns `sub`, narrowed to `known`.
 * @throws {UsageError} when it is not one of them.
 */
export function subcommandOf<T extends string>(
  command: string,
  sub: string,
  known: readonly T[],
): T {
  if (!(known as readonly string[]).includes(sub)) {
    throw new UsageError(`unknown ${command} subcommand "${sub}"`)
  }
  return sub as T
}

/**
 * A required positional argument.
 * @param parsed - the parsed command line.
 * @param index - which positional.
 * @param label - what it is, for the message.
 * @returns the argument.
 * @throws {UsageError} when it is absent.
 */
export function requirePositional(parsed: Parsed, index: number, label: string): string {
  const value = parsed.positionals[index]
  if (value === undefined || value === '') throw new UsageError(`missing <${label}>`)
  return value
}

/** The default profile name, and what `--profile` overrides. */
export const DEFAULT_PROFILE = 'moumantai'

/**
 * The profile a command runs against.
 * @param parsed - the parsed command line.
 * @param env - the environment, for `MOUMANTAI_PROFILE`.
 * @returns the profile name.
 */
export function profileOf(parsed: Parsed, env: Record<string, string | undefined>): string {
  return optionalString(parsed, 'profile') ?? env['MOUMANTAI_PROFILE'] ?? DEFAULT_PROFILE
}

/** The `moumantai` usage banner. */
export const USAGE = `moumantai — the Moumantai host CLI

  moumantai init [--profile <p>] [--install]     create Moumantai's own DSH profile
  moumantai start [--profile <p>]                run the host (dsh --profile <p>)
  moumantai dev [--profile <p>]                  run the host with the app watcher
  moumantai auth <provider> [--method oauth|api-key]
  moumantai app list|show <id>|install <src>|link <path>
  moumantai app update [<id>]                    no id updates every app
  moumantai app approve <id>|uninstall <id> [--purge]|migrate-gen <path>
  moumantai app setup <id>                       provide the secrets an app declares
  moumantai app configure <id> [--set k=v]... [--set-json <obj>]
                                                 edit an app's settings (no flags: prompt on a TTY, else print)
  moumantai app search <query> [--from <url|path>] find apps in the configured registries
  moumantai app install <id> [--from <url|path>] install by registry id
  moumantai app list --from <url|path>           browse a registry without installing
  moumantai app cache-clear <id> [--yes]         wipe an app's asset cache
  moumantai registry add <name> <url|path> [--ref <ref>]|list|remove <name>
  moumantai db prune --older-than-days <N> [--yes]  drop old receipts and .bak files
  moumantai device list [--all]|pair [--minutes N]|approve <code|id> [--name <n>]
  moumantai device revoke <id>|forget <id>|rename <id> --name <n>
  moumantai device prune --older-than-days <N>|--unpaired|--all [--yes]
  moumantai config show|edit [--local]           host settings: every layer / open settings.yaml
  moumantai workspace path [--local]             the Moumantai home directory
                                                 (--local: do not ask the host)
  moumantai healthz                              is the host up
  moumantai import-v1 <v1-home> [--dry-run] [--force]  bring v1 app data forward

Global: --profile <name>  --json
  --profile applies to init/start/dev/auth; an admin command refuses it unless
  it matches the running host's profile (there is only ever one per $DSH_HOME).
  --json prints machine output on success AND failure ({ error: { code, message } }).
Exit codes: 0 ok, 1 error, 2 host not running or bad usage
"app uninstall" keeps the app's data; --purge deletes its database and assets.`
