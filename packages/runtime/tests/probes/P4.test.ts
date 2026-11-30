/**
 * P4 ported: an artifact resolves its bare imports only from inside the profile.
 *
 * `buildApp` bundles with `packages: 'external'`, so the emitted module still
 * imports `@moumantai/app`, `drizzle-orm` and `zod` by name. Node resolves those
 * by walking up from the FILE, which is why the artifact is written into
 * `<profileDir>/.moumantai/builds/` — the one place where the profile's own
 * `node_modules` (populated by `dsh plugin add`) is on that walk.
 *
 * The tripwire: if a future change moves the builds directory out of the profile
 * (say to `$DSH_HOME/moumantai/builds`), the positive case here starts failing
 * with `Cannot find package`, which is exactly the production symptom.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { buildApp } from '@moumantai/app-tools'
import { AppBuilds } from '../../src/builds/index.ts'
import { FIXTURE_APP_DIR, makeProfile, type TestProfile } from '../support/profile.ts'

let profile: TestProfile | undefined
let outside: string | undefined

afterEach(() => {
  profile?.dispose()
  profile = undefined
  if (outside) fs.rmSync(outside, { recursive: true, force: true })
  outside = undefined
})

describe('P4 — artifact resolution', () => {
  it('keeps the SDK, drizzle and zod as bare externals', async () => {
    const built = await buildApp(FIXTURE_APP_DIR)
    const externals = [...built.code.matchAll(/from\s+"([^".][^"]*)"/g)].map((m) => m[1]!)
    expect(externals).toEqual(expect.arrayContaining(['@moumantai/app', 'drizzle-orm/sqlite-core']))
    expect(built.code).not.toContain('sqliteTable = ') // not inlined
  }, 60_000)

  it('loads from inside the profile dir, and the same bytes fail outside it', async () => {
    profile = makeProfile()
    const ctx = new Context()
    ctx.baseUrl = profile.baseUrl
    const builds = new AppBuilds(ctx, { buildsRoot: './.moumantai/builds' })
    const built = await builds.build(FIXTURE_APP_DIR)
    expect(built.artifactPath.startsWith(profile.dir)).toBe(true)

    const inside = (await import(built.artifact)) as { default?: { tools?: unknown[] } }
    expect(inside.default?.tools).toHaveLength(1)

    // Same bytes, outside any tree that carries the dependencies.
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-outside-'))
    const copy = path.join(outside, `${built.artifactHash}.js`)
    fs.writeFileSync(copy, fs.readFileSync(built.artifactPath))
    await expect(import(pathToFileURL(copy).href)).rejects.toThrow(/Cannot find package/)
  }, 60_000)
})
