/**
 * `moumantai config show|edit`, `workspace path`, `healthz` — what the running
 * host says about itself.
 *
 * These read from the host rather than from the filesystem on purpose: the host
 * is the authority on which profile is live, which port the device server
 * actually bound, and whether pairing is required right now. A CLI that answered
 * from `$DSH_HOME` alone would confidently describe a configuration the running
 * process may not be using. `workspace path --local` is the deliberate escape
 * hatch for scripting before the host exists, and `config edit --local` is the
 * same escape hatch for the settings document.
 *
 * `config edit` opens the document; it never writes settings VALUES. The
 * operator's editor is the write path, `@deepseek-ai/dsh-hmr` watches the
 * profile patch file and hot-applies volatile edits, and a CLI that rewrote the
 * YAML itself would be a second writer of a document the host owns.
 *
 * @module @moumantai/cli/commands/host
 */
import { spawn as spawnProcess } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  EXIT_OK,
  GLOBAL_OPTIONS,
  flag,
  parse,
  profileOf,
  UsageError,
  type OptionSpec,
} from '../args.ts'
import { openAdmin, type AdminCommandOptions } from '../admin-command.ts'
import {
  fetchSettings,
  fetchSettingsDocument,
  linesOf,
  type SettingsNamespaceRecord,
} from '../admin-client-settings.ts'
import { dshHome, moumantaiHome, presetRoot, profileDir } from '../paths.ts'
import type { Io } from '../io.ts'

const OPTIONS: OptionSpec = { ...GLOBAL_OPTIONS, local: { type: 'boolean' } }

/**
 * Run an editor and wait for it.
 *
 * Injected so a test can assert what `config edit` would have launched without
 * a terminal ever being involved; the default is `node:child_process.spawn`
 * with inherited stdio, which is what makes a full-screen editor usable.
 */
export type EditorSpawn = (command: string, args: readonly string[]) => Promise<number>

/** What `runConfig` accepts beyond the admin transport overrides. */
export interface ConfigCommandOptions extends AdminCommandOptions {
  /** Replaces the editor launcher. */
  spawn?: EditorSpawn
  /**
   * Whether there is a terminal to hand the editor. Defaults to
   * `process.stdin.isTTY`; without one, `config edit` prints the path instead
   * of launching an editor into a pipe.
   */
  tty?: boolean
}

/** The header a freshly created profile patch document carries. */
const DOCUMENT_HEADER = [
  '# Moumantai profile patch (YAML). Each entry patches a plugin row by `id`; see',
  '# `moumantai config show` for every namespace, its keys and their defaults.',
  '[]',
  '',
].join('\n')

/** `node:child_process.spawn`, awaited for its exit code. */
const defaultSpawn: EditorSpawn = async (command, args) =>
  await new Promise<number>((resolve, reject) => {
    const child = spawnProcess(command, [...args], { stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? 0))
  })

/**
 * The editor to open the settings document in.
 *
 * `$VISUAL` before `$EDITOR` is the POSIX order (`VISUAL` is the full-screen
 * one). `notepad` on Windows because a Windows shell has neither variable set
 * and there is a guaranteed editor; elsewhere an unset pair means "this shell
 * has no editor", which is reported rather than guessed at.
 *
 * @param env - the environment.
 * @param platform - `process.platform`.
 * @returns the command and its leading arguments, or `undefined`.
 */
export function editorOf(
  env: Record<string, string | undefined>,
  platform: string = process.platform,
): { command: string; args: string[] } | undefined {
  const raw = (env['VISUAL'] ?? env['EDITOR'] ?? '').trim()
  // `EDITOR="code -w"` is ordinary; splitting on whitespace is what a shell
  // would have done, and is enough short of a full command-line parse.
  const parts = raw.length > 0 ? raw.split(/\s+/) : platform === 'win32' ? ['notepad'] : []
  const [command, ...args] = parts
  return command === undefined ? undefined : { command, args }
}

/**
 * `moumantai config show|edit`.
 *
 * @param io - the terminal.
 * @param argv - arguments after `config`.
 * @param options - admin transport overrides, the editor launcher, the TTY flag.
 * @returns the exit code.
 */
export async function runConfig(
  io: Io,
  argv: string[],
  options: ConfigCommandOptions = {},
): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === 'edit') return await configEdit(io, rest, options)
  if (sub !== undefined && sub !== 'show')
    throw new UsageError(`unknown config subcommand "${sub}"`)
  return await configShow(io, rest, options)
}

/**
 * `moumantai config show` — the host's own facts, then every settings namespace
 * with the layer each value came from.
 *
 * Moumantai's namespaces are printed first because they are the ones this CLI's
 * verbs act on; DSH's follow, because `settings.yaml` is ONE document and a
 * view that showed only half of it would disagree with the file `config edit`
 * opens.
 */
async function configShow(io: Io, argv: string[], options: ConfigCommandOptions): Promise<number> {
  const parsed = parse(argv, OPTIONS)
  const client = await openAdmin(io, parsed, options)
  const config = await client.config()
  const namespaces = ordered(await fetchSettings(client))
  if (flag(parsed, 'json')) {
    // Every field the payload used to carry stays at the top level; the raw
    // descriptors ride beside them, so a script that read `pairingRequired`
    // still works and one that wants provenance has it.
    io.out(JSON.stringify({ ...config, namespaces }, undefined, 2))
    return EXIT_OK
  }
  io.out(`profile:         ${config.profile}`)
  io.out(`dsh home:        ${config.dshHome}`)
  io.out(`device port:     ${String(config.devicePort)}`)
  io.out(`pairing:         ${config.pairingRequired ? 'required' : 'open'}`)
  io.out(`version:         ${config.version}`)
  io.out(`admin endpoint:  ${client.url}`)

  for (const record of namespaces) {
    io.out('')
    io.out(`[${record.ns}]  applies: ${record.applies ?? 'live'}`)
    const lines = linesOf(record)
    if (lines.length === 0) {
      io.out('  (no keys)')
      continue
    }
    const width = Math.max(...lines.map((line) => line.key.length))
    for (const line of lines) {
      io.out(`  ${line.key.padEnd(width)}  ${render(line.value).padEnd(24)}  ${line.layer}`)
    }
  }
  return EXIT_OK
}

/**
 * `moumantai config edit` — open the active profile's `cordis.patch.yml` in `$EDITOR`.
 *
 * The path comes from the HOST (`ctx.settings.prepareDocument()`), because the
 * host is the authority on which profile is live. `--local` is the escape hatch
 * for a machine whose host is not running, resolving the selected profile's
 * `cordis.patch.yml` and creating an empty patch list (`[]`) with a comment
 * header when absent.
 */
async function configEdit(io: Io, argv: string[], options: ConfigCommandOptions): Promise<number> {
  const parsed = parse(argv, OPTIONS)
  const json = flag(parsed, 'json')

  let document: string
  if (flag(parsed, 'local')) {
    document = path.join(profileDir(profileOf(parsed, io.env), io.env), 'cordis.patch.yml')
    if (!existsSync(document)) {
      mkdirSync(path.dirname(document), { recursive: true })
      writeFileSync(document, DOCUMENT_HEADER, 'utf8')
    }
  } else {
    const client = await openAdmin(io, parsed, options)
    document = (await fetchSettingsDocument(client)).path
  }

  const editor = editorOf(io.env)
  const tty = options.tty ?? process.stdin.isTTY === true
  if (!tty || editor === undefined) {
    // Nothing to attach an editor to (a pipe, CI), or no editor to attach.
    // Printing the path is the useful answer and NOT a failure: `moumantai
    // config edit --json | jq -r .path` is how a script finds the document.
    if (json) io.out(JSON.stringify({ path: document, opened: false }, undefined, 2))
    else {
      io.out(document)
      if (editor === undefined && tty) {
        io.err('no $VISUAL or $EDITOR set; open the path above yourself.')
      }
    }
    return EXIT_OK
  }

  const spawn = options.spawn ?? defaultSpawn
  // The editor's exit code is the command's: an operator who quits `vi` with
  // `:cq` to abandon an edit means it, and a wrapper that swallowed that would
  // report success for a file the editor may have left half-written.
  return await spawn(editor.command, [...editor.args, document])
}

/** Moumantai's namespaces first, then the host's, each in the order given. */
function ordered(records: SettingsNamespaceRecord[]): SettingsNamespaceRecord[] {
  const isMmt = (ns: string): boolean => ns.startsWith('mmt-') || ns.startsWith('moumantai-')
  const mine = records.filter((record) => isMmt(record.ns))
  return [...mine, ...records.filter((record) => !isMmt(record.ns))]
}

/** One value on one line: JSON, so `[]` and `""` are visible as themselves. */
function render(value: unknown): string {
  const text = JSON.stringify(value) ?? 'undefined'
  return text.length <= 60 ? text : `${text.slice(0, 57)}...`
}

/**
 * `moumantai workspace path`.
 *
 * @param io - the terminal.
 * @param argv - arguments after `workspace`.
 * @param options - admin transport overrides.
 * @returns the exit code.
 */
export async function runWorkspace(
  io: Io,
  argv: string[],
  options: AdminCommandOptions = {},
): Promise<number> {
  const [sub, ...rest] = argv
  if (sub !== undefined && sub !== 'path')
    throw new UsageError(`unknown workspace subcommand "${sub}"`)
  const parsed = parse(rest, OPTIONS)
  const json = flag(parsed, 'json')

  if (flag(parsed, 'local')) {
    const local = {
      dshHome: dshHome(io.env),
      moumantaiHome: moumantaiHome(io.env),
      presets: presetRoot(io.env),
    }
    if (json) io.out(JSON.stringify({ ...local, source: 'local' }, undefined, 2))
    else {
      io.out(local.moumantaiHome)
      io.out(`  dsh home:  ${local.dshHome}`)
      io.out(`  presets:   ${local.presets}`)
      io.out('  source:    resolved locally; the host was not asked')
    }
    return EXIT_OK
  }

  const client = await openAdmin(io, parsed, options)
  const config = await client.config()
  const home = config.dshHome
  if (json) {
    io.out(
      JSON.stringify(
        {
          dshHome: home,
          moumantaiHome: `${home}/moumantai`,
          profile: config.profile,
          source: 'host',
        },
        undefined,
        2,
      ),
    )
    return EXIT_OK
  }
  io.out(`${home}/moumantai`)
  io.out(`  dsh home:  ${home}`)
  io.out(`  profile:   ${config.profile}`)
  io.out('  source:    the running host')
  return EXIT_OK
}

/**
 * `moumantai healthz`.
 *
 * @param io - the terminal.
 * @param argv - arguments after the verb.
 * @param options - admin transport overrides.
 * @returns the exit code.
 */
export async function runHealthz(
  io: Io,
  argv: string[],
  options: AdminCommandOptions = {},
): Promise<number> {
  const parsed = parse(argv, OPTIONS)
  const client = await openAdmin(io, parsed, options)
  const health = await client.healthz()
  if (flag(parsed, 'json')) {
    io.out(JSON.stringify(health, undefined, 2))
    return EXIT_OK
  }
  io.out(`ok           ${health.ok ? 'yes' : 'no'}`)
  io.out(`pid          ${String(health.pid)}`)
  io.out(`uptime       ${String(Math.round(health.uptimeMs / 1000))}s`)
  io.out(`device port  ${String(health.devicePort)}`)
  return EXIT_OK
}
