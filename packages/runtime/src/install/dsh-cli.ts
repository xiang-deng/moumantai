/**
 * Driving `dsh plugin` from inside the running host.
 *
 * The mini-app plane must not import `@moumantai/cli` (the shell's CLI is above
 * it) nor `@deepseek-ai/dsh` (a value edge outside the four packages the boundary
 * gate allows), so package installation goes through the dsh **bin**, spawned as
 * a child process. `dsh plugin --profile <p> add <spec>` is a thin pnpm forwarder
 * that initializes the profile on first use and reconciles `dsh.profile.bundles`
 * afterwards — the same path a user would take by hand.
 *
 * Locating the bin, in order:
 *  1. an explicit `dshBin` in the row config (tests, unusual layouts);
 *  2. `require.resolve('@deepseek-ai/dsh/package.json')` → `lib/bin.js`;
 *  3. `process.argv[1]`, which IS the dsh bin whenever this row is mounted by a
 *     `dsh` boot.
 *
 * @module @moumantai/runtime/app/dsh-cli
 */
import { MoumantaiRuntimeError } from '../errors.ts'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

/** A `dsh plugin` invocation that exited non-zero, with its output attached. */
export class DshCommandError extends MoumantaiRuntimeError {
  readonly code = 'DSH_COMMAND_FAILED'
  constructor(
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly output: string,
  ) {
    super(`dsh ${args.join(' ')} exited ${exitCode ?? 'by signal'}\n${output.slice(-4000)}`)
    this.name = 'DshCommandError'
  }
}

/** The dsh launcher could not be located, so packages cannot be installed. */
export class DshBinNotFoundError extends MoumantaiRuntimeError {
  readonly code = 'DSH_BIN_NOT_FOUND'
  constructor() {
    super('cannot locate the dsh launcher; set the installer row config `dshBin`')
    this.name = 'DshBinNotFoundError'
  }
}

/**
 * Absolute path of the `dsh` launcher.
 *
 * @param override - an explicit path from config.
 * @returns the launcher path.
 * @throws {DshBinNotFoundError} when no candidate exists.
 */
export function dshBinPath(override?: string): string {
  if (override && fs.existsSync(override)) return override
  try {
    const pkg = createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')
    const bin = path.join(path.dirname(pkg), 'lib', 'bin.js')
    if (fs.existsSync(bin)) return bin
  } catch {
    /* not resolvable from here; fall through to the running launcher */
  }
  const running = process.argv[1]
  if (running && /[\\/]dsh[\\/]lib[\\/]bin\.js$/.test(running) && fs.existsSync(running))
    return running
  throw new DshBinNotFoundError()
}

/**
 * A `dsh` invocation that outlived its deadline. The launcher and every process
 * it started (pnpm, and whatever pnpm runs) were killed before this was thrown.
 */
export class DshTimeoutError extends MoumantaiRuntimeError {
  readonly code = 'DSH_COMMAND_TIMEOUT'
  constructor(
    readonly args: readonly string[],
    readonly timeoutMs: number,
    readonly output: string,
  ) {
    super(
      `dsh ${args.join(' ')} did not finish within ${String(timeoutMs / 1000)}s; ` +
        `it was stopped with every process it started\n${output.slice(-4000)}`,
    )
    this.name = 'DshTimeoutError'
  }
}

/** Options for one launcher invocation. */
interface RunDshOptions {
  /** Explicit launcher path. */
  dshBin?: string
  /** `DSH_HOME` for the child; defaults to the host's own. */
  home?: string
  /** Working directory; relative pnpm path specs anchor to it, so pass absolutes. */
  cwd?: string
  /** Hard timeout; the launcher's whole process tree is killed and the call rejects. */
  timeoutMs?: number
}

/**
 * How long the output may keep draining after the launcher has exited. Its
 * pipes close when the LAST holder exits, and a grandchild that inherited them
 * must not be able to hold the call open.
 */
const DRAIN_MS = 1_000

/**
 * Kill a child and everything it started. On Windows `taskkill /T` walks the
 * tree by parent pid; on POSIX the child leads its own process group
 * (`detached`), so the group is the tree.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

/**
 * Run the dsh launcher and collect its output.
 *
 * The launcher is a pnpm forwarder, so a timeout kills its whole process tree:
 * killing the launcher alone leaves pnpm running with the output pipes open.
 * The call settles on the launcher's `exit` (after {@link DRAIN_MS} for the
 * output, or sooner on `close`), never on `close` alone, for the same reason.
 *
 * @param args - launcher arguments, e.g. `['plugin', '--profile', 'moumantai', 'add', dir]`.
 * @param options - launcher path, home, cwd and timeout (default 300 s).
 * @returns the combined stdout/stderr on success.
 * @throws {DshCommandError} on a non-zero exit.
 * @throws {DshTimeoutError} when the deadline passes first.
 */
export function runDsh(args: readonly string[], options: RunDshOptions = {}): Promise<string> {
  const bin = dshBinPath(options.dshBin)
  const env = { ...process.env }
  if (options.home) env.DSH_HOME = options.home
  const timeoutMs = options.timeoutMs ?? 300_000
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: options.cwd ?? process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // POSIX: a process group of its own, which is what `killTree` kills.
      detached: process.platform !== 'win32',
    })
    let output = ''
    child.stdout?.on('data', (c: Buffer) => (output += c.toString()))
    child.stderr?.on('data', (c: Buffer) => (output += c.toString()))

    // A detached group no longer dies with this process; take it down on exit.
    const onHostExit = (): void => killTree(child)
    process.once('exit', onHostExit)
    let drain: NodeJS.Timeout | undefined
    let settled = false
    const settle = (outcome: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(drain)
      process.off('exit', onHostExit)
      child.stdout?.destroy()
      child.stderr?.destroy()
      outcome()
    }
    const finish = (code: number | null): void =>
      settle(() => (code === 0 ? resolve(output) : reject(new DshCommandError(args, code, output))))

    const timer = setTimeout(() => {
      killTree(child)
      settle(() => reject(new DshTimeoutError(args, timeoutMs, output)))
    }, timeoutMs)
    child.on('error', (err) => settle(() => reject(err)))
    child.on('exit', (code) => {
      drain = setTimeout(() => finish(code), DRAIN_MS)
    })
    child.on('close', finish)
  })
}
