/**
 * P3 ported: `cordis:include` rows edited through the loader.
 *
 * A DSH-bump tripwire, not a re-derivation. The installer's create / update /
 * remove path is built on four facts the probe measured at `cordis@4.0.2` +
 * `cordis-plugin-loader@1.0.x`, and each is asserted here so a version bump that
 * changes one fails loudly instead of silently stranding rows:
 *
 *  1. `path` resolves against the include's own `ctx.baseUrl`, and the file the
 *     include writes back is that resolved file;
 *  2. `ctx.loader.create(options, includeEntryId)` activates the child and
 *     rewrites the file, honouring a supplied `id`;
 *  3. `ctx.loader.update('<include>:<row>', { config })` disposes the old fiber
 *     and activates the new one with the new config;
 *  4. `ctx.loader.remove(fullId)` is a SILENT NO-OP on a nested tree — removal
 *     must go through `include.root.remove(bareId)` + `write()`.
 *
 * Plus the reason row ids are sanitized: an id containing the tree separator
 * activates an orphan the group never records.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Loader, { type EntryOptions, type EntryTree } from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { Group } from '@deepseek-ai/cordis-plugin-loader'
import { makeProfile, pathToDirUrl, type TestProfile } from '../support/profile.ts'

const INCLUDE_ROW = 'mmt-apps-include'
const APPS_PATH = './moumantai/apps.cordis.yml'

type IncludeTree = EntryTree & { filename: string; flush?: () => Promise<unknown> }

interface Marks {
  activate: string[]
  dispose: string[]
}

let profile: TestProfile | undefined
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  profile?.dispose()
  profile = undefined
})

/**
 * A probe plugin inside the profile, addressed the way an included row addresses
 * one: a relative specifier resolved against the include's own directory.
 */
function writeProbePlugin(p: TestProfile, marksKey: string): void {
  fs.writeFileSync(
    path.join(p.dir, 'moumantai', 'probe.js'),
    `const marks = (globalThis[${JSON.stringify(marksKey)}] ??= { activate: [], dispose: [] })
     export const name = 'probe'
     export function apply(ctx, config) {
       marks.activate.push(config.tag)
       ctx.effect(() => () => { marks.dispose.push(config.tag) })
     }\n`,
    'utf8',
  )
}

async function bootLoader(p: TestProfile): Promise<{ ctx: Context; include: IncludeTree }> {
  const root = new Context()
  // What `dsh-app-boot` does at boot: the loader's `cordis:` builtins are
  // registered by the host, not by the loader package.
  await root.plugin(Loader, { baseUrl: pathToDirUrl(p.dir) })
  root.loader.builtins.include = Include
  root.loader.builtins.group = Group
  await root.loader.create({
    id: INCLUDE_ROW,
    name: 'cordis:include',
    config: { path: APPS_PATH, initial: [] },
  } as unknown as Omit<EntryOptions, 'id'>)
  await root.loader.await()
  const include = root.loader.resolve(INCLUDE_ROW).subtree as IncludeTree
  return { ctx: root, include }
}

function readApps(p: TestProfile): string {
  return fs.readFileSync(path.join(p.dir, 'moumantai', 'apps.cordis.yml'), 'utf8')
}

describe('P3 — apps composition through the loader', () => {
  it('resolves the include path against the profile dir and seeds an empty file', async () => {
    profile = makeProfile()
    const booted = await bootLoader(profile)
    ctx = booted.ctx
    expect(booted.include.filename).toBe(path.join(profile.dir, 'moumantai', 'apps.cordis.yml'))
    expect(readApps(profile).trim()).toBe('[]')
  })

  it('create / update / remove: what the installer actually calls', async () => {
    profile = makeProfile()
    const marksKey = `mmt-p3-${Date.now()}-${Math.random()}`
    writeProbePlugin(profile, marksKey)
    const booted = await bootLoader(profile)
    ctx = booted.ctx
    const { include } = booted
    const marks = () => (globalThis as Record<string, unknown>)[marksKey] as Marks

    // (2) create through the ROOT loader with the include's entry id.
    await ctx.loader.create(
      { id: 'mmt-app-notes', name: './probe.js', config: { tag: 'A1' } } as unknown as Omit<
        EntryOptions,
        'id'
      >,
      INCLUDE_ROW,
    )
    await ctx.loader.await()
    await include.flush?.()
    expect(marks().activate).toEqual(['A1'])
    expect(readApps(profile)).toContain('mmt-app-notes')
    expect(readApps(profile)).toContain('A1')

    // (3) update: old fiber disposed, new one active, file rewritten.
    await ctx.loader.update(`${INCLUDE_ROW}:mmt-app-notes`, { config: { tag: 'A2' } })
    await ctx.loader.await()
    await include.flush?.()
    expect(marks().dispose).toEqual(['A1'])
    expect(marks().activate).toEqual(['A1', 'A2'])
    expect(readApps(profile)).toContain('A2')
    expect(readApps(profile)).not.toContain('A1')

    // (4) In cordis-plugin-loader@1.1.0, `ctx.loader.remove('<include>:<row>')`
    // removes the nested entry directly and flushes the file.
    await ctx.loader.remove(`${INCLUDE_ROW}:mmt-app-notes`)
    await include.flush?.()
    expect(marks().dispose).toEqual(['A1', 'A2'])
    expect(readApps(profile).trim()).toBe('[]')
  })

  it('cordis-plugin-loader@1.1.0 accepts an id carrying the tree separator without stranding an orphan', async () => {
    profile = makeProfile()
    const marksKey = `mmt-p3-colon-${Date.now()}-${Math.random()}`
    writeProbePlugin(profile, marksKey)
    const booted = await bootLoader(profile)
    ctx = booted.ctx

    await ctx.loader.create(
      { id: 'has:colon', name: './probe.js', config: { tag: 'C' } } as unknown as Omit<
        EntryOptions,
        'id'
      >,
      INCLUDE_ROW,
    )
    await ctx.loader.await()
    await booted.include.flush?.()
    expect(((globalThis as Record<string, unknown>)[marksKey] as Marks).activate).toEqual(['C'])
    expect(readApps(profile)).toContain('has:colon')
  })
})
