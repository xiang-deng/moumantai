/**
 * `AppSettingsStore` — the per-app settings section (T7.10 / D3).
 *
 * The store is deliberately not a service: it holds no state and reads
 * `mmtActivator` (for the app's Zod schema and the domain) and `mmtDirectory`
 * (for the declared `settingsVersion`) off the context it is handed. That is
 * what lets this suite drive it against a hand-built context and assert the two
 * things a composed boot makes expensive to observe: how many times the app was
 * activated, and with which lease kind.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import {
  AppSettingsInvalidError,
  AppSettingsNoSchemaError,
  AppSettingsStore,
} from '../src/app/settings.ts'
import type { ActiveApp, LeaseKind } from '../src/types.ts'

const APP_ID = 'spend-tracker'

const SETTINGS = z.object({
  currency: z.enum(['EUR', 'USD']).default('EUR'),
  monthlyBudget: z.number().int().default(500),
  label: z.string().optional(),
})

interface Harness {
  ctx: Context
  app: ActiveApp
  stored(): Record<string, unknown> | undefined
  leases: LeaseKind[]
  released: number
}

/**
 * A context with just enough of the two services the store reaches.
 *
 * @param options - whether the app is already warm, what the domain holds,
 *   what the app declares, and the row's `settingsVersion`.
 */
function harness(
  options: {
    warm?: boolean
    stored?: Record<string, unknown>
    settings?: z.ZodType | undefined
    version?: number
  } = {},
): Harness {
  const records = new Map<string, { data: unknown }>()
  if (options.stored !== undefined) records.set(APP_ID, { data: options.stored })

  const app = {
    appId: APP_ID,
    spec: { tools: [], faces: [], settings: 'settings' in options ? options.settings : SETTINGS },
    settings: { ...(options.stored ?? {}) },
  } as unknown as ActiveApp

  const leases: LeaseKind[] = []
  const state = { released: 0 }
  const table = {
    get: (key: string) => records.get(key),
    put: async (key: string, value: { data: unknown }) => void records.set(key, value),
  }
  const ctx = {
    mmtActivator: {
      settingsDomain: { table: () => table },
      peek: () => (options.warm === true ? app : undefined),
      lease: async (_appId: string, kind: LeaseKind) => {
        leases.push(kind)
        return {
          app,
          release: () => {
            state.released += 1
          },
        }
      },
    },
    mmtDirectory: {
      row: () => ({ settingsVersion: options.version ?? 3 }),
      get: () => undefined,
    },
  } as unknown as Context

  return {
    ctx,
    app,
    stored: () => records.get(APP_ID)?.data as Record<string, unknown> | undefined,
    leases,
    get released() {
      return state.released
    },
  }
}

describe('AppSettingsStore.read', () => {
  it('answers the schema’s defaults when nothing is stored', async () => {
    const h = harness({ warm: true })
    expect(await new AppSettingsStore(h.ctx).read(APP_ID)).toEqual({
      value: { currency: 'EUR', monthlyBudget: 500 },
      version: 3,
    })
    // Defaults are a projection, not a write: an app nobody configured must not
    // acquire a stored record just because someone looked at it.
    expect(h.stored()).toBeUndefined()
  })

  it('answers the stored section verbatim, defaults and all', async () => {
    const h = harness({ warm: true, stored: { currency: 'USD', monthlyBudget: 20 } })
    const section = await new AppSettingsStore(h.ctx).read(APP_ID)
    expect(section.value).toEqual({ currency: 'USD', monthlyBudget: 20 })
  })

  it('carries the app’s declared settingsVersion off the live row', async () => {
    const h = harness({ warm: true, version: 7 })
    expect((await new AppSettingsStore(h.ctx).read(APP_ID)).version).toBe(7)
  })
})

describe('AppSettingsStore.schema', () => {
  it('projects the author’s Zod onto the JSON Schema the CLI prompts from', async () => {
    const h = harness({ warm: true })
    const schema = await new AppSettingsStore(h.ctx).schema(APP_ID)

    expect(schema['type']).toBe('object')
    const properties = schema['properties'] as Record<string, Record<string, unknown>>
    expect(Object.keys(properties).sort()).toEqual(['currency', 'label', 'monthlyBudget'])
    expect(properties['currency']!['enum']).toEqual(['EUR', 'USD'])
    expect(properties['monthlyBudget']!['type']).toBe('integer')
    expect(properties['label']!['type']).toBe('string')
  })

  it('refuses an app that declares no settings schema', async () => {
    const h = harness({ warm: true, settings: undefined })
    await expect(new AppSettingsStore(h.ctx).schema(APP_ID)).rejects.toMatchObject({
      code: 'NO_SETTINGS_SCHEMA',
    })
    await expect(new AppSettingsStore(h.ctx).read(APP_ID)).rejects.toBeInstanceOf(
      AppSettingsNoSchemaError,
    )
  })
})

describe('AppSettingsStore.write', () => {
  it('validates, stores Zod’s output, and replaces the warm app’s settings', async () => {
    const h = harness({ warm: true })
    const section = await new AppSettingsStore(h.ctx).write(APP_ID, { currency: 'USD' })

    // Zod's OUTPUT: the declared default lands in the stored section, so a
    // reader never has to know which fields the author gave defaults to.
    expect(section.value).toEqual({ currency: 'USD', monthlyBudget: 500 })
    expect(h.stored()).toEqual({ currency: 'USD', monthlyBudget: 500 })
    // The data plane captured `settings` at activation and the tool adapter
    // reads the property per call — replacing it IS the notification.
    expect(h.app.settings).toEqual({ currency: 'USD', monthlyBudget: 500 })
  })

  it('rejects a bad section with the failing fields, and stores nothing', async () => {
    const h = harness({ warm: true, stored: { currency: 'EUR', monthlyBudget: 500 } })
    const error = await new AppSettingsStore(h.ctx)
      .write(APP_ID, { currency: 'GBP', monthlyBudget: 1.5 })
      .catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(AppSettingsInvalidError)
    const invalid = error as AppSettingsInvalidError
    expect(invalid.code).toBe('APP_SETTINGS_INVALID')
    expect(invalid.issues.map((issue) => issue.path).sort()).toEqual(['currency', 'monthlyBudget'])
    expect(invalid.message).toContain('currency')
    // The stored section and the live app are untouched by a rejected write.
    expect(h.stored()).toEqual({ currency: 'EUR', monthlyBudget: 500 })
    expect(h.app.settings).toEqual({ currency: 'EUR', monthlyBudget: 500 })
  })

  it('refuses to write an app that declares no settings schema', async () => {
    const h = harness({ warm: true, settings: undefined })
    await expect(new AppSettingsStore(h.ctx).write(APP_ID, {})).rejects.toBeInstanceOf(
      AppSettingsNoSchemaError,
    )
    expect(h.stored()).toBeUndefined()
  })
})

describe('reaching the schema', () => {
  it('peeks a warm app and never leases it', async () => {
    const h = harness({ warm: true })
    await new AppSettingsStore(h.ctx).describe(APP_ID)
    expect(h.leases).toEqual([])
  })

  it('leases a cold app as `delegate` and releases it', async () => {
    const h = harness({ warm: false })
    const section = await new AppSettingsStore(h.ctx).describe(APP_ID)

    expect(section.value).toEqual({ currency: 'EUR', monthlyBudget: 500 })
    // `delegate`, not `view`: a `view` lease is REFUSED while an update is in
    // flight, and an operator editing settings should wait for the reinstall
    // rather than fail on it.
    expect(h.leases).toEqual(['delegate'])
    expect(h.released).toBe(1)
  })

  it('describe() costs one activation for schema and value together', async () => {
    const h = harness({ warm: false })
    const described = await new AppSettingsStore(h.ctx).describe(APP_ID)

    expect(h.leases).toEqual(['delegate'])
    expect(described.schema['type']).toBe('object')
    expect(described.version).toBe(3)
  })
})
