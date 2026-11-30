/**
 * `moumantai import-v1 <v1-home>` against real storage domains.
 *
 * The mechanics of the copy are covered in `packages/runtime/tests/import-v1.test.ts`;
 * what this suite adds is the part only the CLI can prove — that the imported
 * settings and context really land in the domains the host reads at activation,
 * that they survive the process, and that the command refuses to write behind a
 * running host.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appContextDomain,
  appSettingsDomain,
  directoryDomain,
  type AppInstall,
} from '@moumantai/runtime'
import {
  bootKernelOnly,
  EXIT_OK,
  EXIT_UNAVAILABLE,
  initMoumantaiProfile,
  recordingIo,
  runCli,
} from '../src/index.ts'
import { startFakeAdmin, type FakeAdmin } from './support/fake-admin.ts'

const PROFILE = 'moumantai'
const homes: string[] = []
let admin: FakeAdmin | undefined

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  homes.push(dir)
  return dir
}

afterEach(async () => {
  await admin?.close()
  admin = undefined
  for (const dir of homes.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows releases sqlite/json handles a beat later */
    }
  }
})

function installRecord(appId: string): AppInstall {
  return {
    appId,
    packageName: `@moumantai-apps/${appId}`,
    packageDir: `/src/${appId}`,
    version: '0.1.0',
    displayName: appId,
    description: '',
    icon: 'science',
    color: '#607D8B',
    sourceKind: 'local',
    source: `/src/${appId}`,
    artifact: 'file:///artifact.js',
    artifactHash: 'a'.repeat(64),
    manifestDigest: 'b'.repeat(64),
    dbSchemaHash: '',
    sdk: '^0.1.0',
    requestedCapabilities: [],
    grantedCapabilities: [],
    presetCapabilities: [],
    settingsVersion: 0,
    state: 'active',
    installedAt: 0,
    updatedAt: 0,
  }
}

/** Seed the v2 catalog the way an install would, then let go of the home. */
async function seedInstalled(
  env: Record<string, string | undefined>,
  appIds: string[],
): Promise<void> {
  const host = await bootKernelOnly({ profile: PROFILE, env })
  try {
    const directory = await host.ctx.storageDomain.open(directoryDomain)
    for (const appId of appIds)
      await directory.table('app_installs').put(appId, installRecord(appId))
    await directory.close()
  } finally {
    await host.dispose()
  }
}

/** Read back what the host would read at activation. */
async function readDomains(env: Record<string, string | undefined>): Promise<{
  settings: Record<string, unknown> | undefined
  context: Record<string, unknown> | undefined
}> {
  const host = await bootKernelOnly({ profile: PROFILE, env })
  try {
    const settings = await host.ctx.storageDomain.open(appSettingsDomain)
    const context = await host.ctx.storageDomain.open(appContextDomain)
    const out = {
      settings: settings.table('records').get('spend-tracker')?.data as
        | Record<string, unknown>
        | undefined,
      context: context.table('records').get('spend-tracker')?.data as
        | Record<string, unknown>
        | undefined,
    }
    await context.close()
    await settings.close()
    return out
  } finally {
    await host.dispose()
  }
}

/** A v1 home in the layout `server/src/server/workspace/home.ts` describes. */
function v1Home(): string {
  const home = temp('mmt-v1home-')
  const app = path.join(home, 'apps', 'spend-tracker')
  fs.mkdirSync(path.join(app, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(app, 'db.sqlite'), 'v1 spend-tracker database', 'utf8')
  fs.writeFileSync(path.join(app, 'config.json'), JSON.stringify({ currency: 'EUR' }), 'utf8')
  fs.writeFileSync(
    path.join(app, 'context.json'),
    JSON.stringify({ default_month: '2026-05' }),
    'utf8',
  )
  fs.writeFileSync(path.join(app, 'assets', 'logo.png'), 'png', 'utf8')
  fs.writeFileSync(path.join(app, '.env'), 'SPEND_TRACKER_API_KEY=placeholder\n', 'utf8')
  // Never imported.
  fs.writeFileSync(path.join(home, 'platform.db'), 'chat', 'utf8')
  // Installed in v1 only; the report must name it rather than guess.
  fs.mkdirSync(path.join(home, 'apps', 'zellij'), { recursive: true })
  fs.writeFileSync(path.join(home, 'apps', 'zellij', 'db.sqlite'), 'zellij', 'utf8')
  return home
}

describe('moumantai import-v1', () => {
  it('lands v1 data where the host reads it, and says what it left behind', async () => {
    const home = temp('mmt-v2home-')
    initMoumantaiProfile(path.join(home, 'profiles', PROFILE))
    const env = { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }
    await seedInstalled(env, ['spend-tracker', 'notes'])
    const old = v1Home()
    const io = recordingIo({ env })

    expect(await runCli(['import-v1', old], io)).toBe(EXIT_OK)

    const text = io.text()
    expect(text).toContain('spend-tracker')
    expect(text).toContain('Not installed in v2, so skipped: zellij')
    expect(text).toContain('Installed in v2 with no v1 data: notes')
    expect(text).toContain('Secrets were NOT imported')
    expect(text).toContain('Chat history is not imported')

    // The database landed where `mmt-databases` opens it.
    const dbFile = path.join(home, 'moumantai', 'apps', 'spend-tracker', 'db.sqlite')
    expect(fs.readFileSync(dbFile, 'utf8')).toBe('v1 spend-tracker database')
    expect(
      fs.existsSync(path.join(home, 'moumantai', 'apps', 'spend-tracker', 'assets', 'logo.png')),
    ).toBe(true)
    // Nothing of zellij's, and no chat.
    expect(fs.existsSync(path.join(home, 'moumantai', 'apps', 'zellij'))).toBe(false)
    expect(fs.existsSync(path.join(home, 'moumantai', 'platform.db'))).toBe(false)

    // Settings and context survive the process, in the domains the data plane
    // reads at activation.
    const domains = await readDomains(env)
    expect(domains.settings).toEqual({ currency: 'EUR' })
    expect(domains.context).toEqual({ default_month: '2026-05' })
  }, 180_000)

  it('a dry run writes nothing', async () => {
    const home = temp('mmt-v2home-')
    initMoumantaiProfile(path.join(home, 'profiles', PROFILE))
    const env = { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }
    await seedInstalled(env, ['spend-tracker'])
    const old = v1Home()
    const io = recordingIo({ env })

    expect(await runCli(['import-v1', old, '--json'], io)).toBe(EXIT_OK)

    const report = JSON.parse(io.text()) as { dryRun: boolean; apps: Array<{ database: string }> }
    expect(report.dryRun).toBe(false)

    const io2 = recordingIo({ env: { ...env, DSH_HOME: temp('mmt-v2dry-') } })
    const fresh = io2.env['DSH_HOME'] as string
    initMoumantaiProfile(path.join(fresh, 'profiles', PROFILE))
    await seedInstalled(io2.env, ['spend-tracker'])
    expect(await runCli(['import-v1', old, '--dry-run', '--json'], io2)).toBe(EXIT_OK)
    const dry = JSON.parse(io2.text()) as { dryRun: boolean; apps: Array<{ database: string }> }
    expect(dry.dryRun).toBe(true)
    expect(dry.apps[0]?.database).toBe('planned')
    expect(fs.existsSync(path.join(fresh, 'moumantai', 'apps', 'spend-tracker'))).toBe(false)
  }, 180_000)

  it('refuses to write behind a running host', async () => {
    const home = temp('mmt-v2home-')
    admin = await startFakeAdmin()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['import-v1', v1Home()], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain('stop it before importing')
  })
})
