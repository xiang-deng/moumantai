/**
 * `readManifest` / `buildApp` — the one manifest parser and the esbuild bundle.
 *
 * Two things the rest of the host depends on and nothing else pins:
 *   - the bundle's externals: `packages: 'external'` means every bare import
 *     stays an import (the app resolves `@moumantai/app` from the host at
 *     activation, so bundling a second copy would give it a different SDK
 *     instance), while relative modules are inlined into one artifact;
 *   - the two digests: `artifactHash` addresses the *code* only and
 *     `manifestDigest` the canonicalized `package.json#moumantai`, so a
 *     metadata edit and a code edit are distinguishable.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildApp, readManifest, ManifestError, sha256, artifactFileUrl } from '../src/build.ts'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const MANIFEST = {
  id: 'notes',
  displayName: 'Notes',
  description: 'Jot things down',
  icon: 'note',
  color: '#607D8B',
  entry: './src/index.ts',
  capabilities: [] as string[],
  sdk: '^0.1.0',
  settingsVersion: 0,
}

/**
 * Write a throwaway app package into a temp dir.
 *
 * @param moumantai - the `package.json#moumantai` block, or `null` to omit it.
 * @param files - relative path → source text. Defaults to a trivial entry.
 */
function appDir(
  moumantai: Record<string, unknown> | null = MANIFEST,
  files: Record<string, string> = { 'src/index.ts': 'export default { tools: [], faces: [] }\n' },
): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mt-build-'))
  temps.push(dir)
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: '@example/notes',
      version: '1.2.3',
      ...(moumantai === null ? {} : { moumantai }),
    }),
    'utf8',
  )
  for (const [rel, source] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, source, 'utf8')
  }
  return dir
}

// ---------------------------------------------------------------------------
// readManifest
// ---------------------------------------------------------------------------

describe('readManifest — contract', () => {
  it('reads the manifest, carries name + version through, and defaults what may be omitted', () => {
    const { capabilities: _c, settingsVersion: _s, ...required } = MANIFEST
    const { manifest, packageName, version, manifestDigest } = readManifest(appDir(required))
    expect(packageName).toBe('@example/notes')
    expect(version).toBe('1.2.3')
    expect(manifest).toEqual(MANIFEST)
    expect(manifestDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('refuses a package that is not a Moumantai app', () => {
    const dir = appDir(null)
    expect(() => readManifest(dir)).toThrow(ManifestError)
    expect(() => readManifest(dir)).toThrow(/declares no "moumantai" section/)
    expect(() => readManifest(path.join(dir, 'nope'))).toThrow(ManifestError)
  })

  it('has no lenient defaults: a field the installer requires is required here', () => {
    // The build used to default `displayName`, `icon`, `entry`… so a package
    // could build and then fail to install. One parser, one answer.
    const { displayName: _d, ...noName } = MANIFEST
    expect(() => readManifest(appDir(noName))).toThrow(/displayName/)
    const { sdk: _s, ...noSdk } = MANIFEST
    expect(() => readManifest(appDir(noSdk))).toThrow(/sdk/)
  })

  it.each(['Notes', 'my_notes', 'my-Notes', '-notes', 'notes-', 'my--notes', 'my.notes'])(
    'refuses the non-kebab id %s',
    (id) => {
      expect(() => readManifest(appDir({ ...MANIFEST, id }))).toThrow(/id: .*kebab-case/)
    },
  )

  it.each(['notes', 'spend-tracker', 'a1', 'a-1-b'])('accepts the kebab id %s', (id) => {
    expect(readManifest(appDir({ ...MANIFEST, id })).manifest.id).toBe(id)
  })

  it('names an unknown capability', () => {
    const dir = appDir({ ...MANIFEST, capabilities: ['http', 'telepathy'] })
    expect(() => readManifest(dir)).toThrow(/capabilities/)
  })
})

describe('readManifest — manifest digest', () => {
  it('is stable across key order in package.json#moumantai', () => {
    const a = readManifest(appDir(MANIFEST)).manifestDigest
    const reversed = Object.fromEntries(Object.entries(MANIFEST).reverse())
    expect(readManifest(appDir(reversed)).manifestDigest).toBe(a)
  })

  it('moves when any manifest value changes', () => {
    const a = readManifest(appDir(MANIFEST)).manifestDigest
    const b = readManifest(appDir({ ...MANIFEST, displayName: 'Notes 2' })).manifestDigest
    expect(b).not.toBe(a)
  })

  it('digests the declared block, not the defaulted manifest', () => {
    // Omitting `settingsVersion` (defaulted to 0) is NOT the same manifest as
    // declaring `settingsVersion: 0` — the digest tracks what the author wrote.
    const { settingsVersion: _s, ...omitted } = MANIFEST
    expect(readManifest(appDir(omitted)).manifest.settingsVersion).toBe(0)
    expect(readManifest(appDir(omitted)).manifestDigest).not.toBe(
      readManifest(appDir(MANIFEST)).manifestDigest,
    )
  })
})

// ---------------------------------------------------------------------------
// buildApp
// ---------------------------------------------------------------------------

describe('buildApp — externals', () => {
  it('leaves bare package imports external and inlines relative ones', async () => {
    const dir = appDir(MANIFEST, {
      'src/helper.ts': 'export const marker = "HELPER_MARKER"\n',
      'src/index.ts': [
        'import { readFileSync } from "node:fs"',
        'import { z } from "zod"',
        'import { marker } from "./helper.ts"',
        'export default { tools: [], faces: [], marker, z, readFileSync }',
      ].join('\n'),
    })
    const { code } = await buildApp(dir)

    // Bare specifiers survive as imports — the host resolves them at activation.
    expect(code).toContain('"zod"')
    expect(code).toMatch(/import\s*\{[^}]*\}\s*from\s*"zod"/)
    // Node builtins stay external too (platform: 'node').
    expect(code).toContain('"node:fs"')
    // The relative module is inlined, and its specifier is gone.
    expect(code).toContain('HELPER_MARKER')
    expect(code).not.toContain('./helper')
  }, 60_000)

  it('emits a single ESM output file', async () => {
    const dir = appDir(MANIFEST, {
      'src/index.ts': 'const spec = { tools: [], faces: [] }\nexport default spec\n',
    })
    const { code } = await buildApp(dir)
    expect(code).toContain('export')
    expect(code.length).toBeGreaterThan(0)
    // ESM, not CJS: no `module.exports` wrapper.
    expect(code).not.toContain('module.exports')
  }, 60_000)

  it('refuses a manifest whose entry does not exist', async () => {
    const dir = appDir({ ...MANIFEST, entry: './src/missing.ts' })
    await expect(buildApp(dir)).rejects.toThrowError(
      `entry not found: ${path.resolve(dir, './src/missing.ts')}`,
    )
  })
})

describe('buildApp — content hash', () => {
  it('is sha256 over the emitted code', async () => {
    const dir = appDir(MANIFEST)
    const b = await buildApp(dir)
    expect(b.artifactHash).toBe(sha256(b.code))
    expect(b.artifactHash).toMatch(/^[0-9a-f]{64}$/)
  }, 60_000)

  it('gives the same hash for the same input', async () => {
    const source = 'export default { tools: [], faces: [], n: 1 }\n'
    const a = await buildApp(appDir(MANIFEST, { 'src/index.ts': source }))
    const b = await buildApp(appDir(MANIFEST, { 'src/index.ts': source }))
    expect(b.artifactHash).toBe(a.artifactHash)
  }, 60_000)

  it('gives a different hash when one byte of source changes', async () => {
    const a = await buildApp(
      appDir(MANIFEST, { 'src/index.ts': 'export default { tools: [], faces: [], n: 1 }\n' }),
    )
    const b = await buildApp(
      appDir(MANIFEST, { 'src/index.ts': 'export default { tools: [], faces: [], n: 2 }\n' }),
    )
    expect(b.artifactHash).not.toBe(a.artifactHash)
  }, 60_000)

  it('addresses code only — a manifest-metadata edit moves manifestDigest, not artifactHash', async () => {
    const source = 'export default { tools: [], faces: [] }\n'
    const a = await buildApp(appDir(MANIFEST, { 'src/index.ts': source }))
    const b = await buildApp(
      appDir({ ...MANIFEST, displayName: 'Renamed' }, { 'src/index.ts': source }),
    )
    expect(b.artifactHash).toBe(a.artifactHash)
    expect(b.manifestDigest).not.toBe(a.manifestDigest)
  }, 60_000)

  it('carries sourceDir, identity, and both digests on the result', async () => {
    const dir = appDir(MANIFEST)
    const b = await buildApp(dir)
    expect(b.sourceDir).toBe(dir)
    expect(b.identity.id).toBe('notes')
    expect(b.packageName).toBe('@example/notes')
    expect(b.version).toBe('1.2.3')
    expect(b.manifestDigest).toBe(readManifest(dir).manifestDigest)
  }, 60_000)
})

// ---------------------------------------------------------------------------
// artifactFileUrl (P11: a bare Windows path is not a valid ESM specifier)
// ---------------------------------------------------------------------------

describe('artifactFileUrl', () => {
  it('converts an absolute path to a file: URL', () => {
    const dir = appDir(MANIFEST)
    const p = path.join(dir, 'src', 'index.ts')
    expect(artifactFileUrl(p)).toBe(pathToFileURL(p).href)
    expect(artifactFileUrl(p).startsWith('file:')).toBe(true)
  })

  it('passes an existing file: URL through untouched', () => {
    const url = 'file:///C:/apps/notes/artifact.mjs'
    expect(artifactFileUrl(url)).toBe(url)
  })
})
