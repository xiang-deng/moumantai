/**
 * T7.10 / D2 — app readiness and `POST /admin/apps/:id/setup`, against the REAL
 * composed profile.
 *
 * Everything below the HTTP call is real: the Loader-booted `moumantai-test`
 * profile, the kernel's `dsh-credentials-local` over `$DSH_HOME/.credentials.yaml`,
 * the installer (esbuild artifact, stage validation, directory record, preset,
 * loader row), the admin realm on its own loopback listener. Only `dsh plugin
 * add` is stood in for, by the same fake the other composition suites use: the
 * real one is a network install of unpublished packages, not a unit.
 *
 * The app is a fork of the framework fixture that declares `secrets:
 * ['API_KEY']` and the `credentials` capability. The shipped fixture is left
 * alone — every other suite leans on it being an app with no credential
 * requirement at all.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  bootTestHost,
  fixtureAppDir,
  tempHome,
  writeFakeDsh,
  type TestHost,
} from '@moumantai/test-support'
import type {} from '@moumantai/runtime'
import type { AdminEndpointFile } from '../src/admin/index.ts'

const APP_ID = 'secret-app'
const REF = 'MOUMANTAI_SECRET_APP_API_KEY'
/** Not a key: a placeholder, so the file this test writes holds nothing real. */
const PLACEHOLDER = 'placeholder-secret-value'

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

/** A copy of the framework fixture that declares one secret and asks for `credentials`. */
function fixtureWithSecret(home: string): string {
  const dir = path.join(home, 'src', APP_ID)
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  fs.cpSync(fixtureAppDir, dir, { recursive: true })

  const pkgFile = path.join(dir, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as {
    name: string
    moumantai: Record<string, unknown>
  }
  pkg.name = `@moumantai-apps/${APP_ID}`
  pkg.moumantai = { ...pkg.moumantai, id: APP_ID, capabilities: ['credentials'] }
  fs.writeFileSync(pkgFile, JSON.stringify(pkg, undefined, 2), 'utf8')

  const entry = path.join(dir, 'index.ts')
  const source = fs.readFileSync(entry, 'utf8')
  const edited = source.replace(
    'export default defineApp({',
    "export default defineApp({\n  secrets: ['API_KEY'],",
  )
  if (edited === source) throw new Error('fixture edit did not apply; index.ts changed shape')
  fs.writeFileSync(entry, edited, 'utf8')
  return dir
}

/** Boot the composed profile with the installer pointed at the fake launcher. */
async function bootWithInstaller(): Promise<{ host: TestHost; src: string }> {
  const home = tempHome()
  const dshBin = writeFakeDsh(home)
  const src = fixtureWithSecret(home)
  const booted = await bootTestHost({
    home,
    patch: [
      {
        id: 'mmt-installer',
        // A patch REPLACES the row's whole `config`, so the shipped keys are
        // restated rather than merged.
        config: {
          presetRoot: path.join(home, 'moumantai', 'presets'),
          includeRow: 'mmt-apps-include',
          dshBin,
        },
      },
    ],
  })
  return { host: booted, src }
}

/** The rendezvous file the running host published. */
function endpoint(current: TestHost): AdminEndpointFile {
  const file = path.join(current.home, 'moumantai', 'admin.json')
  return JSON.parse(fs.readFileSync(file, 'utf8')) as AdminEndpointFile
}

/** One authenticated admin call — the same path the CLI takes. */
async function call(
  current: TestHost,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const { url, token } = endpoint(current)
  const response = await fetch(`${url}${route}`, {
    method,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return {
    status: response.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  }
}

type Readiness = { state: string; missing: Array<{ secret: string; ref: string }> }

describe('app readiness and setup on the composed host', () => {
  it('an app with an unset declared secret is needs-setup until setup stores one', async () => {
    const booted = await bootWithInstaller()
    host = booted.host
    const { ctx } = host

    const record = await ctx.mmtInstaller.install(booted.src, { approve: true })
    // The record carries the NAME the spec declared; nothing about a value.
    expect(record.secrets).toEqual(['API_KEY'])
    expect(record.state).toBe('active')

    // (a) every catalog read carries the computed readiness, naming the exact
    // environment-variable reference an operator would have to set.
    const listed = await call(host, 'GET', '/admin/apps')
    const apps = listed.json.apps as Array<{ appId: string; readiness: Readiness }>
    expect(apps.map((a) => a.appId)).toEqual([APP_ID])
    expect(apps[0]?.readiness).toEqual({
      state: 'needs-setup',
      missing: [{ secret: 'API_KEY', ref: REF }],
    })

    const shown = await call(host, 'GET', `/admin/apps/${APP_ID}`)
    expect((shown.json.app as { readiness: Readiness }).readiness.state).toBe('needs-setup')
    // The fields the shared table already returned are all still there.
    expect(shown.json.warm).toBe(false)
    expect(typeof shown.json.generation).toBe('number')

    const readOnly = await call(host, 'GET', `/admin/apps/${APP_ID}/setup`)
    expect(readOnly.json.readiness).toEqual({
      state: 'needs-setup',
      missing: [{ secret: 'API_KEY', ref: REF }],
    })

    // (b) what activation does TODAY for a needs-setup app: the data plane's
    // `resolveSecrets` throws at `[Service.init]`, the activator disposes the
    // fiber and rethrows as APP_ACTIVATION_FAILED naming the reference. There
    // is no retry loop and no half-mounted generation — the next lease tries
    // again from scratch. Asserted, not changed: the activator is not this
    // lane's.
    const failure = await ctx.mmtActivator.lease(APP_ID, 'view').catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as { code?: string }).code).toBe('APP_ACTIVATION_FAILED')
    expect((failure as Error).message).toContain('CREDENTIAL_NOT_CONFIGURED')
    expect((failure as Error).message).toContain(REF)
    expect(ctx.mmtActivator.peek(APP_ID)).toBeUndefined()

    // (c) a secret the app never declared, and an empty value, are both refused.
    const undeclared = await call(host, 'POST', `/admin/apps/${APP_ID}/setup`, {
      secret: 'OTHER',
      value: PLACEHOLDER,
    })
    expect(undeclared.status).toBe(400)
    expect((undeclared.json.error as { code: string }).code).toBe('SECRET_NOT_DECLARED')

    const empty = await call(host, 'POST', `/admin/apps/${APP_ID}/setup`, {
      secret: 'API_KEY',
      value: '',
    })
    expect(empty.status).toBe(400)
    expect((empty.json.error as { code: string }).code).toBe('BAD_REQUEST')

    // (d) the real write: through `ctx.credentials.set`, into the provider's
    // own writable source, and the answer is the readiness AFTER it.
    const stored = await call(host, 'POST', `/admin/apps/${APP_ID}/setup`, {
      secret: 'API_KEY',
      value: PLACEHOLDER,
    })
    expect(stored.status).toBe(200)
    expect(stored.json.readiness).toEqual({ state: 'active', missing: [] })

    const resolved = await ctx.credentials.resolve(credentialRef(REF))
    expect(resolved).toEqual({ value: PLACEHOLDER, source: 'file' })
    expect(fs.readFileSync(path.join(host.home, '.credentials.yaml'), 'utf8')).toContain(REF)

    // (e) and the value is nowhere in the catalog — the record still holds only
    // the name, which is what makes `/admin/apps` safe to print.
    const after = await call(host, 'GET', '/admin/apps')
    expect(JSON.stringify(after.json)).not.toContain(PLACEHOLDER)
    expect((after.json.apps as Array<{ readiness: Readiness }>)[0]?.readiness.state).toBe('active')
  }, 300_000)

  it('a staged app reads as needs-approval, and answers 404 for one that is not installed', async () => {
    const booted = await bootWithInstaller()
    host = booted.host
    const { ctx } = host

    // No `approve`: the app asks for `credentials`, which nobody granted.
    const record = await ctx.mmtInstaller.install(booted.src)
    expect(record.state).toBe('staged')

    const setup = await call(host, 'GET', `/admin/apps/${APP_ID}/setup`)
    expect(setup.json.readiness).toEqual({ state: 'needs-approval', missing: [] })

    const missing = await call(host, 'GET', '/admin/apps/nope/setup')
    expect(missing.status).toBe(404)
    expect((missing.json.error as { code: string }).code).toBe('APP_NOT_INSTALLED')

    const write = await call(host, 'POST', '/admin/apps/nope/setup', {
      secret: 'API_KEY',
      value: PLACEHOLDER,
    })
    expect(write.status).toBe(404)
  }, 300_000)
})
