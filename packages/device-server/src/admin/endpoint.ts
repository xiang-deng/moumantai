/**
 * `$DSH_HOME/moumantai/admin.json` — how a CLI process finds the running host.
 *
 * The admin server binds an EPHEMERAL loopback port by default, so its address
 * cannot be guessed or hardcoded; the file is the rendezvous. The bearer token
 * inside it is minted per process start, which is what makes the file itself the
 * credential: a process that can read `$DSH_HOME` is already trusted with every
 * app database under it, and one that cannot read it cannot drive the host.
 *
 * The file is deleted on dispose. A stale file left by a crash is not a security
 * hole (the token is dead and the port refuses), and the CLI reports it as
 * "the host is not running" because the connection fails.
 *
 * @module @moumantai/device-server/admin/endpoint
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { adminEndpointPath, moumantaiHome as moumantaiHomeOf } from '@moumantai/runtime'

/** What the file carries (stage-5 contract §3). */
export interface AdminEndpointFile {
  url: string
  token: string
  pid: number
  startedAt: string
}

/** A fresh 32-byte bearer token, hex. */
export function mintToken(): string {
  return randomBytes(32).toString('hex')
}

/**
 * Whether an `Authorization` header carries this process's token.
 *
 * Constant-time in the token bytes. A plain `!==` on a 64-character hex secret
 * returns as soon as it finds a differing byte, and this listener is reachable
 * by every local process, including one that can time a few thousand requests
 * and learn the token a nibble at a time. The length comparison is not
 * constant-time and does not need to be: the token length is public.
 *
 * @param header - the raw `Authorization` header, if any.
 * @param token - this process's token.
 * @returns whether the header authorizes the request.
 */
export function tokenMatches(header: string | undefined, token: string): boolean {
  if (header === undefined) return false
  const expected = Buffer.from(`Bearer ${token}`, 'utf8')
  const offered = Buffer.from(header, 'utf8')
  if (offered.byteLength !== expected.byteLength) return false
  return timingSafeEqual(offered, expected)
}

/**
 * `$DSH_HOME/moumantai` for the current environment.
 *
 * The layout itself lives in `@moumantai/runtime/paths`, which the CLI reads
 * too: the publisher and the reader of the rendezvous file must agree
 * byte-for-byte, and that is only guaranteed by there being one join.
 */
export function moumantaiHome(env: NodeJS.ProcessEnv = process.env): string {
  return moumantaiHomeOf(resolveDshHome(undefined, env))
}

/** Where the endpoint file lives. */
export function endpointPath(env: NodeJS.ProcessEnv = process.env): string {
  return adminEndpointPath(resolveDshHome(undefined, env))
}

/**
 * Publish the endpoint.
 *
 * `writeFileAtomic` rather than `writeFileSync` + `chmod`, for two reasons that
 * both matter for a file that IS the credential:
 *
 *  - The `0600` is stamped on the fresh temp inode and carried through the
 *    rename, so the token is never on disk world-readable, not even for the
 *    microsecond between `writeFileSync` and `chmodSync`.
 *  - The temp file is opened `wx`, which refuses to follow a symlink planted at
 *    the path, and the rename replaces a symlinked target instead of writing
 *    through to its referent.
 *
 * The directory is created `0700` for the same reason. On Windows the mode maps
 * only onto the read-only bit and the real protection is NTFS inheritance on
 * the harness home; the call is still correct, it just carries less there.
 *
 * @param endpoint - what to write.
 * @param env - environment used to resolve `$DSH_HOME`.
 * @returns the file path written.
 */
export async function writeEndpoint(
  endpoint: AdminEndpointFile,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const file = endpointPath(env)
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeFileAtomic(file, `${JSON.stringify(endpoint, undefined, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  })
  return file
}

/** Remove the endpoint file (idempotent). */
export function removeEndpoint(env: NodeJS.ProcessEnv = process.env): void {
  rmSync(endpointPath(env), { force: true })
}
