/**
 * `moumantai app …` — the installed-app surface, over the admin API.
 *
 * Installing is not a local script. It writes a loader row through the live
 * `ctx.loader`, an agent preset where the running roster will discover it, and a
 * migration that must not race the generation currently holding the database
 * open — all of which need the host process. So every verb here is an HTTP call
 * to the host, and `migrate-gen` (which touches only an app's own source tree)
 * is the single exception that runs locally.
 *
 * @module @moumantai/cli/commands/app
 */
import path from 'node:path'
import { statSync } from 'node:fs'
import {
  EXIT_ERROR,
  EXIT_OK,
  GLOBAL_OPTIONS,
  flag,
  optionalString,
  parse,
  requirePositional,
  subcommandOf,
  UsageError,
  type OptionSpec,
} from '../args.ts'
import { shortBuild } from '@moumantai/runtime'
import type { InstallRecord } from '../admin-client.ts'
import { openAdmin, type AdminCommandOptions } from '../admin-command.ts'
import { runMigrateGen } from './migrate-gen.ts'
import { runAppSetup } from './app-setup.ts'
import { runAppConfigure } from './app-configure.ts'
import { runAppCacheClear } from './app-cache-clear.ts'
import { resolveInstallTarget, runAppListFrom, runAppSearch } from './app-registry.ts'
import type { Io } from '../io.ts'

/** The subcommands that talk to the host (`migrate-gen` is dispatched before). */
const SUBCOMMANDS = [
  'list',
  'show',
  'install',
  'link',
  'update',
  'approve',
  'setup',
  'configure',
  'search',
  'cache-clear',
  'uninstall',
] as const

const OPTIONS: OptionSpec = {
  ...GLOBAL_OPTIONS,
  approve: { type: 'boolean' },
  purge: { type: 'boolean' },
  /** A registry URL or path for `install`, `search` and `list`. */
  from: { type: 'string' },
  yes: { type: 'boolean' },
  /** `app configure`: one setting per flag, repeatable. */
  set: { type: 'string', multiple: true },
  /** `app configure`: the whole settings section as one JSON object. */
  'set-json': { type: 'string' },
}

export type { AdminCommandOptions } from '../admin-command.ts'

/**
 * Dispatch one `app` subcommand.
 *
 * @param io - the terminal.
 * @param argv - arguments after `app`.
 * @param options - admin transport overrides.
 * @returns the exit code.
 */
export async function runApp(
  io: Io,
  argv: string[],
  options: AdminCommandOptions = {},
): Promise<number> {
  const [sub, ...rest] = argv
  if (sub === undefined)
    throw new UsageError(`usage: moumantai app ${[...SUBCOMMANDS, 'migrate-gen'].join('|')}`)

  // The one subcommand that needs no host: it edits the app's own source tree.
  if (sub === 'migrate-gen') return await runMigrateGen(io, rest)

  const verb = subcommandOf('app', sub, SUBCOMMANDS)
  const parsed = parse(rest, OPTIONS)
  const json = flag(parsed, 'json')
  const client = await openAdmin(io, parsed, options)

  switch (verb) {
    case 'list': {
      const from = optionalString(parsed, 'from')
      if (from !== undefined) return await runAppListFrom(io, parsed, client, from)
      const apps = await client.listApps()
      if (json) {
        io.out(JSON.stringify({ apps }, undefined, 2))
      } else if (apps.length === 0) {
        io.out('No apps installed.')
        io.out('  Install one: moumantai app install <path|spec>')
      } else {
        io.out(`${'APP'.padEnd(20)} ${'VERSION'.padEnd(10)} ${'STATE'.padEnd(12)} SOURCE`)
        for (const app of apps) {
          io.out(
            `${app.appId.padEnd(20)} ${String(app.version).padEnd(10)} ${stateOf(app).padEnd(12)} ${app.sourceKind}: ${app.source}`,
          )
        }
        const staged = apps.filter((a) => a.state === 'staged')
        if (staged.length) {
          io.out('')
          io.out(`${String(staged.length)} app(s) waiting for capability approval:`)
          for (const app of staged) {
            io.out(
              `  moumantai app approve ${app.appId}   # asks for ${app.requestedCapabilities.join(', ')}`,
            )
          }
        }
        const unset = apps.filter((a) => a.readiness?.state === 'needs-setup')
        if (unset.length) {
          io.out('')
          io.out(`${String(unset.length)} app(s) need setup:`)
          for (const app of unset) {
            const refs = (app.readiness?.missing ?? []).map((m) => m.ref).join(', ')
            io.out(`  moumantai app setup ${app.appId}   # needs ${refs}`)
          }
        }
      }
      return EXIT_OK
    }

    case 'show': {
      const appId = requirePositional(parsed, 0, 'app-id')
      const detail = await client.showApp(appId)
      if (json) {
        io.out(JSON.stringify(detail, undefined, 2))
      } else {
        printApp(io, detail.app)
        io.out(`  warm:       ${detail.warm ? 'yes' : 'no'}`)
        // Short hex, the way a git short SHA reads. The full 53-bit value is
        // what the wire and `--json` carry; a person only ever needs to see
        // whether two of these are the same one.
        io.out(`  build:      ${shortBuild(detail.generation)}`)
      }
      return EXIT_OK
    }

    case 'install':
    case 'link': {
      const target = requirePositional(parsed, 0, verb === 'link' ? 'path' : 'src')
      const link = verb === 'link'
      const typed = link || isLocalPath(target, io.cwd) ? path.resolve(io.cwd, target) : target
      // A bare token may be a registry id; a path, git spec or package name
      // passes through untouched.
      const src = link
        ? typed
        : await resolveInstallTarget(io, client, typed, optionalString(parsed, 'from'))
      const { app, warnings } = await client.installApp({
        src,
        approve: flag(parsed, 'approve'),
        link,
      })
      // `resolved` says whether a registry supplied the source or the token went
      // through to pnpm untouched — a script cannot tell otherwise.
      const resolved = src === typed ? 'passthrough' : 'registry'
      if (json) io.out(JSON.stringify({ app, resolved, warnings }, undefined, 2))
      else {
        io.out(
          `Installed "${app.appId}" ${app.version} (${app.sourceKind}: ${app.source}) — ${app.state}.`,
        )
        if (app.state === 'staged') {
          io.out(
            `  It asks for ${app.requestedCapabilities.join(', ')}. Approve with: moumantai app approve ${app.appId}`,
          )
        }
        printWarnings(io, app.appId, warnings)
      }
      return EXIT_OK
    }

    case 'setup':
      return await runAppSetup(io, parsed, client)

    case 'configure':
      return await runAppConfigure(io, parsed, client)

    case 'search':
      return await runAppSearch(io, parsed, client)

    case 'cache-clear':
      return await runAppCacheClear(io, parsed, client)

    case 'update': {
      // No id = every installed app, which is what a user who just pulled their
      // apps checkout means. v1's `app update` had the same shape.
      const appId = parsed.positionals[0]
      const targets =
        appId !== undefined && appId !== ''
          ? [appId]
          : (await client.listApps()).map((app) => app.appId)
      if (targets.length === 0) {
        if (json) io.out(JSON.stringify({ updated: [] }, undefined, 2))
        else io.out('No apps installed.')
        return EXIT_OK
      }
      const updated: InstallRecord[] = []
      const warned: Array<{ appId: string; warnings: string[] }> = []
      const failed: Array<{ appId: string; message: string }> = []
      for (const target of targets) {
        try {
          const outcome = await client.updateApp(target)
          updated.push(outcome.app)
          if (outcome.warnings.length) {
            warned.push({ appId: outcome.app.appId, warnings: outcome.warnings })
          }
        } catch (error) {
          // One broken app must not stop the rest: a bulk update that aborts
          // halfway leaves the user guessing which half ran.
          if (targets.length === 1) throw error
          failed.push({ appId: target, message: describe(error) })
        }
      }
      if (json) io.out(JSON.stringify({ updated, warned, failed }, undefined, 2))
      else {
        for (const app of updated) {
          io.out(
            `Updated "${app.appId}" to ${app.version} (artifact ${app.artifactHash.slice(0, 12)}) — ${app.state}.`,
          )
          const found = warned.find((w) => w.appId === app.appId)
          if (found) printWarnings(io, app.appId, found.warnings)
        }
        for (const failure of failed) io.err(`${failure.appId}: ${failure.message}`)
      }
      return failed.length > 0 ? EXIT_ERROR : EXIT_OK
    }

    case 'approve': {
      const appId = requirePositional(parsed, 0, 'app-id')
      const app = await client.approveApp(appId)
      if (json) io.out(JSON.stringify({ app }, undefined, 2))
      else
        io.out(
          `Approved "${app.appId}": ${app.grantedCapabilities.join(', ') || '(no capabilities)'} — ${app.state}.`,
        )
      return EXIT_OK
    }

    case 'uninstall': {
      const appId = requirePositional(parsed, 0, 'app-id')
      // Data is KEPT unless `--purge` is passed. Uninstalling an app is a
      // reversible act (reinstall it and the face comes back with its rows);
      // deleting the database is not, so it is the flag rather than the default.
      const purge = flag(parsed, 'purge')
      // The host answers an app it does not have with APP_NOT_INSTALLED, so
      // reaching here means it was uninstalled.
      const removed = await client.uninstallApp(appId, purge)
      if (json) io.out(JSON.stringify({ removed, purge }, undefined, 2))
      else {
        io.out(
          `Uninstalled "${appId}"${purge ? ' (data removed)' : ' (data kept; --purge deletes it)'}.`,
        )
      }
      return EXIT_OK
    }
  }
}

/**
 * Print the build's authoring findings under the line that announced it.
 *
 * These are the host's only channel to the author. They were logged and nothing
 * else, on a host whose log the person running `moumantai app install` is not
 * reading — so a face that will never fit a watch, or an image `fit` the
 * renderer quietly drops, was detected on every build and told to nobody who
 * could fix it.
 *
 * On `io.err`, not `io.out`: the exit code stays 0 (a warning never fails an
 * install), and keeping stdout clean means `app install --json` piped into `jq`
 * still parses. Anything that must be machine-read is in the `--json` body.
 *
 * @param io - the terminal.
 * @param appId - the app the findings belong to.
 * @param warnings - one line each, in face order.
 */
function printWarnings(io: Io, appId: string, warnings: readonly string[]): void {
  if (warnings.length === 0) return
  io.err(`${String(warnings.length)} authoring warning(s) for "${appId}":`)
  for (const warning of warnings) io.err(`  - ${warning}`)
}

function printApp(io: Io, app: InstallRecord): void {
  io.out(`${app.appId}  ${app.displayName}`)
  io.out(`  version:    ${app.version}`)
  io.out(`  state:      ${stateOf(app)}`)
  io.out(`  source:     ${app.sourceKind}: ${app.source}`)
  io.out(`  artifact:   ${app.artifactHash}`)
  io.out(`  requested:  ${app.requestedCapabilities.join(', ') || '(none)'}`)
  io.out(`  granted:    ${app.grantedCapabilities.join(', ') || '(none)'}`)
  if (app.secrets !== undefined && app.secrets.length > 0) {
    io.out(`  secrets:    ${app.secrets.join(', ')}`)
  }
  const missing = app.readiness?.missing ?? []
  if (missing.length > 0) {
    // NAMES, not values: the reference is what an operator needs to set the
    // secret by hand, and it is safe to print anywhere the record is.
    io.out('  missing:')
    for (const item of missing) io.out(`    ${item.secret} → ${item.ref}`)
    io.out(`  Provide them with: moumantai app setup ${app.appId}`)
  }
}

/**
 * What the STATE column says for one app.
 *
 * The stored `state` is the durable lifecycle; `needs-setup` is the one thing
 * the host computes from the credential store on every read. An app whose
 * record says `active` but whose declared secret has no value cannot start, and
 * printing `active` for it is the confusion this column exists to remove.
 *
 * Everything else prints as STORED, which is what `disabled` and `needs-repair`
 * did before readiness existed and must keep doing: readiness reports those
 * verbatim, so branching on it here would only be a second way to say the same
 * word — and a wrong one the day the two vocabularies drift.
 *
 * @param app - the record as the admin API returned it.
 * @returns the state to print.
 */
function stateOf(app: InstallRecord): string {
  return app.readiness?.state === 'needs-setup' ? 'needs-setup' : String(app.state)
}

/** One failure's message, without the code the printer adds separately. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether an install target names a directory rather than a registry id, a git
 * spec, or a package name.
 *
 * The explicit forms (`./x`, `/x`, `file:x`, `C:\x`) are a path whether or not
 * anything is there, so a typo reports a missing directory instead of being
 * handed to pnpm. A bare relative path like `apps/spend-tracker` is the
 * ambiguous one: pnpm reads it as the git shorthand `github:apps/spend-tracker`
 * and tries to clone it, which is exactly what the README's own quick-start
 * command hit. It is claimed as a path only when that directory really exists,
 * so `github:owner/repo` and `owner/repo#ref%26path:/sub` still pass through.
 *
 * A bare token with no separator is never a path, even when a directory of that
 * name is in the way: that is the registry-id namespace, and `./name` is how a
 * user asks for the directory instead.
 *
 * `commands/registry.ts` deliberately asks a different question. A registry
 * target is only ever a URL or a directory, so there anything without a scheme
 * is a path; here it may equally be an id or a package.
 *
 * @param src - the positional the user typed.
 * @param cwd - the directory the CLI was invoked from.
 * @returns `true` when `src` should be resolved against `cwd`.
 */
function isLocalPath(src: string, cwd: string): boolean {
  if (
    src.startsWith('.') ||
    src.startsWith('/') ||
    src.startsWith('file:') ||
    /^[A-Za-z]:[\\/]/.test(src)
  ) {
    return true
  }
  if (!src.includes('/') && !src.includes('\\')) return false
  // `github:`, `https:`, `git+ssh:` and friends are pnpm's business, never ours.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(src)) return false
  try {
    return statSync(path.resolve(cwd, src)).isDirectory()
  } catch {
    return false
  }
}
