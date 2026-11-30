/**
 * The registry plane: the document schema, the pnpm specifier, the fetch, and
 * the `mmtRegistry` service on a real settings provider.
 *
 * The specifier block is the load-bearing one. A registry entry becomes a pnpm
 * git spec and `dsh plugin add` forwards it verbatim, so a wrong SHAPE is not a
 * type error anywhere — it is an install that fetches the wrong thing and
 * reports success. `pnpmParams` below is pnpm 11's own `parseGitParams`,
 * transcribed, so these assertions are about what pnpm will do rather than
 * about what this repository intends.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { REPO_ROOT } from '@moumantai/test-support'
import {
  AmbiguousAppIdError,
  AppNotInRegistryError,
  MmtRegistry,
  PNPM_PARAM_SEPARATOR,
  RegistryExistsError,
  RegistryInvalidError,
  RegistryUnreachableError,
  SdkRangeUnsatisfiedError,
  UnsupportedRegistryUrlError,
  fetchRegistry,
  gitFileUrl,
  gitSpecFor,
  looksLikeRegistryId,
  normalizeGitUrl,
  parseGithubRepo,
  pnpmFragment,
  rawGithubUrl,
  registryDocumentSchema,
  sourceFor,
  type RegistryCatalog,
} from '../src/registry/index.ts'
import { mountPlane, type TestPlane } from './support/plane.ts'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'registry')
const ALPHA = path.join(FIXTURES, 'alpha')
const BETA = path.join(FIXTURES, 'beta')

const temps: string[] = []
let plane: TestPlane | undefined

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-registry-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/**
 * pnpm's own fragment parser (`parseGitParams`, pnpm 11.3.0), transcribed.
 *
 * pnpm URL-decodes the fragment and THEN splits it on `&`, which is what makes
 * `%26` and a literal `&` the same specifier to pnpm — and only one of the two
 * survives `dsh plugin`'s `shell: true` spawn on Windows.
 */
function pnpmParams(spec: string): { committish?: string; path?: string } {
  const hash = spec.indexOf('#')
  if (hash < 0) return {}
  const out: { committish?: string; path?: string } = {}
  for (const param of decodeURIComponent(spec.slice(hash + 1)).split('&')) {
    if (param.startsWith('path:')) out.path = param.slice(5)
    else out.committish = param
  }
  return out
}

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

describe('the registry document', () => {
  it('parses the shipped apps catalog', () => {
    const file = path.join(REPO_ROOT, 'apps', 'registry.json')
    if (!fs.existsSync(file)) {
      // Loud on purpose: a silent skip here is how the shipped catalog drifts
      // out of the schema without anyone noticing.
      console.warn(
        `SKIPPED: ${file} is absent — the apps/ submodule is not checked out ` +
          '(run `git submodule update --init`). The shipped catalog was NOT validated.',
      )
      return
    }
    const parsed = registryDocumentSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')))
    expect(parsed.version).toBe('2')
    expect(parsed.apps.length).toBeGreaterThan(0)
    for (const app of parsed.apps) {
      expect(app.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/)
      expect(app.subdir, `${app.id} has no subdir`).toBeTypeOf('string')
      expect(app.sdk, `${app.id} declares no sdk range`).toBeTypeOf('string')
    }
    // The catalog carries a `note`; an unknown key must not fail the parse.
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')) as object)).toContain('note')
  })

  it('accepts a v1 document and ignores moumantaiMinVersion', () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(FIXTURES, 'v1', 'registry.json'), 'utf8'),
    ) as unknown
    const parsed = registryDocumentSchema.parse(raw)
    expect(parsed.version).toBe('1')
    expect(parsed.apps[0]?.id).toBe('spend-tracker')
    expect(parsed.apps[0]?.moumantaiMinVersion).toBe('0.1.0')
  })

  it('refuses an id that is not kebab-case and a version that is not semver', () => {
    expect(
      registryDocumentSchema.safeParse({ name: 'x', apps: [{ id: 'Notes', version: '1.0.0' }] })
        .success,
    ).toBe(false)
    // A doubled or trailing hyphen parsed here but was refused by the
    // installer, so a catalog could advertise an id `app install` would not
    // take. The schema now uses the installer's own pattern.
    expect(
      registryDocumentSchema.safeParse({ name: 'x', apps: [{ id: 'foo--bar', version: '1.0.0' }] })
        .success,
    ).toBe(false)
    expect(
      registryDocumentSchema.safeParse({ name: 'x', apps: [{ id: 'foo-', version: '1.0.0' }] })
        .success,
    ).toBe(false)
    expect(
      registryDocumentSchema.safeParse({ name: 'x', apps: [{ id: 'notes', version: 'latest' }] })
        .success,
    ).toBe(false)
  })

  it('defaults version and apps', () => {
    const parsed = registryDocumentSchema.parse({ name: 'empty' })
    expect(parsed.version).toBe('2')
    expect(parsed.apps).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// The pnpm specifier — the fact the whole lane rests on
// ---------------------------------------------------------------------------

describe('the pnpm specifier', () => {
  it('builds the GitHub shortcut with a ref and a subdirectory', () => {
    const spec = gitSpecFor({
      repo: 'https://github.com/xiang-deng/moumantai-apps',
      ref: 'main',
      subdir: 'spend-tracker',
    })
    expect(spec).toBe(
      `github:xiang-deng/moumantai-apps#main${PNPM_PARAM_SEPARATOR}path:/spend-tracker`,
    )
    expect(pnpmParams(spec)).toEqual({ committish: 'main', path: '/spend-tracker' })
  })

  it('never emits a literal ampersand', () => {
    // `dsh plugin` forwards to pnpm with `spawnSync('pnpm', args, { shell:
    // win32 })` and Node does not escape arguments for that shell, so a literal
    // `&` is cmd.exe's command separator: the install exits 0 having fetched the
    // repository ROOT with the `path:` half swallowed. Verified against
    // dsh@0.1.2-rc.1 + pnpm 11.3.0.
    const specs = [
      gitSpecFor({ repo: 'github:o/r', ref: 'main', subdir: 'apps/x' }),
      gitSpecFor({ repo: 'git+ssh://git@example.com/o/r.git', ref: 'v1', subdir: 'a/b' }),
      gitSpecFor({ repo: 'git+file:///C:/repo', ref: 'main', subdir: 'pkgs/demo' }),
    ]
    for (const spec of specs) expect(spec, spec).not.toContain('&')
    expect(PNPM_PARAM_SEPARATOR).toBe('%26')
    expect(decodeURIComponent(PNPM_PARAM_SEPARATOR)).toBe('&')
  })

  it('omits the ref when there is none and omits path: when there is no subdirectory', () => {
    expect(gitSpecFor({ repo: 'github:o/r', subdir: 'apps/x' })).toBe('github:o/r#path:/apps/x')
    expect(gitSpecFor({ repo: 'github:o/r', ref: 'v1.0.0' })).toBe('github:o/r#v1.0.0')
    expect(gitSpecFor({ repo: 'github:o/r' })).toBe('github:o/r')
    expect(pnpmFragment(undefined, undefined)).toBe('')
  })

  it('keeps a non-GitHub git URL verbatim and appends the fragment', () => {
    expect(
      gitSpecFor({ repo: 'git+ssh://git@git.example.com/team/apps.git', ref: 'main', subdir: 'a' }),
    ).toBe(`git+ssh://git@git.example.com/team/apps.git#main${PNPM_PARAM_SEPARATOR}path:/a`)
  })

  it('spells a Windows file: URL with three slashes', () => {
    // `git+file://C:/repo` parses as host `C`; pnpm then hands `git ls-remote`
    // a `//C/repo` that is not a repository.
    expect(normalizeGitUrl('git+file://C:/repo')).toBe('git+file:///C:/repo')
    expect(normalizeGitUrl('file://D:/repo')).toBe('file:///D:/repo')
    // Exactly three slashes (an empty authority) and forward slashes only,
    // whatever this platform's absolute paths look like.
    const url = gitFileUrl(path.join(os.tmpdir(), 'catalog'))
    expect(url.startsWith('git+file:///')).toBe(true)
    expect(url.startsWith('git+file:////')).toBe(false)
    expect(url).not.toContain('\\')
  })

  it('recognises every GitHub spelling a catalog may use', () => {
    for (const url of [
      'https://github.com/o/r',
      'https://github.com/o/r.git',
      'https://www.github.com/o/r/',
      'git+https://github.com/o/r.git',
      'github:o/r',
    ]) {
      expect(parseGithubRepo(url), url).toEqual({ owner: 'o', repo: 'r' })
    }
    expect(parseGithubRepo('https://gitlab.com/o/r')).toBeUndefined()
    expect(parseGithubRepo('./local')).toBeUndefined()
  })

  it('strips leading and trailing slashes from a subdirectory', () => {
    expect(gitSpecFor({ repo: 'github:o/r', subdir: '/apps/x/' })).toBe('github:o/r#path:/apps/x')
  })
})

// ---------------------------------------------------------------------------
// sourceFor
// ---------------------------------------------------------------------------

describe('resolving one entry to an install source', () => {
  const localCatalog = (dir: string): RegistryCatalog => ({
    name: 'local',
    url: dir,
    dir,
    document: { name: 'local', version: '2', apps: [] },
  })

  it('uses the directory on disk when a local catalog does not override repo', () => {
    const catalog = localCatalog('/catalogs/mine')
    expect(sourceFor(catalog, { id: 'notes', version: '0.1.0', subdir: 'packages/notes' })).toBe(
      path.join('/catalogs/mine', 'packages', 'notes'),
    )
    expect(sourceFor(catalog, { id: 'root', version: '0.1.0' })).toBe('/catalogs/mine')
  })

  it("lets an entry's repo override the registry URL", () => {
    const catalog: RegistryCatalog = {
      name: 'curated',
      url: 'https://github.com/o/catalog',
      ref: 'main',
      document: { name: 'curated', version: '2', apps: [] },
    }
    expect(
      sourceFor(catalog, {
        id: 'shared',
        version: '0.3.0',
        repo: 'https://github.com/other/apps',
        subdir: 'apps/shared',
      }),
      // The registry's own `main` is NOT inherited onto somebody else's repo.
    ).toBe('github:other/apps#path:/apps/shared')
  })

  it("inherits the registry's ref only for the registry's own repository", () => {
    const catalog: RegistryCatalog = {
      name: 'apps',
      url: 'https://github.com/o/apps',
      ref: 'v2-sdk',
      document: { name: 'apps', version: '2', apps: [] },
    }
    expect(sourceFor(catalog, { id: 'notes', version: '0.1.0', subdir: 'notes' })).toBe(
      `github:o/apps#v2-sdk${PNPM_PARAM_SEPARATOR}path:/notes`,
    )
    expect(
      sourceFor(catalog, { id: 'notes', version: '0.1.0', subdir: 'notes', ref: 'v0.9.0' }),
    ).toBe(`github:o/apps#v0.9.0${PNPM_PARAM_SEPARATOR}path:/notes`)
  })

  it('builds a git spec from a local catalog whose entry names a repo', () => {
    const catalog = localCatalog('/catalogs/mine')
    expect(
      sourceFor(catalog, {
        id: 'demo',
        version: '0.1.0',
        repo: 'git+file:///C:/work/repo',
        ref: 'main',
        subdir: 'pkgs/demo',
      }),
    ).toBe(`git+file:///C:/work/repo#main${PNPM_PARAM_SEPARATOR}path:/pkgs/demo`)
  })
})

// ---------------------------------------------------------------------------
// fetchRegistry
// ---------------------------------------------------------------------------

describe('fetchRegistry', () => {
  it('reads a local directory', async () => {
    const fetched = await fetchRegistry(ALPHA)
    expect(fetched.document.name).toBe('alpha')
    expect(fetched.dir).toBe(path.resolve(ALPHA))
    expect(fetched.document.apps.map((a) => a.id)).toEqual(['notes', 'shared', 'from-the-future'])
  })

  it('reads a local directory named by a file: URL', async () => {
    const url = `file:///${path.resolve(ALPHA).replace(/\\/g, '/').replace(/^\/+/, '')}`
    const fetched = await fetchRegistry(url)
    expect(fetched.document.name).toBe('alpha')
  })

  it('names the missing file when a directory has no registry.json', async () => {
    const dir = tempDir()
    await expect(fetchRegistry(dir)).rejects.toMatchObject({ code: 'REGISTRY_UNREACHABLE' })
    await expect(fetchRegistry(dir)).rejects.toThrow(RegistryUnreachableError)
  })

  it('reports the zod issues when the document is not a registry', async () => {
    // Written here rather than shipped as a fixture: a malformed `registry.json`
    // in the tree would be a permanent `task format:check` failure.
    const broken = tempDir()
    fs.writeFileSync(path.join(broken, 'registry.json'), '{ "name": "broken", "apps": [ }', 'utf8')
    await expect(fetchRegistry(broken)).rejects.toThrow(RegistryInvalidError)
    const dir = tempDir()
    fs.writeFileSync(
      path.join(dir, 'registry.json'),
      JSON.stringify({ name: 'x', apps: [{ id: 'NO', version: 'nope' }] }),
      'utf8',
    )
    const error = await fetchRegistry(dir).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RegistryInvalidError)
    expect((error as RegistryInvalidError).issues.join(' ')).toContain('kebab-case')
  })

  it('reads a GitHub catalog as one raw file at the configured ref', async () => {
    const seen: string[] = []
    const fetched = await fetchRegistry(
      { url: 'https://github.com/xiang-deng/moumantai-apps', ref: 'main' },
      {
        fetch: async (url) => {
          seen.push(url)
          return new Response(JSON.stringify({ name: 'remote', version: '2', apps: [] }), {
            status: 200,
          })
        },
      },
    )
    expect(seen).toEqual([
      'https://raw.githubusercontent.com/xiang-deng/moumantai-apps/main/registry.json',
    ])
    expect(fetched.document.name).toBe('remote')
    expect(fetched.dir).toBeUndefined()
    expect(rawGithubUrl('o', 'r')).toContain('/HEAD/registry.json')
  })

  it('maps a 404 to REGISTRY_UNREACHABLE naming the ref', async () => {
    const error = await fetchRegistry(
      { url: 'github:o/r', ref: 'no-such-branch' },
      { fetch: async () => new Response('', { status: 404 }) },
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RegistryUnreachableError)
    expect((error as Error).message).toContain('no registry.json at that ref')
  })

  it('refuses a host this MVP does not fetch, naming what is supported', async () => {
    const error = await fetchRegistry('https://gitlab.com/o/r').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UnsupportedRegistryUrlError)
    expect((error as Error).message).toContain('github:<owner>/<repo>')
  })

  it('gives up on a catalog that never answers', async () => {
    const error = await fetchRegistry(
      { url: 'github:o/r' },
      {
        timeoutMs: 20,
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))
            })
          }),
      },
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RegistryUnreachableError)
    expect((error as Error).message).toContain('within 20ms')
  })
})

// ---------------------------------------------------------------------------
// The service, on a real settings provider
// ---------------------------------------------------------------------------

/** Mount `mmtRegistry` over a real app directory on a bare Context. */
async function mountRegistry(
  options: {
    registries?: Array<{ name: string; url: string; ref?: string }>
    sdkVersion?: string
  } = {},
): Promise<{ ctx: Context; registry: MmtRegistry }> {
  plane = await mountPlane(options.sdkVersion ? { sdkVersion: options.sdkVersion } : {})
  const ctx = plane.ctx
  await ctx.plugin(
    MmtRegistry,
    options.registries === undefined ? {} : { registries: options.registries },
  )
  await ctx.inject(['mmtRegistry'], () => {})
  return { ctx, registry: ctx.mmtRegistry }
}

describe('the mmtRegistry service', () => {
  it('ships the apps catalog configured by default', async () => {
    const { registry } = await mountRegistry()
    expect(registry.registries()).toEqual([
      {
        name: 'moumantai-apps',
        url: 'https://github.com/xiang-deng/moumantai-apps',
        ref: 'main',
      },
    ])
  })

  it("takes the row's config as the settings base layer", async () => {
    const { registry } = await mountRegistry({ registries: [{ name: 'local', url: ALPHA }] })
    expect(registry.registries()).toEqual([{ name: 'local', url: ALPHA }])
  })

  it('adds, lists and removes registries', async () => {
    const { registry } = await mountRegistry({ registries: [] })
    expect(registry.registries()).toEqual([])

    await registry.add({ name: 'alpha', url: ALPHA })
    await registry.add({ name: 'beta', url: BETA, ref: 'main' })
    expect(registry.registries().map((r) => r.name)).toEqual(['alpha', 'beta'])

    expect(await registry.remove('alpha')).toBe(true)
    expect(await registry.remove('alpha')).toBe(false)
    expect(registry.registries().map((r) => r.name)).toEqual(['beta'])
  })

  it('refuses a duplicate name and an unsupported URL', async () => {
    const { registry } = await mountRegistry({ registries: [{ name: 'alpha', url: ALPHA }] })
    await expect(registry.add({ name: 'alpha', url: BETA })).rejects.toThrow(RegistryExistsError)
    await expect(registry.add({ name: 'gl', url: 'https://gitlab.com/o/r' })).rejects.toThrow(
      UnsupportedRegistryUrlError,
    )
  })

  it('searches id and description across every configured registry, case-insensitively', async () => {
    const { registry } = await mountRegistry({
      registries: [
        { name: 'alpha', url: ALPHA },
        { name: 'beta', url: BETA },
      ],
    })
    const hits = await registry.search('FORECAST')
    expect(hits.failures).toEqual([])
    expect(hits.results.map((h) => [h.registry, h.entry.id])).toEqual([['beta', 'weather']])

    const shared = await registry.search('shared')
    expect(shared.results.map((h) => h.registry)).toEqual(['alpha', 'beta'])

    const all = await registry.search('')
    expect(all.results).toHaveLength(5)
  })

  it('reports an unreachable registry instead of dropping it from the results', async () => {
    const { registry } = await mountRegistry({
      registries: [
        { name: 'alpha', url: ALPHA },
        { name: 'gone', url: path.join(tempDir(), 'nowhere') },
      ],
    })
    const hits = await registry.search('notes')
    expect(hits.results.map((h) => h.entry.id)).toEqual(['notes'])
    expect(hits.failures.map((f) => [f.registry, f.code])).toEqual([
      ['gone', 'REGISTRY_UNREACHABLE'],
    ])
  })

  it('resolves an id that only one registry carries', async () => {
    const { registry } = await mountRegistry({
      registries: [
        { name: 'alpha', url: ALPHA },
        { name: 'beta', url: BETA },
      ],
    })
    const resolved = await registry.resolve('notes')
    expect(resolved.registry).toBe('alpha')
    expect(resolved.source).toBe(path.join(path.resolve(ALPHA), 'packages', 'notes'))
    expect(resolved.entry.package).toBe('@alpha/notes')

    const weather = await registry.resolve('weather')
    expect(weather.source).toBe(path.resolve(BETA))
  })

  it('refuses an id two registries carry and lists both candidates', async () => {
    const { registry } = await mountRegistry({
      registries: [
        { name: 'alpha', url: ALPHA },
        { name: 'beta', url: BETA },
      ],
    })
    const error = await registry.resolve('shared').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AmbiguousAppIdError)
    const message = (error as Error).message
    expect(message).toContain('alpha:')
    expect(message).toContain('beta:')
    expect(message).toContain('github:beta-org/beta-apps#v0.3.0')
    expect(message).toContain('--from')
    // …and `--from` is what settles it.
    expect((await registry.resolve('shared', { from: 'beta' })).registry).toBe('beta')
  })

  it('takes --from as a configured name or as an ad-hoc path', async () => {
    const { registry } = await mountRegistry({ registries: [{ name: 'alpha', url: ALPHA }] })
    expect((await registry.resolve('weather', { from: BETA })).registry).toBe(BETA)
    expect((await registry.search('forecast', { from: BETA })).results).toHaveLength(1)
    expect((await registry.catalog(BETA)).document.name).toBe('beta')
    expect((await registry.catalog('alpha')).document.name).toBe('alpha')
  })

  it('says APP_NOT_IN_REGISTRY when nothing carries the id', async () => {
    const { registry } = await mountRegistry({ registries: [{ name: 'alpha', url: ALPHA }] })
    const error = await registry.resolve('nothing-here').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AppNotInRegistryError)
    expect((error as Error).message).toContain('alpha')
  })

  it('raises the fetch failure rather than NOT_FOUND when a registry did not answer', async () => {
    // The difference matters: `app install <token>` falls through to pnpm on
    // APP_NOT_IN_REGISTRY, and a network blip must not send it to npm.
    const { registry } = await mountRegistry({
      registries: [{ name: 'gone', url: path.join(tempDir(), 'nowhere') }],
    })
    await expect(registry.resolve('notes')).rejects.toMatchObject({
      code: 'REGISTRY_UNREACHABLE',
    })
  })

  it('refuses an entry whose sdk range excludes this host', async () => {
    const { registry } = await mountRegistry({ registries: [{ name: 'alpha', url: ALPHA }] })
    const error = await registry.resolve('from-the-future').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SdkRangeUnsatisfiedError)
    expect((error as Error).message).toContain('^99.0.0')
  })

  it('admits an entry whose sdk range this host satisfies', async () => {
    const { registry } = await mountRegistry({
      registries: [{ name: 'alpha', url: ALPHA }],
      sdkVersion: '0.2.0',
    })
    expect((await registry.resolve('notes')).entry.sdk).toBe('^0.2.0')
  })
})

// ---------------------------------------------------------------------------
// The CLI's pre-flight
// ---------------------------------------------------------------------------

describe('looksLikeRegistryId', () => {
  it('accepts a bare kebab-case token', () => {
    expect(looksLikeRegistryId('spend-tracker')).toBe(true)
    expect(looksLikeRegistryId('todo')).toBe(true)
  })

  it('rejects anything pnpm already understands', () => {
    for (const token of [
      '@moumantai-apps/todo',
      'todo@1.2.3',
      './apps/todo',
      '/srv/apps/todo',
      'C:\\apps\\todo',
      'github:o/r',
      'git+ssh://git@example.com/o/r.git',
      'https://example.com/o/r.git',
      'file:../todo',
      'o/r',
      'Todo',
      '',
    ]) {
      expect(looksLikeRegistryId(token), token).toBe(false)
    }
  })
})
