/**
 * Where the CLI looks for the host's files.
 *
 * One resolver, shared by every command, and it is the harness's own
 * (`resolveDshHome`) rather than a second reading of `DSH_HOME`: a CLI that
 * disagreed with the host about which home it is talking to would print a
 * confident answer about the wrong machine state.
 *
 * @module @moumantai/cli/paths
 */
import path from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { adminEndpointPath, moumantaiHome as moumantaiHomeOf } from '@moumantai/runtime'

/**
 * The harness home the CLI operates on.
 * @param env - the environment to read `DSH_HOME` from.
 * @returns the absolute home path.
 */
export function dshHome(env: Record<string, string | undefined> = process.env): string {
  return resolveDshHome(undefined, env)
}

/**
 * `$DSH_HOME/profiles/<name>` — the profile directory `dsh --profile <name>` boots.
 * @param profile - the profile name.
 * @param env - the environment to read `DSH_HOME` from.
 * @returns the absolute profile directory.
 */
export function profileDir(
  profile: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return path.join(dshHome(env), 'profiles', profile)
}

/**
 * `$DSH_HOME/moumantai` — everything Moumantai owns inside the harness home:
 * app data, presets, the asset cache, and the admin endpoint file.
 * @param env - the environment to read `DSH_HOME` from.
 * @returns the absolute directory.
 */
export function moumantaiHome(env: Record<string, string | undefined> = process.env): string {
  return moumantaiHomeOf(dshHome(env))
}

/**
 * Where the running host publishes its admin URL and token (contract §3).
 *
 * The layout comes from `@moumantai/runtime`, which is also what the host's
 * publisher uses: this file and the shell agreeing byte-for-byte is the whole
 * rendezvous, and two `path.join(home, 'moumantai', 'admin.json')` calls that
 * drift apart produce a CLI that reports the wrong machine state.
 */
export function adminFile(env: Record<string, string | undefined> = process.env): string {
  return adminEndpointPath(dshHome(env))
}

/** The agent-preset root the kernel's `agent-presets` row scans. */
export function presetRoot(env: Record<string, string | undefined> = process.env): string {
  return path.join(moumantaiHome(env), 'presets')
}

/** Per-app data (`db.sqlite`, `assets/`) for one installed app. */
export function appDataDir(
  appId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return path.join(moumantaiHome(env), 'apps', appId)
}
