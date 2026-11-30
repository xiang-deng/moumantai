/**
 * What the E2E spec uses to talk to everything that is not the browser.
 *
 * Three surfaces, and each one is the real thing a user has:
 *
 *  * {@link cli} spawns `node packages/cli/lib/bin.js …` as a SEPARATE process
 *    with `DSH_HOME` set, so the command finds the host exactly the way a shell
 *    does — through `$DSH_HOME/moumantai/admin.json`. Built `lib/`, plain Node,
 *    no TS loader: that is how `moumantai` ships.
 *  * {@link adminEndpoint} reads that same rendezvous file, so the spec can hit
 *    `/healthz` without the CLI in the middle.
 *  * {@link restartServer} asks `with_server.py` — which owns the processes — to
 *    restart one, over its control socket. The reply comes back only once the
 *    port is listening again.
 *
 * @module clients/pwa/tests/e2e/harness/cli
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** `clients/pwa/tests/e2e/harness` → the checkout root. */
export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
)

/** The shipped entry point, as `moumantai` resolves to it. */
export const CLI_BIN = path.join(REPO_ROOT, 'packages', 'cli', 'lib', 'bin.js')

/** The `$DSH_HOME` the harness minted for this run. */
export function dshHome(): string {
  const home = process.env.DSH_HOME
  if (home === undefined || home === '') {
    throw new Error('DSH_HOME is not set — run this suite through `task e2e`')
  }
  return home
}

/** One finished CLI invocation. */
export interface CliRun {
  status: number
  stdout: string
  stderr: string
}

/**
 * Run one `moumantai …` invocation against the harness's home.
 *
 * Asynchronous on purpose: `spawnSync` from inside a Playwright worker blocks
 * the worker's event loop, and the CLI's HTTP round trip to the host does not
 * need it (the same deadlock `packages/device-server/tests/cli-against-realm.test.ts`
 * documents for the in-process host).
 *
 * @param args - CLI arguments, e.g. `['app', 'list', '--json']`.
 * @returns exit code and both streams.
 */
export async function cli(args: string[]): Promise<CliRun> {
  const child = spawn(process.execPath, [CLI_BIN, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, DSH_HOME: dshHome() },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => void (stdout += chunk))
  child.stderr.on('data', (chunk: string) => void (stderr += chunk))
  const status = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? -1))
  })
  return { status, stdout, stderr }
}

/**
 * Run a CLI command and fail loudly on a non-zero exit.
 *
 * @param args - CLI arguments.
 * @returns the run, for assertions on its output.
 */
export async function cliOk(args: string[]): Promise<CliRun> {
  const run = await cli(args)
  if (run.status !== 0) {
    throw new Error(
      `moumantai ${args.join(' ')} exited ${String(run.status)}\n${run.stdout}\n${run.stderr}`,
    )
  }
  return run
}

/** Run a CLI command with `--json` and parse its stdout. */
export async function cliJson<T>(args: string[]): Promise<T> {
  const run = await cliOk([...args, '--json'])
  return JSON.parse(run.stdout) as T
}

/** The `admin.json` rendezvous file the host writes on listen. */
export interface AdminEndpoint {
  url: string
  token: string
  pid: number
  startedAt: string
}

/** Read `$DSH_HOME/moumantai/admin.json`. */
export function adminEndpoint(): AdminEndpoint {
  const file = path.join(dshHome(), 'moumantai', 'admin.json')
  return JSON.parse(readFileSync(file, 'utf8')) as AdminEndpoint
}

/** The control rendezvous `with_server.py` wrote. */
export interface HarnessControl {
  controlPort: number
  dshHome: string | null
  servers: Array<{ index: number; label: string; port: number; pid: number | null }>
}

/** Read the harness control file named by `WITH_SERVER_CONTROL`. */
export function harnessControl(): HarnessControl {
  const file = process.env.WITH_SERVER_CONTROL
  if (file === undefined || file === '') {
    throw new Error('WITH_SERVER_CONTROL is not set — run this suite through `task e2e`')
  }
  return JSON.parse(readFileSync(file, 'utf8')) as HarnessControl
}

/** One control-socket reply. */
interface ControlReply {
  ok: boolean
  error?: string
  pid?: number
}

/**
 * Ask the harness to restart one of its servers.
 *
 * @param label - the server's `--label` (`host`, `pwa`).
 * @returns the new pid.
 * @throws when the harness refused or the server did not come back.
 */
export async function restartServer(label: string): Promise<number> {
  const control = harnessControl()
  const server = control.servers.find((s) => s.label === label)
  if (server === undefined) throw new Error(`no harness server labelled "${label}"`)
  const reply = await controlRequest(control.controlPort, { op: 'restart', server: server.index })
  if (!reply.ok) throw new Error(`restart ${label} failed: ${reply.error ?? 'unknown'}`)
  return reply.pid ?? -1
}

/** Send one JSON line to the control socket and read one back. */
function controlRequest(port: number, request: unknown): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(`${JSON.stringify(request)}\n`)
    })
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const at = buffer.indexOf('\n')
      if (at < 0) return
      socket.end()
      try {
        resolve(JSON.parse(buffer.slice(0, at)) as ControlReply)
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    socket.on('error', reject)
    socket.setTimeout(180_000, () => {
      socket.destroy()
      reject(new Error('control socket timed out'))
    })
  })
}

/** Poll `fn` until it returns something truthy. */
export async function waitFor<T>(
  fn: () => T | Promise<T>,
  label: string,
  timeoutMs = 60_000,
  stepMs = 250,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try {
      const value = await fn()
      if (value) return value as NonNullable<T>
      last = value
    } catch (error) {
      last = error
    }
    if (Date.now() >= deadline) {
      const detail = last instanceof Error ? `: ${last.message}` : ''
      throw new Error(`timed out after ${String(timeoutMs)}ms waiting for ${label}${detail}`)
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
}
