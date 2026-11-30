/**
 * Where Moumantai's own files live inside a harness home.
 *
 * One resolver for the whole host. Both the shell (which publishes the admin
 * endpoint file) and the CLI (which reads it) have to agree byte-for-byte on
 * the path, and two independent `path.join(home, 'moumantai')` calls that drift
 * apart produce a CLI that confidently reports the wrong machine state.
 *
 * These take an already-resolved harness home rather than an environment: the
 * caller decides whether that home came from `resolveDshHome`, a `--home` flag
 * or a test's temp directory, and the layout below is the same either way.
 *
 * @module @moumantai/runtime/paths
 */
import path from 'node:path'

/**
 * `<dshHome>/moumantai` — everything Moumantai owns inside the harness home:
 * app data, presets, the asset cache, and the admin endpoint file.
 * @param dshHome - an absolute harness home.
 * @returns the absolute Moumantai directory.
 */
export function moumantaiHome(dshHome: string): string {
  return path.join(dshHome, 'moumantai')
}

/**
 * `<dshHome>/moumantai/admin.json` — where a running host publishes its admin
 * URL and bearer token, and the only way a CLI process finds it (the admin
 * server binds an ephemeral loopback port, so the address cannot be guessed).
 * @param dshHome - an absolute harness home.
 * @returns the absolute endpoint-file path.
 */
export function adminEndpointPath(dshHome: string): string {
  return path.join(moumantaiHome(dshHome), 'admin.json')
}
