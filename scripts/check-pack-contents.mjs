/**
 * Tarball-contents gate.
 *
 * Every publishable workspace is packed with `npm pack --dry-run` and the file
 * list is checked against what a Moumantai package is supposed to ship. Three
 * failures this catches, all of which shipped at least once:
 *
 *   1. **Source in the tarball.** `files: ["lib"]` is the only thing standing
 *      between `src/`, `tests/` and the registry. A `files` entry deleted by
 *      accident publishes the whole working tree.
 *   2. **Build info in the tarball.** `shared/protocol` has `rootDir: "."`, so
 *      TypeScript's default `tsconfig.tsbuildinfo` path lands INSIDE `outDir`
 *      and `files: ["lib"]` swallows it. `tsBuildInfoFile` moves it out; this
 *      gate is what notices when a new project makes the same mistake.
 *   3. **Stale output in the tarball.** `tsc -b` never deletes the output of a
 *      source file that no longer exists. When `src/voice/` moved out of
 *      `@moumantai/device-server`, `lib/voice/*.js` stayed on disk and would
 *      have been published as part of the package. So every emitted file in the
 *      tarball has to point back at a source that still exists — which is a
 *      stronger statement than "the build was fresh", and does not depend on
 *      the order the gates were run in.
 *
 * `--ignore-scripts` is deliberate: each package's `prepack` is
 * `clean && build`, and running it once per package would rebuild the shared
 * reference graph ten times. Run `npm run clean && npm run build` once before
 * this gate instead; rule 3 above is what proves that was enough.
 *
 * Dependency-free Node. Exit 1 with one `<package>  <rule>  <detail>` line per
 * violation.
 *
 * Usage: `node scripts/check-pack-contents.mjs`
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, posix } from 'node:path'

const ROOT = process.cwd()

/** Paths that must never appear in a tarball, as `[label, test]`. */
const FORBIDDEN = [
  ['source', (p) => p === 'src' || p.startsWith('src/')],
  ['tests', (p) => p === 'tests' || p.startsWith('tests/')],
  ['tsconfig', (p) => /(^|\/)tsconfig[^/]*\.json$/.test(p)],
  ['build-info', (p) => p.endsWith('.tsbuildinfo')],
]

/** Files a package may ship that are not compiler output. */
const NON_EMITTED = new Set([
  'package.json',
  'LICENSE',
  'NOTICE',
  'README.md',
  'cordis.patch.yml',
  'agent-realm.cordis.yml',
  'icon.svg',
])

/** `JSON.parse` for a tsconfig: line comments and trailing commas are legal there. */
function parseJsonc(text) {
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"'\\])\/\/.*$/gm, '$1')
    .replace(/,(\s*[}\]])/g, '$1')
  return JSON.parse(stripped)
}

/** Every workspace directory named by the root `workspaces` globs. */
function workspaceDirs() {
  const root = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const dirs = []
  for (const pattern of root.workspaces ?? []) {
    if (pattern.endsWith('/*')) {
      const parent = pattern.slice(0, -2)
      for (const name of readdirSync(join(ROOT, parent))) {
        if (existsSync(join(ROOT, parent, name, 'package.json'))) dirs.push(`${parent}/${name}`)
      }
    } else if (existsSync(join(ROOT, pattern, 'package.json'))) {
      dirs.push(pattern)
    }
  }
  return dirs.sort()
}

/**
 * The tarball's file list, as posix paths relative to the package root.
 *
 * `shell: true` is not optional on Windows: `npm` is `npm.cmd`, and since
 * Node 18.20 spawning a batch file without a shell is an `EINVAL` by design.
 * None of the arguments contain a space, so there is nothing for the shell to
 * re-split.
 */
function packedFiles(dir) {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: join(ROOT, dir),
    encoding: 'utf8',
    shell: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return JSON.parse(out)[0].files.map((f) => f.path.split('\\').join('/'))
}

/**
 * The source file an emitted path came from, or `null` when the mapping does
 * not apply (a non-emitted extra, or a project without `rootDir`/`outDir`).
 */
function sourceOf(dir, packed, tsconfig) {
  const outDir = tsconfig?.compilerOptions?.outDir
  const rootDir = tsconfig?.compilerOptions?.rootDir
  if (!outDir || rootDir === undefined) return null
  const prefix = `${posix.normalize(outDir)}/`
  if (!packed.startsWith(prefix)) return null
  const rel = packed.slice(prefix.length)
  const base = rel
    .replace(/\.d\.ts\.map$/, '')
    .replace(/\.js\.map$/, '')
    .replace(/\.d\.ts$/, '')
    .replace(/\.js$/, '')
  if (base === rel) return null // not an emitted artefact (e.g. a copied asset)
  const from = posix.join(rootDir === '.' ? '' : rootDir, base)
  for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
    if (existsSync(join(ROOT, dir, `${from}${ext}`))) return `${from}${ext}`
  }
  return { missing: `${from}.ts` }
}

const violations = []
let checked = 0

for (const dir of workspaceDirs()) {
  const manifest = JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'))
  if (manifest.private === true) continue
  checked += 1
  const name = manifest.name
  const tsconfigPath = join(ROOT, dir, 'tsconfig.json')
  const tsconfig = existsSync(tsconfigPath) ? parseJsonc(readFileSync(tsconfigPath, 'utf8')) : null

  let files
  try {
    files = packedFiles(dir)
  } catch (error) {
    violations.push({ name, rule: 'pack-failed', detail: String(error).slice(0, 400) })
    continue
  }

  for (const packed of files) {
    for (const [label, test] of FORBIDDEN) {
      if (test(packed)) violations.push({ name, rule: 'forbidden', detail: `${label}: ${packed}` })
    }
  }

  if (!files.some((p) => p.startsWith('lib/'))) {
    violations.push({ name, rule: 'no-lib', detail: 'tarball ships no lib/ output' })
  }
  if (!files.includes('LICENSE')) {
    violations.push({ name, rule: 'no-license', detail: 'tarball ships no LICENSE' })
  }

  for (const packed of files) {
    if (NON_EMITTED.has(packed)) continue
    const source = sourceOf(dir, packed, tsconfig)
    if (source && typeof source === 'object') {
      violations.push({
        name,
        rule: 'stale-output',
        detail: `${packed} has no source (${source.missing}); run \`npm run clean && npm run build\``,
      })
    }
  }
}

if (violations.length) {
  violations.sort((a, b) => a.name.localeCompare(b.name) || a.rule.localeCompare(b.rule))
  for (const v of violations) console.error(`${v.name}  ${v.rule}  ${v.detail}`)
  console.error(
    `\n${violations.length} tarball violation(s) across ${checked} publishable package(s)`,
  )
  process.exit(1)
}

console.log(`pack contents ok (${checked} publishable packages)`)
