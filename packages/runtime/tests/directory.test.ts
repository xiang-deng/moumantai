import { beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AppDirectory, EmptySecretError, SecretNotDeclaredError } from '../src/directory/index.ts'
import { SdkRangeError, AppNotInstalledError } from '../src/errors.ts'
import { appInstallSchema, directoryDomain, type AppInstall } from '../src/domains/index.ts'
import { memoryDomain } from './support/memory-domain.ts'
import type { CatalogChangedEvent } from '../src/events.ts'
import type { AppRowConfig } from '../src/app/config.ts'

const SDK = '0.1.0'

function record(over: Partial<AppInstall> = {}): AppInstall {
  return {
    appId: 'notes',
    packageName: '@moumantai-apps/notes',
    packageDir: '/profiles/p/node_modules/@moumantai-apps/notes',
    version: '1.0.0',
    displayName: 'Notes',
    description: 'jot',
    icon: 'note',
    color: '#333333',
    sourceKind: 'local',
    source: '/src/notes',
    artifact: 'file:///builds/aaa.js',
    artifactHash: 'aaa',
    manifestDigest: 'digest',
    dbSchemaHash: 'schema',
    sdk: '^0.1.0',
    requestedCapabilities: [],
    grantedCapabilities: [],
    presetCapabilities: [],
    settingsVersion: 0,
    state: 'active',
    installedAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function rowConfig(over: Partial<AppRowConfig> = {}): AppRowConfig {
  return {
    appId: 'notes',
    package: '@moumantai-apps/notes',
    packageDir: '/profiles/p/node_modules/@moumantai-apps/notes',
    artifact: 'file:///builds/aaa.js',
    artifactHash: 'aaa',
    dbSchemaHash: 'schema',
    displayName: 'Notes',
    description: 'jot',
    icon: 'note',
    color: '#333333',
    grants: [],
    settingsVersion: 0,
    sdk: '^0.1.0',
    ...over,
  }
}

/**
 * The credential seam reduced to the half the directory uses.
 *
 * `resolve` records every reference it was asked for, which is how the
 * re-resolve-per-call rule is asserted: a directory that cached would stop
 * asking, and a cached `needs-setup` would outlive the value that fixed it.
 */
function fakeCredentials(): {
  values: Map<string, string>
  resolved: string[]
  service: unknown
} {
  const values = new Map<string, string>()
  const resolved: string[] = []
  return {
    values,
    resolved,
    service: {
      async resolve(ref: string) {
        resolved.push(ref)
        const value = values.get(ref)
        return value === undefined ? undefined : { value, source: 'file' }
      },
      async set(ref: string, value: string) {
        values.set(ref, value)
      },
    },
  }
}

let ctx: Context
let dir: AppDirectory
let events: CatalogChangedEvent[]
let credentials: ReturnType<typeof fakeCredentials>

beforeEach(() => {
  ctx = new Context()
  events = []
  ctx.on('moumantai/catalog/changed', (payload) => void events.push(payload))
  credentials = fakeCredentials()
  ctx.provide('credentials', credentials.service as never)
  dir = new AppDirectory(ctx, memoryDomain(directoryDomain), { sdkVersion: SDK })
})

describe('records', () => {
  it('separates installed from active and reports the first write as an install', async () => {
    await dir.put(record())
    await dir.put(record({ appId: 'spend', state: 'staged' }))
    await dir.put(record({ appId: 'old', state: 'disabled' }))

    expect(
      dir
        .list()
        .map((r) => r.appId)
        .sort(),
    ).toEqual(['notes', 'old', 'spend'])
    expect(dir.listActive().map((r) => r.appId)).toEqual(['notes'])
    expect(events.map((e) => e.reason)).toEqual(['installed', 'installed', 'installed'])

    await dir.put(record({ displayName: 'Notes 2' }))
    expect(events.at(-1)).toEqual({ reason: 'updated' })
    expect(dir.get('notes')?.displayName).toBe('Notes 2')
  })

  it('answers a missing app with a typed refusal, not undefined', () => {
    expect(dir.get('ghost')).toBeUndefined()
    expect(() => dir.require('ghost')).toThrow(AppNotInstalledError)
  })

  it('setState is idempotent and only announces a real change', async () => {
    await dir.put(record())
    events.length = 0
    await dir.setState('notes', 'active')
    expect(events).toEqual([])
    await dir.setState('notes', 'disabled')
    expect(dir.get('notes')?.state).toBe('disabled')
    expect(dir.listActive()).toEqual([])
    expect(events).toEqual([{ reason: 'state' }])
  })

  it('remove drops the record and its grants', async () => {
    await dir.put(record())
    await dir.putGrants('notes', ['http'])
    events.length = 0
    expect(await dir.remove('notes')).toBe(true)
    expect(dir.grants('notes')).toEqual([])
    expect(events.some((e) => e.reason === 'removed')).toBe(true)
    expect(await dir.remove('notes')).toBe(false)
  })
})

describe('capability staging', () => {
  it('a staged app stays out of the launcher until approve grants what it asked for', async () => {
    await dir.put(
      record({ requestedCapabilities: ['http'], grantedCapabilities: [], state: 'staged' }),
    )
    await dir.putGrants('notes', [])
    expect(dir.ungranted('notes')).toEqual(['http'])
    expect(dir.listActive()).toEqual([])

    expect(await dir.approve('notes')).toEqual(['http'])
    expect(dir.get('notes')?.state).toBe('active')
    expect(dir.grants('notes')).toEqual(['http'])
    expect(dir.ungranted('notes')).toEqual([])
    expect(dir.listActive().map((r) => r.appId)).toEqual(['notes'])
  })
})

describe('sdk gate', () => {
  it('accepts a range that admits the installed SDK and refuses one that does not', () => {
    expect(dir.sdk).toBe(SDK)
    expect(dir.sdkSatisfied('^0.1.0')).toBe(true)
    expect(dir.sdkSatisfied('>=0.1.0')).toBe(true)
    expect(dir.sdkSatisfied('^2.0.0')).toBe(false)
    expect(() => dir.assertSdk('notes', '^0.1.0')).not.toThrow()

    const err = (() => {
      try {
        dir.assertSdk('notes', '^2.0.0')
      } catch (e) {
        return e
      }
    })()
    expect(err).toBeInstanceOf(SdkRangeError)
    expect((err as SdkRangeError).installed).toBe(SDK)
    expect((err as SdkRangeError).range).toBe('^2.0.0')
  })

  it('reads the real installed @moumantai/app version when no override is given', () => {
    const live = new AppDirectory(new Context(), memoryDomain(directoryDomain))
    expect(live.sdk).toMatch(/^\d+\.\d+\.\d+/)
    expect(live.sdkSatisfied(live.sdk)).toBe(true)
    // A range the installed SDK cannot satisfy must be refused — otherwise the
    // gate reads the version but never compares it.
    expect(live.sdkSatisfied('^999.0.0')).toBe(false)
  })
})

describe('live rows', () => {
  it('registerRow publishes the row and its disposer retracts it', () => {
    expect(dir.isInstalled('notes')).toBe(false)
    const undo = dir.registerRow(rowConfig())
    expect(dir.isInstalled('notes')).toBe(true)
    expect(dir.row('notes')?.artifactHash).toBe('aaa')
    expect(dir.listRows()).toHaveLength(1)
    expect(events.map((e) => e.reason)).toEqual(['state'])

    undo()
    expect(dir.isInstalled('notes')).toBe(false)
    expect(dir.listRows()).toEqual([])
    expect(events.map((e) => e.reason)).toEqual(['state', 'state'])
  })

  it('a restart replaces the row, and the OLD disposer does not retract the NEW one', () => {
    const undoOld = dir.registerRow(rowConfig({ artifactHash: 'aaa' }))
    dir.registerRow(rowConfig({ artifactHash: 'bbb' }))
    undoOld()
    expect(dir.row('notes')?.artifactHash).toBe('bbb')
  })

  it('refuses to publish a row whose sdk range no longer admits this host', () => {
    expect(() => dir.registerRow(rowConfig({ sdk: '^2.0.0' }))).toThrow(SdkRangeError)
    expect(dir.isInstalled('notes')).toBe(false)
  })
})

describe('readiness', () => {
  it('is active, and asks the credential store nothing, when no secret is declared', async () => {
    await dir.put(record())
    expect(await dir.readiness('notes')).toEqual({ state: 'active', missing: [] })
    expect(credentials.resolved).toEqual([])
  })

  it('a staged app is needs-approval — capabilities are the question, not secrets', async () => {
    await dir.put(record({ state: 'staged', secrets: ['API_KEY'] }))
    expect(await dir.readiness('notes')).toEqual({ state: 'needs-approval', missing: [] })
    // Nothing was resolved: an unapproved app is not waiting on a value.
    expect(credentials.resolved).toEqual([])
  })

  it('names every unset reference, and re-resolves on EVERY call rather than caching', async () => {
    await dir.put(record({ secrets: ['API_KEY', 'WEBHOOK'] }))

    expect(await dir.readiness('notes')).toEqual({
      state: 'needs-setup',
      missing: [
        { secret: 'API_KEY', ref: 'MOUMANTAI_NOTES_API_KEY' },
        { secret: 'WEBHOOK', ref: 'MOUMANTAI_NOTES_WEBHOOK' },
      ],
    })

    // A value that appeared without the directory being told — an editor on
    // `.credentials.yaml`, another process — must reach the next answer.
    credentials.values.set('MOUMANTAI_NOTES_API_KEY', 'placeholder-key')
    credentials.values.set('MOUMANTAI_NOTES_WEBHOOK', 'placeholder-hook')
    expect(await dir.readiness('notes')).toEqual({ state: 'active', missing: [] })
    expect(credentials.resolved).toHaveLength(4)
  })

  it('a disabled app stays disabled even with every secret set', async () => {
    // Readiness never OVERRULES the record. A disabled app that happens to be
    // fully configured must not read `active` and invite a launcher to lease it.
    credentials.values.set('MOUMANTAI_NOTES_API_KEY', 'placeholder-key')
    await dir.put(record({ state: 'disabled', secrets: ['API_KEY'] }))

    expect(await dir.readiness('notes')).toEqual({ state: 'disabled', missing: [] })
    // And nothing was asked of the credential store: there is no value that
    // could change the answer.
    expect(credentials.resolved).toEqual([])
  })

  it('a needs-repair app passes through, secrets unread', async () => {
    await dir.put(record({ state: 'needs-repair', secrets: ['API_KEY'] }))

    expect(await dir.readiness('notes')).toEqual({ state: 'needs-repair', missing: [] })
    expect(credentials.resolved).toEqual([])
  })

  it('a hyphenated app id becomes underscores in the reference', async () => {
    await dir.put(record({ appId: 'spend-tracker', secrets: ['API_KEY'] }))
    expect(dir.secretRef('spend-tracker', 'API_KEY')).toBe('MOUMANTAI_SPEND_TRACKER_API_KEY')
    const readiness = await dir.readiness('spend-tracker')
    expect(readiness.missing).toEqual([
      { secret: 'API_KEY', ref: 'MOUMANTAI_SPEND_TRACKER_API_KEY' },
    ])
  })

  it('a record written before `secrets` existed still parses, and declares none', async () => {
    const { secrets: _dropped, ...legacy } = record({ secrets: ['API_KEY'] })
    const parsed = appInstallSchema.parse(legacy)
    expect(parsed.secrets).toBeUndefined()

    await dir.put(parsed)
    expect(dir.secrets('notes')).toEqual([])
    expect(await dir.readiness('notes')).toEqual({ state: 'active', missing: [] })
  })
})

describe('setSecret', () => {
  it('stores the value in the credential provider and answers with the new readiness', async () => {
    await dir.put(record({ secrets: ['API_KEY'] }))

    const after = await dir.setSecret('notes', 'API_KEY', 'placeholder-key')

    expect(after).toEqual({ state: 'active', missing: [] })
    expect(credentials.values.get('MOUMANTAI_NOTES_API_KEY')).toBe('placeholder-key')
    // The VALUE never lands on the record; only the names the app declared do.
    expect(JSON.stringify(dir.require('notes'))).not.toContain('placeholder-key')
  })

  it('refuses a secret the app never declared, and an empty value', async () => {
    await dir.put(record({ secrets: ['API_KEY'] }))

    await expect(dir.setSecret('notes', 'OTHER', 'x')).rejects.toThrow(SecretNotDeclaredError)
    await expect(dir.setSecret('notes', 'API_KEY', '')).rejects.toThrow(EmptySecretError)
    expect(credentials.values.size).toBe(0)
  })
})
