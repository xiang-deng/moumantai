/**
 * `moumantai app setup <id>` — provide the secrets an app declares, one prompt each, committed through the host's credentials store (T7.10 / D2).
 *
 * One rule shapes the whole command: **a secret is typed, never passed**. There
 * is no `--value` flag and there never will be — `process.argv` is readable by
 * every process on the machine and lands in the shell's history file. The
 * prompt is `secret: true`, so nothing reaches the scrollback either, and the
 * value leaves this process exactly once, in a POST body, to the host's own
 * loopback admin listener.
 *
 * The host, not the CLI, decides what is missing: `readiness` is recomputed on
 * every call from `ctx.credentials`, so a value someone put in
 * `.credentials.yaml` by hand is already accounted for and never prompted for.
 *
 * @module @moumantai/cli/commands/app-setup
 */
import { EXIT_ERROR, EXIT_OK, flag, requirePositional, UsageError, type Parsed } from '../args.ts'
import type { AdminClient } from '../admin-client.ts'
import { fetchReadiness, setAppSecret, type AppReadiness } from '../admin-client-setup.ts'
import type { Io } from '../io.ts'

/**
 * `moumantai app setup <id>`.
 *
 * @param io - the terminal.
 * @param parsed - the parsed arguments after the subcommand.
 * @param client - the admin client for the running host.
 * @returns 0 once the app is `active`, 1 while anything is still missing.
 */
export async function runAppSetup(io: Io, parsed: Parsed, client: AdminClient): Promise<number> {
  const appId = requirePositional(parsed, 0, 'app-id')
  const json = flag(parsed, 'json')

  let readiness = await fetchReadiness(client, appId)

  if (readiness.state === 'needs-approval') {
    // Capabilities first: prompting for a key an unapproved app cannot use yet
    // would be answering a question nobody asked.
    if (json) io.out(JSON.stringify({ readiness }, undefined, 2))
    else {
      io.err(`"${appId}" is waiting for capability approval, not for secrets.`)
      io.err(`  Approve it first: moumantai app approve ${appId}`)
    }
    return EXIT_ERROR
  }

  if (readiness.missing.length === 0) {
    if (json) io.out(JSON.stringify({ readiness }, undefined, 2))
    else io.out(`"${appId}" needs no secrets — every declared reference is set.`)
    return EXIT_OK
  }

  const skipped: string[] = []
  if (!json) {
    io.out(`"${appId}" needs ${String(readiness.missing.length)} secret(s).`)
    io.out("Values are read from this terminal and stored in the host's credentials file.")
    io.out('Press enter to skip one.')
  }

  for (const item of readiness.missing) {
    const answer = (await readSecret(io, `${item.secret} (${item.ref}): `, appId, readiness)).trim()
    if (answer === '') {
      skipped.push(item.secret)
      if (!json) io.out(`  skipped ${item.secret} — nothing was stored`)
      continue
    }
    // The host answers with the readiness AFTER the write, so the last one is
    // the truth this command reports; nothing is recomputed on this side.
    readiness = await setAppSecret(client, appId, item.secret, answer)
  }

  if (json) {
    io.out(JSON.stringify({ readiness, skipped }, undefined, 2))
    return readiness.state === 'active' ? EXIT_OK : EXIT_ERROR
  }

  if (readiness.state === 'active') {
    io.out(`"${appId}" is ready.`)
    return EXIT_OK
  }
  io.err(`"${appId}" is still not ready; ${String(readiness.missing.length)} secret(s) unset:`)
  for (const item of readiness.missing) io.err(`  ${item.secret} → ${item.ref}`)
  return EXIT_ERROR
}

/**
 * Read one secret, or refuse when this process has no terminal to read from.
 *
 * {@link Io} does not expose the underlying stream, so the process's own stdin
 * is the only thing to ask — and a piped or redirected stdin does not FAIL a
 * `readline.question`, it never settles it (checked on Node 22.19), so a plain
 * read would leave the command hanging on a half-printed prompt with no output
 * and no exit code. The withdrawal signal `Io.readLine` already accepts is the
 * documented way out, and arming it on a TIMER rather than immediately is what
 * keeps a scripted {@link Io} working: a scripted answer resolves on a
 * microtask, which always precedes the macrotask that aborts.
 *
 * @param io - the terminal.
 * @param prompt - the question, already naming the secret and its reference.
 * @param appId - the app, for the refusal message.
 * @param readiness - what is still missing, for the refusal message.
 * @returns the typed line, possibly empty (a deliberate skip).
 * @throws {UsageError} when stdin cannot answer.
 */
async function readSecret(
  io: Io,
  prompt: string,
  appId: string,
  readiness: AppReadiness,
): Promise<string> {
  const controller = new AbortController()
  const timer =
    process.stdin.isTTY === true ? undefined : setTimeout(() => void controller.abort(), 0)
  try {
    return await io.readLine({ prompt, secret: true, signal: controller.signal })
  } catch {
    throw new UsageError(nonInteractiveHelp(appId, readiness))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * What to do instead, when there is no terminal.
 *
 * Both alternatives are the credential seam's own layers, named concretely:
 * the process environment (which OUTRANKS the file, so it also shadows
 * anything `app setup` would write) and the provider's writable document.
 *
 * @param appId - the app being set up.
 * @param readiness - the references still unset.
 * @returns the multi-line message.
 */
function nonInteractiveHelp(appId: string, readiness: AppReadiness): string {
  const lines = [
    `moumantai app setup ${appId} needs a terminal: a secret is typed at a prompt, never passed on the command line.`,
    'Without one, set the reference where the host already looks for it:',
  ]
  for (const item of readiness.missing) {
    lines.push(`  ${item.ref}=<value>            # in the host's environment, or`)
    lines.push(`  ${item.ref}: <value>           # a line in $DSH_HOME/.credentials.yaml`)
  }
  lines.push(
    'The environment wins over the file, and the host re-reads both, so neither needs a restart.',
  )
  return lines.join('\n')
}
