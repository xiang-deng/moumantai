/**
 * Booting the profile in the CLI's own process, with the host rows off.
 *
 * Two commands need services rather than HTTP: `auth` drives
 * `ctx.authorization.begin()`, and `import-v1` writes the settings and context
 * domains. Both are things the *host* would normally own. `import-v1` refuses
 * to run while the host is up, because what it writes is single-owner (the
 * app databases and the storage-domain documents); `auth` does not need to,
 * because the credentials store re-reads under a cross-process writer lock and
 * hot-publishes the change to whoever else has it open.
 *
 * What boots is the KERNEL only — meaning **every `mmt-*` row is disabled** and
 * nothing else is. The disable list is derived from the composition itself
 * rather than hard-coded (see {@link moumantaiRowIds}), so a host row added to
 * `packages/dsh-plugin/cordis.patch.yml` after this file was written is still
 * off. The effect is that no socket is opened, no app row mounts, no artifact
 * is imported and the installer never spawns pnpm.
 *
 * The kernel rows themselves all mount, `session`/`sessions`/`agent`/`tools`
 * included. That is deliberate rather than an oversight: `dsh-llm-pi-ai` only
 * registers its provider login flows when `authorization` is present (P14), and
 * pruning the tree row by row to a claimed minimum is how a login flow silently
 * disappears after a DSH bump. Nothing in this process DRIVES those rows — no
 * agent is created, so no session is opened and the JSONL writer never takes a
 * file — which is the property that matters. `KernelHost.disabled` reports
 * exactly what was turned off, and the test asserts it.
 *
 * @module @moumantai/cli/boot
 */
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import {
  boot,
  createRuntimeResolution,
  loadOptionalPatches,
  loadProfile,
  PluginPackages,
  type Profile,
  type ProfileContext,
} from '@deepseek-ai/dsh-app-boot'
import { dshHome } from './paths.ts'

const require = createRequire(import.meta.url)

/** Diagnostic prefix on boot failures, and the bin name `boot()` labels with. */
const BIN_NAME = 'moumantai'

/** Root config filename inside a profile directory (dsh's `PROFILE_ROOT_FILENAME`). */
const PROFILE_ROOT_FILENAME = 'cordis.yml'

/** The empty entry list the whole composition patches over. */
const PROFILE_ROOT_CONFIG =
  '# moumantai profile root — an empty entry list; the tree is patch layers.\n[]\n'

/** A booted kernel-only tree. */
export interface KernelHost {
  /** The settled root context. */
  ctx: Context
  /** The profile directory that was booted. */
  profileDir: string
  /** Row ids this boot disabled. */
  disabled: string[]
  /** Unwind the tree. */
  dispose(): Promise<void>
}

/** Options for {@link bootKernelOnly}. */
export interface BootKernelOptions {
  /** Profile name; `moumantai` unless overridden. */
  profile: string
  /** The environment `$DSH_HOME` is read from. */
  env: Record<string, string | undefined>
  /** Extra patch layers applied last (tests). */
  patch?: PatchOptions[]
}

/**
 * Every row id the composition inserts whose id names a Moumantai host row.
 *
 * Derived from the patch stack rather than from a hard-coded list, so a row
 * added to `packages/dsh-plugin/cordis.patch.yml` after this file was written
 * is still disabled — the alternative is a stale list that silently starts
 * opening sockets from inside `moumantai auth`.
 *
 * @param patches - the composed patch stack.
 * @returns the `mmt-*` row ids, in composition order.
 */
export function moumantaiRowIds(patches: readonly PatchOptions[]): string[] {
  const ids: string[] = []
  const visit = (entries: readonly EntryOptions[]): void => {
    for (const entry of entries) {
      if (typeof entry.id === 'string' && entry.id.startsWith('mmt-')) ids.push(entry.id)
      // A `group: true` row carries its children in `config`.
      if (Array.isArray(entry.config)) visit(entry.config as EntryOptions[])
    }
  }
  for (const patch of patches) {
    if (Array.isArray(patch.insert)) visit(patch.insert)
  }
  return ids
}

/** Compose the patch stack exactly as `dsh --profile <name>` would. */
function composePatches(profile: Profile, home: string): PatchOptions[] {
  return [
    ...profile.layers.flatMap((layer) => layer.patches),
    ...profile.patches,
    ...(loadOptionalPatches(BIN_NAME, path.join(home, 'cordis.patch.yml')) ?? []),
  ]
}

/**
 * Boot the profile with every Moumantai host row disabled.
 *
 * @param options - profile name, environment, and extra patches.
 * @returns the settled context and its disposer.
 * @throws the labelled `boot()` error when a kernel row fails to activate.
 */
export async function bootKernelOnly(options: BootKernelOptions): Promise<KernelHost> {
  const home = dshHome(options.env)
  // `!!js dshHomePath(...)` in the composition reads the AMBIENT environment, so
  // a caller whose `env` is not `process.env` (every test) has to have its home
  // materialized for the duration of the boot and restored afterwards.
  const savedHome = process.env['DSH_HOME']
  process.env['DSH_HOME'] = home
  const restore = (): void => {
    if (savedHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = savedHome
  }

  let ctx: Context
  let profile: Profile
  let disabled: string[]
  try {
    const anchor = require.resolve('@deepseek-ai/dsh/package.json')
    profile = loadProfile(BIN_NAME, options.profile, anchor, home)
    const rootConfig = path.join(profile.dir, PROFILE_ROOT_FILENAME)
    writeFileSync(rootConfig, PROFILE_ROOT_CONFIG, 'utf8')

    const composed = composePatches(profile, home)
    disabled = moumantaiRowIds(composed)
    const overlays: PatchOptions[] = [
      ...disabled.map((id) => ({ id, disabled: true })),
      ...(options.patch ?? []),
    ]
    const patches: PatchOptions[] = [...composed, ...overlays]
    const profileContext: ProfileContext = {
      name: options.profile,
      dir: profile.dir,
      patchPath: profile.patchPath,
      installAnchor: anchor,
      startedBundles: profile.layers.map((layer) => layer.packageName),
      cwd: process.cwd(),
      home,
      overlays,
      telemetryDisabledEnv: process.env['DSH_TELEMETRY_DISABLED'],
    }
    const resolution = await createRuntimeResolution({
      installAnchor: anchor,
      profile,
      home,
    })
    ctx = await boot(BIN_NAME, rootConfig, structuredClone(patches), async (hostCtx) => {
      hostCtx.provide('profileContext', profileContext)
      await hostCtx.plugin(PluginPackages, { resolution })
    })
  } catch (error) {
    restore()
    throw error
  }

  const booted = ctx
  let done = false
  return {
    ctx: booted,
    profileDir: profile.dir,
    disabled,
    async dispose() {
      if (done) return
      done = true
      try {
        await booted.fiber.dispose()
      } finally {
        restore()
      }
    },
  }
}
