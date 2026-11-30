/**
 * Importing a v1 Moumantai home.
 *
 * The v1 layout is reproduced verbatim from `server/src/server/workspace/home.ts`
 * (`appPaths()`): `<home>/apps/<id>/{db.sqlite,config.json,context.json,.env,assets/,cwd/}`
 * plus `<home>/platform.db` for chat. The synthetic home below is that shape,
 * and the assertions cover the four decisions the importer makes: what moves,
 * what is deliberately left behind, what happens on a second run, and what a
 * dry run promises.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  importV1,
  resolveV1Home,
  scanV1Home,
  type ImportTargets,
  type RecordStore,
} from '../src/import-v1/index.ts'

const temps: string[] = []

function temp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* temp */
    }
  }
})

/** One v1 app directory, as v1 left it on disk. */
function writeV1App(
  home: string,
  appId: string,
  parts: { db?: string; config?: unknown; context?: unknown; env?: string; assets?: string[] } = {},
): string {
  const root = path.join(home, 'apps', appId)
  fs.mkdirSync(root, { recursive: true })
  if (parts.db !== undefined) fs.writeFileSync(path.join(root, 'db.sqlite'), parts.db, 'utf8')
  if (parts.config !== undefined) {
    fs.writeFileSync(
      path.join(root, 'config.json'),
      `${JSON.stringify(parts.config, undefined, 2)}\n`,
      'utf8',
    )
  }
  if (parts.context !== undefined) {
    fs.writeFileSync(
      path.join(root, 'context.json'),
      `${JSON.stringify(parts.context, undefined, 2)}\n`,
      'utf8',
    )
  }
  if (parts.env !== undefined) fs.writeFileSync(path.join(root, '.env'), parts.env, 'utf8')
  for (const asset of parts.assets ?? []) {
    const file = path.join(root, 'assets', asset)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `asset ${asset}`, 'utf8')
  }
  // v1 also kept a synthetic SDK working directory here; it is never imported.
  fs.mkdirSync(path.join(root, 'cwd'), { recursive: true })
  return root
}

/** An in-memory stand-in for one storage domain's `records` table. */
function memoryStore(seed: Record<string, Record<string, unknown>> = {}): RecordStore & {
  all: Map<string, Record<string, unknown>>
} {
  const all = new Map(Object.entries(seed))
  return {
    all,
    get: (appId) => all.get(appId),
    put: async (appId, data) => {
      all.set(appId, data)
      await Promise.resolve()
    },
  }
}

interface Harness {
  v1Home: string
  v2Apps: string
  settings: ReturnType<typeof memoryStore>
  context: ReturnType<typeof memoryStore>
  targets: ImportTargets
}

function harness(): Harness {
  const v1Home = temp('mmt-v1-')
  const v2Apps = temp('mmt-v2-')
  // The v1 chat store, which must never be read.
  fs.writeFileSync(path.join(v1Home, 'platform.db'), 'chat history', 'utf8')
  const settings = memoryStore()
  const context = memoryStore()
  return {
    v1Home,
    v2Apps,
    settings,
    context,
    targets: { appDir: (appId) => path.join(v2Apps, appId), settings, context },
  }
}

describe('scanV1Home', () => {
  it('finds only the files each app actually has', () => {
    const h = harness()
    writeV1App(h.v1Home, 'spend-tracker', {
      db: 'sqlite',
      config: { currency: 'EUR' },
      assets: ['a.png'],
    })
    writeV1App(h.v1Home, 'todo', {})

    const found = scanV1Home(h.v1Home)

    expect(found.map((app) => app.appId)).toEqual(['spend-tracker', 'todo'])
    expect(found[0]?.dbFile).toBe(path.join(h.v1Home, 'apps', 'spend-tracker', 'db.sqlite'))
    expect(found[0]?.configFile).toBeDefined()
    expect(found[0]?.contextFile).toBeUndefined()
    expect(found[0]?.assetsDir).toBeDefined()
    expect(found[1]?.dbFile).toBeUndefined()
  })

  it('returns nothing for a directory that is not a v1 home', () => {
    expect(scanV1Home(temp('mmt-none-'))).toEqual([])
  })
})

describe('resolveV1Home', () => {
  it('prefers the explicit path, then MOUMANTAI_HOME', () => {
    expect(resolveV1Home('/data/old', { MOUMANTAI_HOME: '/env/home' })).toBe(
      path.resolve('/data/old'),
    )
    expect(resolveV1Home(undefined, { MOUMANTAI_HOME: '/env/home' })).toBe(
      path.resolve('/env/home'),
    )
    expect(resolveV1Home(undefined, {})).toBe(path.join(os.homedir(), '.moumantai'))
  })
})

describe('importV1', () => {
  it('moves the database, settings, context and assets of an app installed in both homes', async () => {
    const h = harness()
    writeV1App(h.v1Home, 'spend-tracker', {
      db: 'the v1 database bytes',
      config: { currency: 'EUR', budget: 400 },
      context: { default_month: '2026-05' },
      assets: ['logo.png', 'nested/icon.png'],
      env: 'SPEND_TRACKER_API_KEY=placeholder\n',
    })

    const report = await importV1({
      v1Home: h.v1Home,
      installed: ['spend-tracker'],
      targets: h.targets,
    })

    expect(report.apps).toHaveLength(1)
    const app = report.apps[0]!
    expect(app).toMatchObject({
      appId: 'spend-tracker',
      database: 'imported',
      settings: 'imported',
      settingsKeys: 2,
      context: 'imported',
      contextKeys: 1,
      assets: 'imported',
      assetFiles: 2,
    })

    // The database landed where `mmt-databases` will open it.
    const dbFile = path.join(h.v2Apps, 'spend-tracker', 'db.sqlite')
    expect(fs.readFileSync(dbFile, 'utf8')).toBe('the v1 database bytes')
    // Settings and context became domain records keyed by app id.
    expect(h.settings.all.get('spend-tracker')).toEqual({ currency: 'EUR', budget: 400 })
    expect(h.context.all.get('spend-tracker')).toEqual({ default_month: '2026-05' })
    // Assets keep their nesting under the per-app asset cache.
    expect(fs.existsSync(path.join(h.v2Apps, 'spend-tracker', 'assets', 'logo.png'))).toBe(true)
    expect(
      fs.existsSync(path.join(h.v2Apps, 'spend-tracker', 'assets', 'nested', 'icon.png')),
    ).toBe(true)
    // Secrets are reported, never copied.
    expect(app.secretsFile).toBe(path.join(h.v1Home, 'apps', 'spend-tracker', '.env'))
    expect(fs.existsSync(path.join(h.v2Apps, 'spend-tracker', '.env'))).toBe(false)
    // The synthetic SDK cwd is not part of the app's data.
    expect(fs.existsSync(path.join(h.v2Apps, 'spend-tracker', 'cwd'))).toBe(false)
  })

  it('never touches chat history', async () => {
    const h = harness()
    writeV1App(h.v1Home, 'todo', { db: 'todo db' })

    await importV1({ v1Home: h.v1Home, installed: ['todo'], targets: h.targets })

    // `platform.db` is the whole v1 transcript; nothing under the v2 tree may be it.
    const copied = fs.readdirSync(path.join(h.v2Apps, 'todo'))
    expect(copied).toEqual(['db.sqlite'])
    expect(fs.readFileSync(path.join(h.v2Apps, 'todo', 'db.sqlite'), 'utf8')).toBe('todo db')
    expect(fs.existsSync(path.join(h.v2Apps, 'platform.db'))).toBe(false)
  })

  it('skips v1 apps that are not installed in v2, and names v2 apps with no v1 data', async () => {
    const h = harness()
    writeV1App(h.v1Home, 'spend-tracker', { db: 'x' })
    writeV1App(h.v1Home, 'zellij', { db: 'y' })

    const report = await importV1({
      v1Home: h.v1Home,
      installed: ['spend-tracker', 'notes'],
      targets: h.targets,
    })

    expect(report.apps.map((a) => a.appId)).toEqual(['spend-tracker'])
    expect(report.skipped).toEqual(['zellij'])
    expect(report.absent).toEqual(['notes'])
    expect(fs.existsSync(path.join(h.v2Apps, 'zellij'))).toBe(false)
  })

  it('is idempotent: a second run keeps what the first one brought over', async () => {
    const h = harness()
    writeV1App(h.v1Home, 'notes', { db: 'v1 bytes', config: { theme: 'dark' } })

    await importV1({ v1Home: h.v1Home, installed: ['notes'], targets: h.targets })
    // Simulate the app having been used since the import.
    fs.writeFileSync(
      path.join(h.v2Apps, 'notes', 'db.sqlite'),
      'bytes written since the import',
      'utf8',
    )
    await h.settings.put('notes', { theme: 'light' })

    const again = await importV1({ v1Home: h.v1Home, installed: ['notes'], targets: h.targets })

    expect(again.apps[0]).toMatchObject({ database: 'kept', settings: 'kept' })
    expect(fs.readFileSync(path.join(h.v2Apps, 'notes', 'db.sqlite'), 'utf8')).toBe(
      'bytes written since the import',
    )
    expect(h.settings.all.get('notes')).toEqual({ theme: 'light' })
  })

  it('--force overwrites what a previous run brought over', async () => {
    const h = harness()
    writeV1App(h.v1Home, 'notes', { db: 'v1 bytes', config: { theme: 'dark' } })
    await importV1({ v1Home: h.v1Home, installed: ['notes'], targets: h.targets })
    fs.writeFileSync(path.join(h.v2Apps, 'notes', 'db.sqlite'), 'overwritten later', 'utf8')

    const forced = await importV1({
      v1Home: h.v1Home,
      installed: ['notes'],
      targets: h.targets,
      force: true,
    })

    expect(forced.apps[0]?.database).toBe('imported')
    expect(fs.readFileSync(path.join(h.v2Apps, 'notes', 'db.sqlite'), 'utf8')).toBe('v1 bytes')
  })

  it('a dry run writes nothing and reports what it would do', async () => {
    const h = harness()
    writeV1App(h.v1Home, 'notes', { db: 'v1 bytes', config: { theme: 'dark' }, assets: ['a.png'] })

    const report = await importV1({
      v1Home: h.v1Home,
      installed: ['notes'],
      targets: h.targets,
      dryRun: true,
    })

    expect(report.dryRun).toBe(true)
    expect(report.apps[0]).toMatchObject({
      database: 'planned',
      settings: 'planned',
      settingsKeys: 1,
      assets: 'planned',
      assetFiles: 1,
    })
    expect(fs.existsSync(path.join(h.v2Apps, 'notes'))).toBe(false)
    expect(h.settings.all.size).toBe(0)
  })

  it('ignores a config.json that is not a flat object', async () => {
    const h = harness()
    const root = writeV1App(h.v1Home, 'broken', { db: 'x' })
    fs.writeFileSync(path.join(root, 'config.json'), '[1, 2, 3]', 'utf8')
    fs.writeFileSync(path.join(root, 'context.json'), 'not json at all', 'utf8')

    const report = await importV1({ v1Home: h.v1Home, installed: ['broken'], targets: h.targets })

    expect(report.apps[0]).toMatchObject({
      database: 'imported',
      settings: 'absent',
      context: 'absent',
    })
    expect(h.settings.all.size).toBe(0)
  })
})
