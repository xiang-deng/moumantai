/**
 * The draft and promotion records grew fields for the drafts plane without a
 * `moumantai_control_v1` version bump. That is safe only because the domain
 * parses every stored record against the CURRENT schema when it opens: a row
 * written in the first shape must open and read back with the new fields'
 * defaults filled in. A bump would instead refuse the existing store
 * (`version-mismatch`) and force a copy-forward domain for nothing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { defineDomain, domainTable, type DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import { controlDomain } from '../src/domains/index.ts'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** The control domain as it was declared before the drafts fields existed. */
const firstShape = defineDomain({
  name: controlDomain.name,
  version: controlDomain.version,
  tables: {
    ...controlDomain.tables,
    drafts: domainTable(
      z.object({
        draftId: z.string(),
        appId: z.string().optional(),
        createdAt: z.number(),
        updatedAt: z.number(),
      }),
    ),
    promotions: domainTable(
      z.object({
        draftId: z.string(),
        appId: z.string(),
        promotedAt: z.number(),
        artifactHash: z.string(),
      }),
    ),
  },
})

/** Open `spec` on the JSON backend under `root`, as the host's rows would. */
async function open<S extends DomainSpec>(root: string, spec: S) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  const domain = await ctx.storageDomain.open(spec)
  return {
    domain,
    async close(): Promise<void> {
      await domain.close()
      await ctx.fiber.dispose()
    },
  }
}

describe('moumantai_control_v1 draft records', () => {
  it('opens a store holding first-shape rows and reads them with defaults filled', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-control-'))
    temps.push(root)

    const before = await open(root, firstShape)
    await before.domain
      .table('drafts')
      .put('d1', { draftId: 'd1', appId: 'notes', createdAt: 1, updatedAt: 2 })
    await before.domain
      .table('promotions')
      .put('d1:3', { draftId: 'd1', appId: 'notes', promotedAt: 3, artifactHash: 'abc' })
    await before.close()

    const after = await open(root, controlDomain)
    try {
      expect(after.domain.table('drafts').get('d1')).toEqual({
        draftId: 'd1',
        appId: 'notes',
        kind: 'edit',
        messageCount: 0,
        readyForReview: false,
        createdAt: 1,
        updatedAt: 2,
      })
      expect(after.domain.table('promotions').get('d1:3')).toEqual({
        draftId: 'd1',
        appId: 'notes',
        promotedAt: 3,
        artifactHash: 'abc',
        messageCount: 0,
      })
    } finally {
      await after.close()
    }
  })
})

/** The binding and receipt records as the host wrote them before they shrank. */
const widerShape = defineDomain({
  name: controlDomain.name,
  version: controlDomain.version,
  tables: {
    ...controlDomain.tables,
    scope_bindings: domainTable(
      z.object({
        scope: z.string(),
        dshSessionId: z.string(),
        generation: z.number(),
        updatedAt: z.number(),
      }),
    ),
    command_receipts: domainTable(
      z.object({
        state: z.enum(['pending', 'success', 'failed', 'aborted', 'escalated', 'busy']),
        result: z.unknown().optional(),
        createdAt: z.number(),
      }),
    ),
  },
})

describe('moumantai_control_v1 binding and receipt records', () => {
  it('opens a store holding rows with since-dropped fields and reads them without', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-control-'))
    temps.push(root)

    const before = await open(root, widerShape)
    await before.domain
      .table('scope_bindings')
      .put('home', { scope: 'home', dshSessionId: 's-1', generation: 3, updatedAt: 4 })
    await before.domain
      .table('command_receipts')
      .put('req-1', { state: 'escalated', result: { ok: true }, createdAt: 5 })
    await before.close()

    const after = await open(root, controlDomain)
    try {
      expect(after.domain.table('scope_bindings').get('home')).toEqual({
        scope: 'home',
        dshSessionId: 's-1',
      })
      expect(after.domain.table('command_receipts').get('req-1')).toEqual({ createdAt: 5 })
    } finally {
      await after.close()
    }
  })
})
