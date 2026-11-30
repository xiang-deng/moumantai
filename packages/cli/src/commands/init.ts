/**
 * `moumantai init` — make Moumantai's own DSH profile, in the user's normal
 * `$DSH_HOME`, and say which model it will use. A profile that already composes
 * another product is refused untouched (see `../profile.ts`).
 *
 * @module @moumantai/cli/commands/init
 */
import path from 'node:path'
import {
  DshCommandError,
  DshTimeoutError,
  ignoredBuildsHint,
  REQUIRED_BUILT_DEPENDENCIES,
  runDsh,
} from '@moumantai/runtime'
import {
  EXIT_ERROR,
  EXIT_OK,
  flag,
  GLOBAL_OPTIONS,
  optionalString,
  parse,
  profileOf,
  type OptionSpec,
} from '../args.ts'
import { checkCredentials } from '../credentials-check.ts'
import { dshBinPath } from '../dsh-bin.ts'
import { dshHome, profileDir } from '../paths.ts'
import {
  BUNDLES,
  COMPANION_BUNDLES,
  initCompanionProfile,
  initMoumantaiProfile,
} from '../profile.ts'
import type { Io } from '../io.ts'

const OPTIONS: OptionSpec = {
  ...GLOBAL_OPTIONS,
  install: { type: 'boolean' },
  companion: { type: 'boolean' },
}

/**
 * Create or update one Moumantai profile (standalone or DSH Desktop/Web
 * companion) and report what a fresh install still needs.
 *
 * @param io - the terminal.
 * @param argv - arguments after the verb.
 * @returns the exit code.
 */
export async function runInit(io: Io, argv: string[]): Promise<number> {
  const parsed = parse(argv, OPTIONS)
  const companion = flag(parsed, 'companion')
  const explicitProfile = optionalString(parsed, 'profile')
  const profile = companion && explicitProfile === undefined ? 'web' : profileOf(parsed, io.env)
  const home = dshHome(io.env)
  const dir = profileDir(profile, io.env)

  const targetBundles = companion ? COMPANION_BUNDLES : BUNDLES
  const result = companion ? initCompanionProfile(dir) : initMoumantaiProfile(dir)
  const json = flag(parsed, 'json')

  const bundleLine = `dsh plugin --profile ${profile} add ${targetBundles.join(' ')}`
  let installed: { ok: boolean; output: string } | undefined
  // A checkout's packages are linked, not installed: a registry add would
  // shadow them in the profile tree, and they are not published at all.
  const install = flag(parsed, 'install')
  if (install && result.linkedCheckout === undefined)
    installed = await runPluginAdd(profile, dir, home, targetBundles)

  const credentials = checkCredentials(home, io.env, dir)

  if (json) {
    io.out(
      JSON.stringify(
        {
          profile,
          home,
          ...result,
          bundleCommand: result.linkedCheckout === undefined ? bundleLine : undefined,
          install: installed,
          credentials,
        },
        undefined,
        2,
      ),
    )
    return installed !== undefined && !installed.ok ? EXIT_ERROR : EXIT_OK
  }

  io.out(`Profile "${profile}" ${result.created ? 'created' : 'updated'} at ${result.dir}`)
  io.out(
    result.created
      ? `  bundles:   ${result.addedBundles.join(', ')}`
      : result.addedBundles.length
        ? `  bundles:   added ${result.addedBundles.join(', ')}`
        : '  bundles:   already composed',
  )
  io.out(
    result.wroteModuleType
      ? '  type:      "module" set (the app artifacts are ESM)'
      : '  type:      already "module"',
  )
  io.out(
    result.wroteBuiltDependencies
      ? `  pnpm:      build scripts approved (allowBuilds + onlyBuiltDependencies: ${REQUIRED_BUILT_DEPENDENCIES.join(', ')})`
      : '  pnpm:      build scripts already approved',
  )
  io.out(`  apps:      ${path.join(result.dir, 'moumantai', 'apps.cordis.yml')}`)
  io.out(`  preset:    ${result.presetDir}`)
  if (result.linkedCheckout !== undefined) {
    io.out(`  checkout:  ${result.linkedCheckout}`)
    io.out(
      result.linked.length
        ? `             linked ${String(result.linked.length)} @moumantai/* package(s) into ${path.join(home, 'profiles', 'node_modules')}`
        : '             workspace links already in place',
    )
    if (install) io.out('             --install skipped: the checkout is linked instead')
  } else if (installed !== undefined) {
    io.out(`  bundles:   ${installed.ok ? 'installed' : 'FAILED'} via \`${bundleLine}\``)
    if (!installed.ok) io.err(installed.output.slice(-2000))
  } else {
    io.out('  bundles:   not installed yet — run:')
    io.out(`               ${bundleLine}`)
  }

  io.out('')
  io.out('Model routes:')
  for (const route of credentials.routes) {
    const where =
      route.source === 'env'
        ? `${route.envVar ?? ''} set`
        : route.source === 'credentials-file'
          ? 'stored in .credentials.yaml'
          : route.envVar !== undefined
            ? `no ${route.envVar}, no stored record`
            : 'no stored record'
    io.out(`  ${route.provider.padEnd(16)} ${route.source === 'none' ? '—' : 'ok'}  ${where}`)
  }
  if (!credentials.anyConfigured) {
    io.out('  none configured — run `moumantai auth <provider>` before starting.')
  }
  // A document the host would refuse at boot; its stored keys were not counted.
  for (const problem of credentials.problems) io.out(`  unreadable: ${problem}`)
  const model = credentials.model
  if (model !== undefined) {
    io.out('')
    io.out(
      `Model:     ${model.provider}/${model.model} ` +
        (model.source === 'settings'
          ? `(chosen in DSH: agent-default-model in ${credentials.settingsFile ?? path.join(dir, 'cordis.patch.yml')})`
          : '(the kernel default; a model chosen in DSH overrides it)'),
    )
    if (!model.configured) {
      const envVar = credentials.routes.find((r) => r.provider === model.provider)?.envVar
      io.out(
        '  no credential for the model in use — ' +
          (envVar !== undefined
            ? `set ${envVar}, or store it on DSH's Models page.`
            : `run \`moumantai auth ${model.provider}\`.`),
      )
    }
  }
  io.out('')
  if (companion) {
    io.out(
      profile === 'desktop'
        ? 'Next: restart DSH Desktop to load the Moumantai Mini-Apps panel and Right Sidebar simulator.'
        : profile === 'web'
          ? 'Next: dsh web'
          : `Next: dsh --profile ${profile}`,
    )
  } else {
    io.out(`Next: moumantai start --profile ${profile}`)
  }
  io.out(
    'One process per $DSH_HOME (the session JSONL writer and the app databases are single-owner).',
  )

  return installed !== undefined && !installed.ok ? EXIT_ERROR : EXIT_OK
}

/**
 * Run `dsh plugin --profile <p> add <bundles>` from the profile directory,
 * through the installer's own launcher wrapper (a timeout kills pnpm with it).
 * A build pnpm refused is named, with where to approve it, after the output — the
 * end is what `init` prints.
 */
async function runPluginAdd(
  profile: string,
  cwd: string,
  home: string,
  bundles: readonly string[],
): Promise<{ ok: boolean; output: string }> {
  const args = ['plugin', '--profile', profile, 'add', ...bundles]
  try {
    return { ok: true, output: await runDsh(args, { dshBin: dshBinPath(), cwd, home }) }
  } catch (error) {
    const output =
      error instanceof DshCommandError || error instanceof DshTimeoutError
        ? error.output
        : String(error)
    const why = error instanceof DshTimeoutError ? error.message.split('\n')[0] : undefined
    const hint = ignoredBuildsHint(output, cwd) ?? why
    return { ok: false, output: hint === undefined ? output : `${output}\n${hint}` }
  }
}
