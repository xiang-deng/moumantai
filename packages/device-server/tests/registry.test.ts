/**
 * `/admin/registries/*` against the REAL admin realm.
 *
 * Every call goes over the loopback socket with the token from
 * `$DSH_HOME/moumantai/admin.json` — the path the CLI takes — because the
 * things most likely to be wrong in a route slice are the ones an in-process
 * call to the handler hides: the bearer header, the query string, the JSON
 * error envelope, and above all the STATUS.
 *
 * The statuses are the point. `APP_NOT_IN_REGISTRY` (404) and
 * `REGISTRY_UNREACHABLE` (502) are the same shape to a naive client and mean
 * opposite things: the CLI hands the token to pnpm as a package name on the
 * first and must refuse on the second.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bootTestHost, type TestHost } from '@moumantai/test-support'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type {} from '@moumantai/runtime'
import type { AdminEndpointFile } from '../src/admin/index.ts'

let host: TestHost | undefined
const temps: string[] = []

afterEach(async () => {
  await host?.dispose()
  host = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** A catalog directory holding one `registry.json`. */
function catalogDir(document: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-admin-catalog-'))
  temps.push(dir)
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify(document), 'utf8')
  return dir
}

/**
 * Set the shipped `mmt-registry` row's config — the namespace's composition
 * `base` layer.
 *
 * An id-match patch layer UPDATES the row `packages/dsh-plugin/cordis.patch.yml`
 * already carries, the way `bootTestHost`'s own overlay does for
 * `mmt-device-server`. Inserting it a second time is a `duplicate loader entry
 * id`.
 */
function registryBase(
  registries: Array<{ name: string; url: string; ref?: string }>,
): PatchOptions {
  return { id: 'mmt-registry', config: { registries } }
}

/** Boot the composed host with a known registry list; returns the admin base URL. */
async function mount(
  registries: Array<{ name: string; url: string; ref?: string }>,
): Promise<string> {
  host = await bootTestHost({ patch: [registryBase(registries)] })
  const file = path.join(host.home, 'moumantai', 'admin.json')
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as AdminEndpointFile).url
}

/** One authenticated admin call. */
async function call(
  base: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const file = path.join(host!.home, 'moumantai', 'admin.json')
  const { token } = JSON.parse(fs.readFileSync(file, 'utf8')) as AdminEndpointFile
  const response = await fetch(`${base}${route}`, {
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

/** The `error.code` of a failed admin answer. */
function codeOf(answer: { json: Record<string, unknown> }): string {
  return (answer.json['error'] as { code?: string } | undefined)?.code ?? '(no error)'
}

const ALPHA = {
  name: 'alpha',
  version: '2',
  apps: [
    {
      id: 'notes',
      version: '0.1.0',
      subdir: 'packages/notes',
      description: 'Jot things down',
      sdk: '^0.2.0',
    },
    { id: 'shared', version: '0.2.0', subdir: 'packages/shared', description: 'In both catalogs' },
  ],
}

const BETA = {
  name: 'beta',
  version: '2',
  apps: [
    {
      id: 'shared',
      version: '0.3.0',
      repo: 'https://github.com/beta-org/beta-apps',
      ref: 'v0.3.0',
      subdir: 'apps/shared',
    },
    { id: 'weather', version: '0.1.0', description: 'Forecast' },
  ],
}

describe('/admin/registries', () => {
  it('lists, adds and removes the configured registries', async () => {
    const alpha = catalogDir(ALPHA)
    const base = await mount([{ name: 'alpha', url: alpha }])

    const listed = await call(base, 'GET', '/admin/registries')
    expect(listed.status).toBe(200)
    expect(listed.json['registries']).toEqual([{ name: 'alpha', url: alpha }])

    const added = await call(base, 'POST', '/admin/registries', {
      name: 'house',
      url: 'https://github.com/o/house-apps',
      ref: 'main',
    })
    expect(added.status).toBe(200)
    expect(added.json['registries']).toEqual([
      { name: 'alpha', url: alpha },
      { name: 'house', url: 'https://github.com/o/house-apps', ref: 'main' },
    ])
    // The write landed in the profile's own patch document, not in private row state.
    expect(fs.readFileSync(path.join(host!.profileDir, 'cordis.patch.yml'), 'utf8')).toContain(
      'house',
    )

    const removed = await call(base, 'DELETE', '/admin/registries/house')
    expect(removed.status).toBe(200)
    expect(removed.json['removed']).toBe(true)
    expect(removed.json['registries']).toEqual([{ name: 'alpha', url: alpha }])

    const again = await call(base, 'DELETE', '/admin/registries/house')
    expect(again.json['removed']).toBe(false)
  }, 120_000)

  it('refuses a duplicate name, an unsupported URL and a body with no name', async () => {
    const alpha = catalogDir(ALPHA)
    const base = await mount([{ name: 'alpha', url: alpha }])

    const duplicate = await call(base, 'POST', '/admin/registries', { name: 'alpha', url: alpha })
    expect(duplicate.status).toBe(409)
    expect(codeOf(duplicate)).toBe('REGISTRY_EXISTS')

    const unsupported = await call(base, 'POST', '/admin/registries', {
      name: 'gl',
      url: 'https://gitlab.com/o/r',
    })
    expect(unsupported.status).toBe(400)
    expect(codeOf(unsupported)).toBe('UNSUPPORTED_REGISTRY_URL')

    const nameless = await call(base, 'POST', '/admin/registries', { url: alpha })
    expect(nameless.status).toBe(400)
    expect(codeOf(nameless)).toBe('BAD_REQUEST')
  }, 120_000)

  it('browses one catalog and searches across every configured one', async () => {
    const alpha = catalogDir(ALPHA)
    const beta = catalogDir(BETA)
    const base = await mount([
      { name: 'alpha', url: alpha },
      { name: 'beta', url: beta },
    ])

    const browsed = await call(base, 'GET', '/admin/registries/catalog?from=alpha')
    expect(browsed.status).toBe(200)
    expect(browsed.json['registry']).toBe('alpha')
    expect((browsed.json['apps'] as Array<{ id: string }>).map((a) => a.id)).toEqual([
      'notes',
      'shared',
    ])

    // `from` also takes an ad-hoc path, not only a configured name.
    const adhoc = await call(
      base,
      'GET',
      `/admin/registries/catalog?from=${encodeURIComponent(beta)}`,
    )
    expect((adhoc.json['apps'] as Array<{ id: string }>).map((a) => a.id)).toEqual([
      'shared',
      'weather',
    ])

    const searched = await call(base, 'GET', '/admin/registries/search?q=FORECAST')
    expect(searched.status).toBe(200)
    expect(searched.json['failures']).toEqual([])
    expect(
      (searched.json['results'] as Array<{ registry: string; entry: { id: string } }>).map((r) => [
        r.registry,
        r.entry.id,
      ]),
    ).toEqual([['beta', 'weather']])

    const scoped = await call(base, 'GET', '/admin/registries/search?q=shared&from=beta')
    expect((scoped.json['results'] as unknown[]).length).toBe(1)
  }, 120_000)

  it('resolves an id to an install source, and refuses an ambiguous or unknown one', async () => {
    const alpha = catalogDir(ALPHA)
    const beta = catalogDir(BETA)
    const base = await mount([
      { name: 'alpha', url: alpha },
      { name: 'beta', url: beta },
    ])

    const resolved = await call(base, 'POST', '/admin/registries/resolve', { id: 'notes' })
    expect(resolved.status).toBe(200)
    expect(resolved.json['registry']).toBe('alpha')
    expect(resolved.json['source']).toBe(path.join(alpha, 'packages', 'notes'))

    const ambiguous = await call(base, 'POST', '/admin/registries/resolve', { id: 'shared' })
    expect(ambiguous.status).toBe(409)
    expect(codeOf(ambiguous)).toBe('AMBIGUOUS_APP_ID')

    const settled = await call(base, 'POST', '/admin/registries/resolve', {
      id: 'shared',
      from: 'beta',
    })
    expect(settled.status).toBe(200)
    expect(settled.json['source']).toBe('github:beta-org/beta-apps#v0.3.0%26path:/apps/shared')

    const missing = await call(base, 'POST', '/admin/registries/resolve', { id: 'nowhere' })
    expect(missing.status).toBe(404)
    expect(codeOf(missing)).toBe('APP_NOT_IN_REGISTRY')
  }, 120_000)

  it('answers 502 for a catalog that did not answer, never 404', async () => {
    // The distinction the CLI's pnpm fall-through depends on.
    const base = await mount([
      { name: 'gone', url: path.join(os.tmpdir(), 'mmt-no-such-catalog-dir') },
    ])

    const resolved = await call(base, 'POST', '/admin/registries/resolve', { id: 'notes' })
    expect(resolved.status).toBe(502)
    expect(codeOf(resolved)).toBe('REGISTRY_UNREACHABLE')

    // A search still answers 200 and names the catalog that failed, so a partial
    // result is never mistaken for an empty one.
    const searched = await call(base, 'GET', '/admin/registries/search?q=notes')
    expect(searched.status).toBe(200)
    expect(searched.json['results']).toEqual([])
    expect(
      (searched.json['failures'] as Array<{ registry: string; code: string }>).map((f) => [
        f.registry,
        f.code,
      ]),
    ).toEqual([['gone', 'REGISTRY_UNREACHABLE']])
  }, 120_000)

  it('refuses an unauthenticated call and never falls through to the shared 404', async () => {
    // `FEATURE_ROUTES` runs before the shared table, but the realm's bearer
    // check runs before both — a slice that answered without a token would be a
    // hole in the admin realm, and a 404 here would mean the slice is not
    // mounted at all.
    const alpha = catalogDir(ALPHA)
    const base = await mount([{ name: 'alpha', url: alpha }])

    const anonymous = await fetch(`${base}/admin/registries`)
    expect(anonymous.status).toBe(401)
    expect(codeOf({ json: (await anonymous.json()) as Record<string, unknown> })).toBe(
      'UNAUTHORIZED',
    )

    const unknownRoute = await call(base, 'PUT', '/admin/registries/catalog')
    expect(unknownRoute.status).toBe(404)
    expect(codeOf(unknownRoute)).toBe('NOT_FOUND')
  }, 120_000)
})
