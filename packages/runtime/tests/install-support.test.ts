/**
 * The installer's two helpers around `dsh plugin add`: the pnpm build policy
 * merged into the profile, and locating the launcher. (The manifest it reads
 * is `@moumantai/app-tools`' `readManifest`, tested there.)
 *
 * The merged files are read back with `yaml` — the parser this module writes
 * with — so the assertions are about what pnpm will see, not about layout.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'yaml'
import {
  BUILD_POLICY,
  ensureBuiltDependencies,
  ignoredBuilds,
  ignoredBuildsHint,
  mergeBuildPolicy,
  REQUIRED_BUILT_DEPENDENCIES,
} from '../src/install/pnpm-workspace.ts'
import { DshBinNotFoundError, dshBinPath } from '../src/install/dsh-cli.ts'

const temps: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-install-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** What pnpm 11.3 left in a profile after `ERR_PNPM_IGNORED_BUILDS` (pnpm probe, verbatim). */
const PNPM11_PLACEHOLDERS = [
  'packages:',
  '  - .',
  '',
  'nodeLinker: hoisted',
  'autoInstallPeers: false',
  '',
  'onlyBuiltDependencies:',
  '  - better-sqlite3',
  '  - esbuild',
  '',
  'allowBuilds:',
  "  '@deepseek-ai/dsh-subprocess-local': set this to true or false",
  "  '@google/genai': set this to true or false",
  '  better-sqlite3: set this to true or false',
  '  esbuild: set this to true or false',
  '  koffi: set this to true or false',
  '  node-pty: set this to true or false',
  '  protobufjs: set this to true or false',
  '',
].join('\n')

interface Workspace {
  allowBuilds?: Record<string, unknown>
  onlyBuiltDependencies?: string[]
  [key: string]: unknown
}

const read = (text: string): Workspace => parse(text) as Workspace

describe('pnpm-workspace build policy (pnpm 11 allowBuilds, pnpm 10 onlyBuiltDependencies)', () => {
  const GENERATED = 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n'
  const BUILT = [...REQUIRED_BUILT_DEPENDENCIES]

  it('answers every policy package in allowBuilds and lists the built ones for pnpm 10', () => {
    const merged = mergeBuildPolicy(GENERATED)!
    expect(merged.startsWith(GENERATED)).toBe(true)
    const ws = read(merged)
    expect(ws.allowBuilds).toEqual({
      'better-sqlite3': true,
      esbuild: true,
      'node-pty': true,
      koffi: true,
      '@deepseek-ai/dsh-subprocess-local': true,
      protobufjs: false,
      '@google/genai': false,
    })
    expect(ws.onlyBuiltDependencies).toEqual(BUILT)
    expect(ws).toMatchObject({ packages: ['.'], nodeLinker: 'hoisted', autoInstallPeers: false })
    // pnpm writes a scoped key single-quoted; so do we.
    expect(merged).toContain("  '@deepseek-ai/dsh-subprocess-local': true")
  })

  it("replaces pnpm 11's placeholders for the policy packages, and nothing else", () => {
    const withForeign = PNPM11_PLACEHOLDERS.replace(
      '  protobufjs: set this to true or false\n',
      '  protobufjs: set this to true or false\n  sharp: set this to true or false\n',
    )
    const merged = mergeBuildPolicy(withForeign)!
    expect(read(merged).allowBuilds).toEqual({
      ...BUILD_POLICY,
      sharp: 'set this to true or false',
    })
    // Replaced in place: pnpm's ordering and quoting survive.
    expect(merged).toContain(
      "allowBuilds:\n  '@deepseek-ai/dsh-subprocess-local': true\n  '@google/genai': false\n  better-sqlite3: true\n",
    )
    expect(merged.match(/^allowBuilds:/gm)).toHaveLength(1)
  })

  it('keeps every boolean the user already wrote, for any package', () => {
    const user = `${GENERATED}\nallowBuilds:\n  sharp: false\n  left-pad: true\n  protobufjs: true # mine\n`
    const merged = mergeBuildPolicy(user)!
    expect(read(merged).allowBuilds).toEqual({
      ...BUILD_POLICY,
      sharp: false,
      'left-pad': true,
      protobufjs: true,
    })
    expect(merged).toContain('protobufjs: true # mine')
  })

  it('adds only what is missing to an existing onlyBuiltDependencies, keeping the user entries', () => {
    const block = mergeBuildPolicy('onlyBuiltDependencies:\n  - sharp\n  - esbuild\n')!
    expect(read(block).onlyBuiltDependencies).toEqual([
      'sharp',
      'esbuild',
      ...BUILT.filter((name) => name !== 'esbuild'),
    ])
    const flow = mergeBuildPolicy('onlyBuiltDependencies: [sharp]\n')!
    expect(read(flow).onlyBuiltDependencies).toEqual(['sharp', ...BUILT])
  })

  it('is idempotent', () => {
    for (const start of [GENERATED, PNPM11_PLACEHOLDERS, '']) {
      const once = mergeBuildPolicy(start)!
      expect(mergeBuildPolicy(once)).toBeUndefined()
    }
  })

  it('leaves unrelated keys and comments where they were', () => {
    const head = '# my workspace\npackages:\n  - .\nallowBuilds:\n  sharp: true\n'
    const tail = '\n# keep me\noverrides:\n  foo: 1.0.0\nnodeLinker: hoisted\n'
    const merged = mergeBuildPolicy(head + tail)!
    expect(merged.startsWith(head)).toBe(true)
    expect(merged).toContain(tail)
    expect(read(merged).allowBuilds).toEqual({ sharp: true, ...BUILD_POLICY })
  })

  it('handles a flow map, the empty one, and one spread over several lines', () => {
    const flow = mergeBuildPolicy(
      "allowBuilds: { sharp: false, esbuild: 'set this to true or false' }\n",
    )!
    expect(read(flow).allowBuilds).toEqual({ ...BUILD_POLICY, sharp: false })
    expect(mergeBuildPolicy(flow)).toBeUndefined()
    expect(read(mergeBuildPolicy('allowBuilds: {}\n')!).allowBuilds).toEqual(BUILD_POLICY)
    const multiline = mergeBuildPolicy('allowBuilds: {\n  sharp: false\n}\n')!
    expect(read(multiline).allowBuilds).toEqual({ ...BUILD_POLICY, sharp: false })
  })

  it('recognises a quoted key instead of writing a duplicate one', () => {
    const merged = mergeBuildPolicy("'allowBuilds':\n  sharp: false\n")!
    expect(read(merged).allowBuilds).toEqual({ ...BUILD_POLICY, sharp: false })
  })

  it('refuses a file that is not valid YAML, naming it, and leaves it alone', () => {
    const dir = tempDir()
    const file = path.join(dir, 'pnpm-workspace.yaml')
    fs.writeFileSync(file, 'allowBuilds:\n  sharp: [unclosed\n', 'utf8')
    expect(() => ensureBuiltDependencies(dir)).toThrow(file)
    expect(fs.readFileSync(file, 'utf8')).toBe('allowBuilds:\n  sharp: [unclosed\n')
  })

  it('writes the profile file once and then leaves it alone', () => {
    const dir = tempDir()
    expect(ensureBuiltDependencies(dir)).toBe(true)
    const file = path.join(dir, 'pnpm-workspace.yaml')
    fs.writeFileSync(file, PNPM11_PLACEHOLDERS, 'utf8')
    expect(ensureBuiltDependencies(dir)).toBe(true)
    const written = fs.readFileSync(file, 'utf8')
    expect(written).not.toContain('set this to true or false')
    expect(ensureBuiltDependencies(dir)).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(written)
  })
})

describe('ERR_PNPM_IGNORED_BUILDS', () => {
  const OUTPUT =
    'Packages: +251\n[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: ' +
    '@deepseek-ai/dsh-subprocess-local@0.1.2-rc.1, sharp@0.33.5, esbuild@0.18.20, esbuild@0.25.12\n\n' +
    'Run "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.\n'

  it('names each refused package once, without its version', () => {
    expect(ignoredBuilds(OUTPUT)).toEqual(['@deepseek-ai/dsh-subprocess-local', 'sharp', 'esbuild'])
    expect(ignoredBuilds('ERR_PNPM_FETCH_404 nothing here')).toEqual([])
  })

  it('tells the user where to approve them', () => {
    const profile = path.join('home', 'profiles', 'moumantai')
    const hint = ignoredBuildsHint(OUTPUT, profile)!
    expect(hint).toContain('@deepseek-ai/dsh-subprocess-local, sharp, esbuild')
    expect(hint).toContain(path.join(profile, 'pnpm-workspace.yaml'))
    expect(hint).toContain('allowBuilds')
    expect(ignoredBuildsHint('exit 1', profile)).toBeUndefined()
  })
})

describe('dshBinPath', () => {
  it('resolves the launcher this checkout runs', () => {
    const bin = dshBinPath()
    expect(bin.replace(/\\/g, '/')).toMatch(/@deepseek-ai\/dsh\/lib\/bin\.js$/)
    expect(fs.existsSync(bin)).toBe(true)
  })

  it('prefers an explicit override that exists', () => {
    const dir = tempDir()
    const fake = path.join(dir, 'bin.js')
    fs.writeFileSync(fake, '', 'utf8')
    expect(dshBinPath(fake)).toBe(fake)
    // A non-existent override falls back rather than failing the install path.
    expect(dshBinPath(path.join(dir, 'nope.js'))).not.toBe(path.join(dir, 'nope.js'))
  })

  it('has a typed failure', () => {
    expect(new DshBinNotFoundError().code).toBe('DSH_BIN_NOT_FOUND')
  })
})
