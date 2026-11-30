/**
 * `moumantai start` and `moumantai dev` — run the host.
 *
 * Both are the same spawn; `dev` sets `MOUMANTAI_DEV=1`, which is what the
 * `mmt-dev-watch` and `mmt-drafts` rows are gated on, and `start` clears it so
 * a flag exported in the shell does not turn a plain start into a dev host. The
 * CLI stays in the foreground so Ctrl-C reaches the host and exits with the
 * host's own code. On POSIX SIGINT/SIGTERM are forwarded. On Windows the host
 * shares the console and gets Ctrl-C itself, and `kill()` there is
 * TerminateProcess — so the CLI only waits while the host disposes.
 *
 * @module @moumantai/cli/commands/start
 */
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EXIT_ERROR, EXIT_UNAVAILABLE, GLOBAL_OPTIONS, parse, profileOf } from '../args.ts'
import { adminClient, HostNotRunningError } from '../admin-client.ts'
import { spawnDsh } from '../dsh-bin.ts'
import type { FetchLike } from '../admin-client.ts'
import type { Io } from '../io.ts'

/** How the host is launched; injected so a test can assert the argv without a process. */
export type Spawner = (args: string[], opts: SpawnOptions) => ChildProcess

/** Signals forwarded to the host. */
const FORWARDED: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']

/**
 * Whether a Moumantai host is already up on this `$DSH_HOME`.
 *
 * ONE process per home, and the reason is not politeness: the session JSONL
 * writer and every app's sqlite handle are single-owner, so a second host
 * corrupts the first one's data rather than failing to start. The check is two
 * independent signals, both required, because either alone is wrong:
 *
 *  - `admin.json` names a live **pid** — a stale file from a crash names a dead
 *    one, and refusing on the file alone would make a crash permanently
 *    unstartable.
 *  - `/healthz` **answers** on the port in it — a recycled pid (another process
 *    now holds that number) would otherwise refuse a perfectly free home.
 *
 * @param io - the terminal (for `env`).
 * @param fetchImpl - override for tests.
 * @returns the running host's pid, or `undefined` when the home is free.
 */
export async function runningHost(
  io: Io,
  fetchImpl: FetchLike = fetch,
): Promise<{ pid: number; url: string } | undefined> {
  let client
  try {
    client = adminClient(io.env, fetchImpl)
  } catch (error) {
    if (error instanceof HostNotRunningError) return undefined
    throw error
  }
  if (client.pid > 0 && !pidAlive(client.pid)) return undefined
  try {
    const health = await client.healthz()
    if (health.ok !== true) return undefined
    return { pid: health.pid || client.pid, url: client.url }
  } catch {
    // Nothing listening, or it answered something else: the file is stale.
    return undefined
  }
}

/** Whether a pid names a live process (signal 0 does not deliver anything). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means it exists and belongs to someone else, which still counts.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Spawn `dsh --profile <p>` and wait for it.
 *
 * @param io - the terminal (only used for diagnostics; the child inherits stdio).
 * @param argv - arguments after the verb.
 * @param options - `dev` adds `MOUMANTAI_DEV=1`; `spawner` overrides the spawn.
 * @returns the host's exit code.
 */
export async function runStart(
  io: Io,
  argv: string[],
  options: { dev?: boolean; spawner?: Spawner; fetchImpl?: FetchLike } = {},
): Promise<number> {
  const parsed = parse(argv, GLOBAL_OPTIONS)
  const profile = profileOf(parsed, io.env)
  const spawner = options.spawner ?? spawnDsh
  const env = { MOUMANTAI_DEV: options.dev === true ? '1' : undefined }

  const already = await runningHost(io, options.fetchImpl ?? fetch)
  if (already !== undefined) {
    io.err(
      `a Moumantai host is already running (pid ${String(already.pid)}, admin ${already.url}).`,
    )
    io.err('  One process per $DSH_HOME: the session log and the app databases are single-owner.')
    io.err('  Stop it first, or point DSH_HOME at another home.')
    return EXIT_UNAVAILABLE
  }

  const child = spawner(['--profile', profile], { stdio: 'inherit', env })

  // On win32 the handler still has to exist: without one, Ctrl-C ends the CLI
  // before the host it is waiting for has finished disposing.
  const forwards = process.platform !== 'win32'
  const forward = (signal: NodeJS.Signals) => (): void => {
    if (forwards && !child.killed) child.kill(signal)
  }
  const handlers = FORWARDED.map((signal) => [signal, forward(signal)] as const)
  for (const [signal, handler] of handlers) process.on(signal, handler)

  try {
    return await new Promise<number>((resolve) => {
      child.on('error', (error) => {
        io.err(`failed to start the host: ${error.message}`)
        resolve(EXIT_ERROR)
      })
      child.on('exit', (code) => {
        // A host killed by a signal has no exit code; report it as an error
        // rather than as success, which is what a shell would do.
        resolve(code ?? EXIT_ERROR)
      })
    })
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}
