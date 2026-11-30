/**
 * `moumantai import-v1 <v1-home>` — bring a v1 install's app data forward.
 *
 * This one runs against a **stopped** host, and refuses otherwise. Everything it
 * writes is single-owner: the storage-domain JSON documents that back settings
 * and context, and each app's `db.sqlite`. A second process editing those while
 * the host holds them open is how a half-written record or a resurrected
 * database happens, so the command checks `admin.json` first and exits 2 with
 * the stop instruction rather than racing.
 *
 * It imports data for apps that exist in BOTH homes. An app the user has not
 * installed in v2 yet is listed, not guessed at — the v2 install has to happen
 * first so the row, preset and migrations exist.
 *
 * @module @moumantai/cli/commands/import-v1
 */
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import {
  appContextDomain,
  appSettingsDomain,
  directoryDomain,
  importV1,
  resolveV1Home,
  type AppImportResult,
  type ImportReport,
  type RecordStore,
} from '@moumantai/runtime'
import {
  EXIT_ERROR,
  EXIT_OK,
  EXIT_UNAVAILABLE,
  GLOBAL_OPTIONS,
  flag,
  parse,
  profileOf,
  type OptionSpec,
} from '../args.ts'
import { adminClient, HostNotRunningError } from '../admin-client.ts'
import { bootKernelOnly } from '../boot.ts'
import { appDataDir } from '../paths.ts'
import type { Io } from '../io.ts'

const OPTIONS: OptionSpec = {
  ...GLOBAL_OPTIONS,
  'dry-run': { type: 'boolean' },
  force: { type: 'boolean' },
}

/**
 * Import a v1 home.
 *
 * @param io - the terminal.
 * @param argv - arguments after the verb.
 * @returns 0 on success, 2 when the host is running.
 */
export async function runImportV1(io: Io, argv: string[]): Promise<number> {
  const parsed = parse(argv, OPTIONS)
  const profile = profileOf(parsed, io.env)
  const v1Home = resolveV1Home(parsed.positionals[0], io.env)
  const dryRun = flag(parsed, 'dry-run')
  const json = flag(parsed, 'json')

  if (await hostIsRunning(io)) {
    io.err('the Moumantai host is running; stop it before importing (one process per $DSH_HOME).')
    return EXIT_UNAVAILABLE
  }

  const host = await bootKernelOnly({ profile, env: io.env })
  const opened: Array<Domain<never>> = []
  try {
    const directory = await host.ctx.storageDomain.open(directoryDomain)
    const settings = await host.ctx.storageDomain.open(appSettingsDomain)
    const context = await host.ctx.storageDomain.open(appContextDomain)
    opened.push(directory as never, settings as never, context as never)

    const installed = [...directory.table('app_installs').keys()]
    const report = await importV1({
      v1Home,
      installed,
      dryRun,
      force: flag(parsed, 'force'),
      targets: {
        appDir: (appId) => appDataDir(appId, io.env),
        settings: recordStore(settings),
        context: recordStore(context),
      },
    })

    if (json) io.out(JSON.stringify(report, undefined, 2))
    else printReport(io, report)
    return EXIT_OK
  } catch (error) {
    io.err(`import failed: ${error instanceof Error ? error.message : String(error)}`)
    return EXIT_ERROR
  } finally {
    for (const domain of opened.reverse()) await domain.close()
    await host.dispose()
  }
}

/** The opaque `{ data }` wrapper both app-scoped domains store, as a flat store. */
function recordStore(domain: Domain<typeof appSettingsDomain>): RecordStore {
  return {
    get(appId) {
      const record = domain.table('records').get(appId)
      const data = record?.data
      return typeof data === 'object' && data !== null
        ? (data as Record<string, unknown>)
        : undefined
    },
    async put(appId, data) {
      await domain.table('records').put(appId, { data })
    },
  }
}

/** Whether a host answered on the admin endpoint this `$DSH_HOME` publishes. */
async function hostIsRunning(io: Io): Promise<boolean> {
  try {
    await adminClient(io.env).healthz()
    return true
  } catch (error) {
    if (error instanceof HostNotRunningError) return false
    // Anything else means something IS listening; do not write behind it.
    return true
  }
}

function printReport(io: Io, report: ImportReport): void {
  io.out(`v1 home: ${report.v1Home}${report.dryRun ? '   (dry run — nothing written)' : ''}`)
  if (report.apps.length === 0) {
    io.out('No app is installed in both homes; nothing to import.')
  } else {
    io.out('')
    io.out(
      `${'APP'.padEnd(20)} ${'DATABASE'.padEnd(12)} ${'SETTINGS'.padEnd(14)} ${'CONTEXT'.padEnd(14)} ASSETS`,
    )
    for (const app of report.apps) io.out(row(app))
  }
  const secrets = report.apps.filter((app) => app.secretsFile !== undefined)
  if (secrets.length) {
    io.out('')
    io.out(
      'Secrets were NOT imported — v2 stores them through the credentials seam. Re-enter them for:',
    )
    for (const app of secrets) io.out(`  ${app.appId}: ${app.secretsFile ?? ''}`)
  }
  if (report.skipped.length) {
    io.out('')
    io.out(`Not installed in v2, so skipped: ${report.skipped.join(', ')}`)
    io.out('  Install them first (`moumantai app install <src>`), then re-run this command.')
  }
  if (report.absent.length) {
    io.out('')
    io.out(`Installed in v2 with no v1 data: ${report.absent.join(', ')}`)
  }
  io.out('')
  io.out(
    'Chat history is not imported: v1 conversations were bound to SDK sessions v2 does not have.',
  )
}

function row(app: AppImportResult): string {
  const db =
    app.database === 'absent'
      ? '—'
      : `${app.database}${app.databaseBytes === undefined ? '' : ` ${kb(app.databaseBytes)}`}`
  const settings = app.settings === 'absent' ? '—' : `${app.settings} (${String(app.settingsKeys)})`
  const context = app.context === 'absent' ? '—' : `${app.context} (${String(app.contextKeys)})`
  const assets = app.assets === 'absent' ? '—' : `${app.assets} (${String(app.assetFiles)})`
  return `${app.appId.padEnd(20)} ${db.padEnd(12)} ${settings.padEnd(14)} ${context.padEnd(14)} ${assets}`
}

function kb(bytes: number): string {
  return `${String(Math.max(1, Math.round(bytes / 1024)))}K`
}
