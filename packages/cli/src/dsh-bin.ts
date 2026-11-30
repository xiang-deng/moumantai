/**
 * Locating and spawning the `dsh` launcher.
 *
 * `moumantai start` is `dsh --profile <p>` under plain Node — no TS loader
 * anywhere on the product path, so host packages resolve through their published
 * `exports` to built `lib/`. Spawning the launcher rather than importing it
 * keeps the host's process lifetime, signal handling and `process.exit` where
 * they belong: in the host process, not inside the CLI.
 *
 * @module @moumantai/cli/dsh-bin
 */
import { createRequire } from 'node:module'
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import path from 'node:path'
import { repoCheckout, REPO_ROOT } from './checkout.ts'

const require = createRequire(import.meta.url)

export { REPO_ROOT }

/** Absolute path of the published `dsh` launcher bin. */
export function dshBinPath(): string {
  const pkg = require.resolve('@deepseek-ai/dsh/package.json')
  return path.join(path.dirname(pkg), 'lib', 'bin.js')
}

/**
 * argv for the `dsh` launcher under plain Node.
 *
 * @param args - the launcher's own arguments.
 * @returns `[node, bin, ...args]`.
 */
export function dshArgv(args: string[]): [string, ...string[]] {
  return [process.execPath, dshBinPath(), ...args]
}

/**
 * Spawn the `dsh` launcher.
 *
 * The default cwd is the checkout when the CLI runs from one (the host's own
 * `.env` and workspace live there) and the invocation directory otherwise — an
 * installed CLI has no repository to anchor on.
 *
 * @param args - launcher arguments.
 * @param opts - spawn options; `cwd` and `env` are merged over the defaults.
 * @returns the child process.
 */
export function spawnDsh(args: string[], opts: SpawnOptions = {}): ChildProcess {
  const [bin, ...argv] = dshArgv(args)
  return spawn(bin, argv, {
    ...opts,
    cwd: typeof opts.cwd === 'string' ? opts.cwd : (repoCheckout() ?? process.cwd()),
    env: { ...process.env, ...opts.env },
  })
}
