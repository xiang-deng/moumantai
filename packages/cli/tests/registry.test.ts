/**
 * `moumantai registry …`, `app search`, `app list --from` and the registry half
 * of `app install`, against a real HTTP server speaking the admin API.
 *
 * Each case checks both halves: what the user saw, and what the host was asked
 * to do. The sharpest one is `app install`: the CLI's job there is to hand the
 * installer a SOURCE, and a command that prints "Installed" having sent the
 * wrong `src` is exactly the failure a printed-output-only assertion misses.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import { runCli, recordingIo, EXIT_OK, EXIT_ERROR, EXIT_UNAVAILABLE } from '../src/index.ts'
import { startFakeAdmin, type FakeAdmin, type FakeRoutes } from './support/fake-admin.ts'

let admin: FakeAdmin | undefined

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

/** One catalogued app, as the host's registry routes answer. */
interface Entry {
  id: string
  version: string
  description?: string
  subdir?: string
  capabilities?: string[]
}

/** The state a fake registry plane holds. */
interface RegistryState {
  registries: Array<{ name: string; url: string; ref?: string }>
  /** Catalog per registry name, and the source each id resolves to. */
  catalogs: Record<string, Entry[]>
  sources: Record<string, string>
  /** Registry names that answer with REGISTRY_UNREACHABLE. */
  broken: string[]
}

/**
 * A fake `/admin/registries/*` plane, registered through the fake-admin hook.
 *
 * It mirrors the real slice's STATUS codes, because those are what the CLI
 * branches on: 404 `APP_NOT_IN_REGISTRY` falls through to pnpm, 502
 * `REGISTRY_UNREACHABLE` must not.
 */
function registryRoutes(state: RegistryState): FakeRoutes {
  return (req, send, fail) => {
    const segments = req.url.pathname.split('/').filter(Boolean)
    const [, area, id] = segments
    if (area !== 'registries') return false
    if (!req.authorized) {
      fail(401, 'UNAUTHORIZED', 'admin routes need Authorization: Bearer <token>')
      return true
    }

    if (req.method === 'GET' && id === undefined) {
      send(200, { registries: state.registries })
      return true
    }
    if (req.method === 'POST' && id === undefined) {
      const body = req.body as { name: string; url: string; ref?: string }
      if (state.registries.some((r) => r.name === body.name)) {
        fail(409, 'REGISTRY_EXISTS', `a registry named "${body.name}" is already configured`)
        return true
      }
      state.registries.push({
        name: body.name,
        url: body.url,
        ...(body.ref === undefined ? {} : { ref: body.ref }),
      })
      send(200, { registries: state.registries })
      return true
    }
    if (req.method === 'DELETE' && id !== undefined) {
      const before = state.registries.length
      state.registries = state.registries.filter((r) => r.name !== id)
      send(200, { removed: state.registries.length !== before, registries: state.registries })
      return true
    }
    if (req.method === 'GET' && id === 'catalog') {
      const from = req.url.searchParams.get('from') ?? ''
      const apps = state.catalogs[from]
      if (apps === undefined) {
        fail(404, 'REGISTRY_UNKNOWN', `no registry named "${from}"`)
        return true
      }
      send(200, {
        registry: from,
        url: `https://github.com/o/${from}`,
        ref: null,
        name: from,
        version: '2',
        apps,
      })
      return true
    }
    if (req.method === 'GET' && id === 'search') {
      const needle = (req.url.searchParams.get('q') ?? '').toLowerCase()
      const from = req.url.searchParams.get('from') ?? undefined
      const scope = from === undefined ? Object.keys(state.catalogs) : [from]
      const results: Array<{ registry: string; entry: Entry }> = []
      const failures: Array<{ registry: string; url: string; code: string; message: string }> = []
      for (const name of scope) {
        if (state.broken.includes(name)) {
          failures.push({
            registry: name,
            url: `https://github.com/o/${name}`,
            code: 'REGISTRY_UNREACHABLE',
            message: `${name} did not answer`,
          })
          continue
        }
        for (const entry of state.catalogs[name] ?? []) {
          if (`${entry.id} ${entry.description ?? ''}`.toLowerCase().includes(needle)) {
            results.push({ registry: name, entry })
          }
        }
      }
      send(200, { results, failures })
      return true
    }
    if (req.method === 'POST' && id === 'resolve') {
      const body = req.body as { id: string; from?: string }
      const scope = body.from === undefined ? Object.keys(state.catalogs) : [body.from]
      for (const name of scope) {
        if (state.broken.includes(name)) {
          fail(502, 'REGISTRY_UNREACHABLE', `${name} did not answer`)
          return true
        }
      }
      const hit = scope.find((name) =>
        (state.catalogs[name] ?? []).some((entry) => entry.id === body.id),
      )
      if (hit === undefined) {
        fail(404, 'APP_NOT_IN_REGISTRY', `"${body.id}" is not in ${scope.join(', ')}`)
        return true
      }
      send(200, {
        source: state.sources[body.id] ?? `github:o/${hit}#main%26path:/${body.id}`,
        registry: hit,
        entry: (state.catalogs[hit] ?? []).find((entry) => entry.id === body.id),
      })
      return true
    }
    fail(404, 'NOT_FOUND', `no route ${req.method} ${req.url.pathname}`)
    return true
  }
}

/** A fake host with a registry plane, published where the CLI will find it. */
async function withRegistry(
  state: Partial<RegistryState> = {},
): Promise<{ home: string; state: RegistryState }> {
  const full: RegistryState = {
    registries: state.registries ?? [],
    catalogs: state.catalogs ?? {},
    sources: state.sources ?? {},
    broken: state.broken ?? [],
  }
  admin = await startFakeAdmin({}, { routes: registryRoutes(full) })
  const home = tempHome()
  admin.publish(home)
  return { home, state: full }
}

/** The body of the request the CLI sent to `POST /admin/apps`, if any. */
function installedSrc(): string | undefined {
  const call = admin?.seen.find((r) => r.method === 'POST' && r.url === '/admin/apps')
  return (call?.body as { src?: string } | undefined)?.src
}

const ALPHA: Entry[] = [
  { id: 'notes', version: '0.1.0', description: 'Jot things down', subdir: 'packages/notes' },
  { id: 'weather', version: '0.2.0', description: 'Forecast', capabilities: ['http'] },
]

describe('moumantai registry', () => {
  it('lists nothing and says how to add one', async () => {
    const { home } = await withRegistry()
    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['registry', 'list'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('No registries configured.')
    expect(io.text()).toContain('moumantai registry add')
  })

  it('adds a registry, resolving a relative path against the invoking directory', async () => {
    const { home, state } = await withRegistry()
    const cwd = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home }, cwd })

    expect(await runCli(['registry', 'add', 'local', './catalog'], io)).toBe(EXIT_OK)
    // The host's cwd is its profile directory, so a relative path must be
    // resolved here or it names a directory the user never meant.
    expect(state.registries).toEqual([{ name: 'local', url: path.resolve(cwd, 'catalog') }])
    expect(io.text()).toContain('Added registry "local"')
  })

  it('keeps a URL and a ref verbatim, and lists them in a table', async () => {
    const { home, state } = await withRegistry()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(
      await runCli(
        ['registry', 'add', 'house', 'https://github.com/o/house-apps', '--ref', 'v2-sdk'],
        io,
      ),
    ).toBe(EXIT_OK)
    expect(state.registries).toEqual([
      { name: 'house', url: 'https://github.com/o/house-apps', ref: 'v2-sdk' },
    ])

    const listing = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['registry', 'list'], listing)).toBe(EXIT_OK)
    expect(listing.text()).toContain('house')
    expect(listing.text()).toContain('v2-sdk')
    expect(listing.text()).toContain('https://github.com/o/house-apps')
  })

  it("refuses a duplicate name with the host's own code", async () => {
    const { home } = await withRegistry({ registries: [{ name: 'house', url: 'github:o/house' }] })
    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['registry', 'add', 'house', 'github:o/other'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('REGISTRY_EXISTS')
  })

  it('removes one, and reports a name that was not configured', async () => {
    const { home, state } = await withRegistry({
      registries: [{ name: 'house', url: 'github:o/house' }],
    })
    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['registry', 'remove', 'house'], io)).toBe(EXIT_OK)
    expect(state.registries).toEqual([])
    expect(io.text()).toContain('Removed registry "house"')

    const missing = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['registry', 'remove', 'house'], missing)).toBe(EXIT_ERROR)
    expect(missing.text()).toContain('No registry named "house"')
  })

  it('says why `registry update` is gone rather than pretending to refresh', async () => {
    const { home } = await withRegistry()
    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['registry', 'update'], io)).toBe(EXIT_UNAVAILABLE)
    expect(io.stderr.join('\n')).toContain('caches no registry')
  })

  it('prints machine output on --json', async () => {
    const { home } = await withRegistry({ registries: [{ name: 'house', url: 'github:o/house' }] })
    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['registry', 'list', '--json'], io)).toBe(EXIT_OK)
    expect(JSON.parse(io.text()) as { registries: unknown[] }).toEqual({
      registries: [{ name: 'house', url: 'github:o/house' }],
    })
  })
})

describe('moumantai app search', () => {
  it('tables the hits with the registry each came from', async () => {
    const { home } = await withRegistry({ catalogs: { alpha: ALPHA } })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'search', 'forecast'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('APP')
    expect(io.text()).toContain('weather')
    expect(io.text()).toContain('0.2.0')
    expect(io.text()).toContain('alpha')
    expect(io.text()).not.toContain('notes')
    expect(io.text()).toContain('moumantai app install')
  })

  it('narrows to one registry with --from and says so when nothing matched', async () => {
    const { home } = await withRegistry({ catalogs: { alpha: ALPHA, beta: [] } })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'search', 'forecast', '--from', 'beta'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('Nothing matching "forecast" in beta')
    expect(admin?.seen.some((r) => r.url.includes('from=beta'))).toBe(true)
  })

  it('reports a catalog that did not answer on stderr, so an empty result is never mistaken', async () => {
    const { home } = await withRegistry({
      catalogs: { alpha: ALPHA, gone: [] },
      broken: ['gone'],
    })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'search', 'forecast'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('weather')
    expect(io.stderr.join('\n')).toContain('gone: REGISTRY_UNREACHABLE')
  })

  it('prints machine output on --json, carrying the failures too', async () => {
    const { home } = await withRegistry({ catalogs: { alpha: ALPHA, gone: [] }, broken: ['gone'] })
    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['app', 'search', 'forecast', '--json'], io)).toBe(EXIT_OK)
    const payload = JSON.parse(io.text()) as {
      query: string
      results: Array<{ entry: { id: string } }>
      failures: Array<{ registry: string }>
    }
    expect(payload.query).toBe('forecast')
    expect(payload.results.map((r) => r.entry.id)).toEqual(['weather'])
    expect(payload.failures.map((f) => f.registry)).toEqual(['gone'])
  })
})

describe('moumantai app list --from', () => {
  it('browses a catalog without installing anything', async () => {
    const { home } = await withRegistry({ catalogs: { alpha: ALPHA } })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'list', '--from', 'alpha'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('notes')
    expect(io.text()).toContain('weather')
    // Capabilities are surfaced before the user commits to an install.
    expect(io.text()).toContain('asks for http')
    expect(io.text()).toContain('moumantai app install <app> --from alpha')
    // Browsing is not installing, and it is not `GET /admin/apps` either.
    expect(admin?.seen.some((r) => r.method === 'POST' && r.url === '/admin/apps')).toBe(false)
    expect(admin?.seen.some((r) => r.url === '/admin/apps')).toBe(false)
  })

  it('resolves a relative --from against the invoking directory', async () => {
    const cwd = tempHome()
    const resolved = path.resolve(cwd, 'catalog')
    const { home } = await withRegistry({ catalogs: { [resolved]: ALPHA } })
    const io = recordingIo({ env: { DSH_HOME: home }, cwd })

    expect(await runCli(['app', 'list', '--from', './catalog'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('notes')
  })

  it("reports an unknown registry with the host's code", async () => {
    const { home } = await withRegistry({ catalogs: { alpha: ALPHA } })
    const io = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['app', 'list', '--from', 'nope'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('REGISTRY_UNKNOWN')
  })
})

describe('moumantai app install <id>', () => {
  it('resolves a bare id and installs the SOURCE the registry named', async () => {
    const { home } = await withRegistry({
      catalogs: { alpha: ALPHA },
      sources: { notes: 'github:o/alpha#v2-sdk%26path:/packages/notes' },
    })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'install', 'notes'], io)).toBe(EXIT_OK)
    expect(installedSrc()).toBe('github:o/alpha#v2-sdk%26path:/packages/notes')
    expect(io.stderr.join('\n')).toContain('Resolved "notes" in registry alpha')
  })

  it('passes an uncatalogued token through to pnpm and says that it did', async () => {
    const { home } = await withRegistry({ catalogs: { alpha: ALPHA } })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'install', 'some-npm-package'], io)).toBe(EXIT_OK)
    expect(installedSrc()).toBe('some-npm-package')
    expect(io.stderr.join('\n')).toContain('is in no configured registry')
    // The notice is on stderr, so `--json` output on stdout stays parseable.
    expect(io.text()).not.toContain('no configured registry')
  })

  it('falls through on a host with no registry plane at all', async () => {
    // Two ways that happens and both are settled facts, not unknowns: a profile
    // composed without the `mmt-registry` row (503 REGISTRY_UNAVAILABLE), and a
    // host older than these routes (404 NOT_FOUND). Neither may break
    // `moumantai app install <package-name>`.
    for (const answer of [
      { status: 503, code: 'REGISTRY_UNAVAILABLE' },
      { status: 404, code: 'NOT_FOUND' },
    ]) {
      await admin?.close()
      admin = await startFakeAdmin(
        {},
        {
          routes: (req, _send, fail) => {
            if (!req.url.pathname.startsWith('/admin/registries')) return false
            fail(answer.status, answer.code, 'no registry plane here')
            return true
          },
        },
      )
      const home = tempHome()
      admin.publish(home)
      const io = recordingIo({ env: { DSH_HOME: home } })

      expect(await runCli(['app', 'install', 'some-app'], io), answer.code).toBe(EXIT_OK)
      expect(installedSrc()).toBe('some-app')
      expect(io.stderr.join('\n')).toContain('is in no configured registry')
    }
  })

  it('refuses to fall through when a catalog did not answer', async () => {
    // A network blip must not turn `app install notes` into an npm install of
    // something else called `notes`.
    const { home } = await withRegistry({ catalogs: { gone: [] }, broken: ['gone'] })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'install', 'notes'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('REGISTRY_UNREACHABLE')
    expect(installedSrc()).toBeUndefined()
  })

  it('with --from, resolves or fails — never falls through', async () => {
    const { home } = await withRegistry({ catalogs: { alpha: ALPHA, beta: [] } })
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'install', 'notes', '--from', 'beta'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('APP_NOT_IN_REGISTRY')
    expect(installedSrc()).toBeUndefined()
  })

  it('never asks the registry about a path, a git spec or a scoped package', async () => {
    const { home } = await withRegistry({ catalogs: { alpha: ALPHA } })
    const dir = tempHome()
    writeFileSync(path.join(dir, 'package.json'), '{}', 'utf8')

    for (const target of ['@moumantai-apps/todo', 'github:o/r#main', 'todo@1.2.3']) {
      const io = recordingIo({ env: { DSH_HOME: home } })
      expect(await runCli(['app', 'install', target], io)).toBe(EXIT_OK)
    }
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: dir })
    expect(await runCli(['app', 'install', './'], io)).toBe(EXIT_OK)

    expect(admin?.seen.some((r) => r.url.startsWith('/admin/registries'))).toBe(false)
    expect(admin?.seen.filter((r) => r.method === 'POST' && r.url === '/admin/apps').length).toBe(4)
  })
})
