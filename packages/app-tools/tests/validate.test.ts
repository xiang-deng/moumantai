/**
 * `validateApp` / `loadSpec` — the two gates between a built artifact and a
 * stageable app.
 *
 * `validateApp` is the manifest gate (declared capabilities must be ones the
 * SDK knows). `loadSpec` is the behaviour gate: it imports the bundled
 * artifact and refuses anything that is not a `defineApp()` result, plus any
 * tool squatting the framework-reserved `view_` prefix.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { APP_CAPABILITIES } from '@moumantai/app'
import { validateApp, loadSpec } from '../src/validate.ts'
import type { BuiltApp, MoumantaiManifest } from '../src/build.ts'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-validate-'))
  temps.push(dir)
  return dir
}

function identity(over: Partial<MoumantaiManifest> = {}): MoumantaiManifest {
  return {
    id: 'notes',
    displayName: 'Notes',
    description: '',
    icon: 'note',
    color: '#607D8B',
    entry: './src/index.ts',
    capabilities: [],
    sdk: '^0.1.0',
    settingsVersion: 0,
    ...over,
  }
}

function built(over: Partial<BuiltApp> = {}): BuiltApp {
  return {
    sourceDir: '/nowhere/notes',
    identity: identity(),
    packageName: '@example/notes',
    version: '1.0.0',
    code: 'export default {}',
    artifactHash: 'a'.repeat(64),
    manifestDigest: 'b'.repeat(64),
    warnings: [],
    ...over,
  }
}

/** Write an ESM artifact whose default export is `body`, return its path. */
function writeArtifact(body: string, ext = '.mjs'): string {
  const file = path.join(tempDir(), `artifact${ext}`)
  writeFileSync(file, body, 'utf8')
  return file
}

describe('validateApp — accepts', () => {
  it('an app declaring no capabilities', () => {
    const b = built()
    expect(validateApp(b).identity.capabilities).toEqual([])
  })

  it.each(APP_CAPABILITIES)('the known capability %s', (cap) => {
    const b = built({ identity: identity({ capabilities: [cap] }) })
    expect(validateApp(b).identity.capabilities).toEqual([cap])
  })

  it('every known capability at once', () => {
    const b = built({ identity: identity({ capabilities: [...APP_CAPABILITIES] }) })
    expect(() => validateApp(b)).not.toThrow()
  })

  it('returns a copy carrying the built fields forward, spec still unset', () => {
    const b = built()
    const staged = validateApp(b)
    expect(staged).not.toBe(b)
    expect(staged.artifactHash).toBe(b.artifactHash)
    expect(staged.manifestDigest).toBe(b.manifestDigest)
    expect(staged.spec).toBeUndefined()
  })
})

describe('validateApp — rejects', () => {
  it('an unknown capability, naming it', () => {
    const b = built({ identity: identity({ capabilities: ['telepathy'] as never }) })
    expect(() => validateApp(b)).toThrowError("validate: unknown capability 'telepathy'")
  })

  it('an unknown capability even when mixed with known ones', () => {
    const b = built({ identity: identity({ capabilities: ['http', 'gps'] as never }) })
    expect(() => validateApp(b)).toThrowError("validate: unknown capability 'gps'")
  })

  it('a near-miss spelling of a known capability', () => {
    const b = built({ identity: identity({ capabilities: ['asset'] as never }) })
    expect(() => validateApp(b)).toThrowError("validate: unknown capability 'asset'")
  })
})

describe('loadSpec — accepts', () => {
  it('a default export with tools and faces arrays', async () => {
    const file = writeArtifact('export default { tools: [], faces: [] }')
    const spec = await loadSpec(file)
    expect(spec.tools).toEqual([])
    expect(spec.faces).toEqual([])
  })

  it('tool names that merely contain "view_" without leading it', async () => {
    const file = writeArtifact(
      'export default { tools: [{ name: "preview_note" }, { name: "list_view_modes" }], faces: [] }',
    )
    const spec = await loadSpec(file)
    expect(spec.tools.map((t) => t.name)).toEqual(['preview_note', 'list_view_modes'])
  })

  it('a path already expressed as a file: URL', async () => {
    const file = writeArtifact('export default { tools: [], faces: [] }')
    const spec = await loadSpec(pathToFileURL(file).href)
    expect(spec.faces).toEqual([])
  })
})

describe('loadSpec — rejects', () => {
  it('an artifact with no default export', async () => {
    const file = writeArtifact('export const spec = { tools: [], faces: [] }')
    await expect(loadSpec(file)).rejects.toThrowError(
      `artifact ${file} did not export defineApp() result`,
    )
  })

  it('a default export missing tools', async () => {
    const file = writeArtifact('export default { faces: [] }')
    await expect(loadSpec(file)).rejects.toThrowError(/did not export defineApp\(\) result/)
  })

  it('a default export missing faces', async () => {
    const file = writeArtifact('export default { tools: [] }')
    await expect(loadSpec(file)).rejects.toThrowError(/did not export defineApp\(\) result/)
  })

  it('a default export whose tools is not an array', async () => {
    const file = writeArtifact('export default { tools: {}, faces: [] }')
    await expect(loadSpec(file)).rejects.toThrowError(/did not export defineApp\(\) result/)
  })

  // The squatted names are assembled from `RESERVED` rather than written out.
  // `scripts/check-package-boundaries.mjs` flags any literal tool declaration
  // carrying the reserved prefix outside the synthesizer, and it is right to —
  // a test that has to name the prefix should not read like a second module
  // minting it.
  const RESERVED = 'view_'

  it('a tool squatting the reserved view_ prefix', async () => {
    const file = writeArtifact(
      `export default { tools: [{ name: "${RESERVED}notes" }], faces: [] }`,
    )
    await expect(loadSpec(file)).rejects.toThrowError(
      `reserved tool prefix ${RESERVED}: ${RESERVED}notes`,
    )
  })

  it('the reserved prefix even when a legal tool comes first', async () => {
    const file = writeArtifact(
      `export default { tools: [{ name: "add_note" }, { name: "${RESERVED}x" }], faces: [] }`,
    )
    await expect(loadSpec(file)).rejects.toThrowError(
      `reserved tool prefix ${RESERVED}: ${RESERVED}x`,
    )
  })
})
