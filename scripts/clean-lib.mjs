/**
 * Remove build output, totally.
 *
 * `tsc -b --clean` is not enough, and the difference matters. It deletes the
 * files listed in the project's `.tsbuildinfo` — so an output whose source was
 * deleted is already unreachable from the build info by the time anyone cleans,
 * and survives every `--clean` from then on. Measured on this repo: after
 * `src/voice/` moved to `@moumantai/voice`, `npm run clean && npm run build`
 * left all twenty `lib/voice/*` files in place, and `npm pack` shipped them.
 *
 * This removes the whole `outDir` and the build-info file instead, which is
 * the only statement that stays true regardless of what the build info
 * remembers. `scripts/check-pack-contents.mjs` is the gate that notices when
 * something skips it.
 *
 * Usage:
 *   node scripts/clean-lib.mjs           # every project in the root solutions
 *   node scripts/clean-lib.mjs <dir> …   # only those project directories
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

const ROOT = process.cwd()

/** `JSON.parse` for a tsconfig: line comments and trailing commas are legal there. */
function parseJsonc(text) {
  return JSON.parse(
    text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:"'\\])\/\/.*$/gm, '$1')
      .replace(/,(\s*[}\]])/g, '$1'),
  )
}

/** Every project directory referenced by a solution tsconfig, transitively. */
function projectDirs(solutions) {
  const seen = new Set()
  const visit = (configPath) => {
    if (!existsSync(configPath) || seen.has(configPath)) return
    seen.add(configPath)
    const config = parseJsonc(readFileSync(configPath, 'utf8'))
    for (const ref of config.references ?? []) {
      const target = resolve(dirname(configPath), ref.path)
      visit(existsSync(target) && target.endsWith('.json') ? target : join(target, 'tsconfig.json'))
    }
  }
  for (const solution of solutions) visit(resolve(ROOT, solution))
  return [...seen]
}

/** The output paths a project owns: its `outDir` and its build-info file. */
function outputsOf(configPath) {
  const config = parseJsonc(readFileSync(configPath, 'utf8'))
  const dir = dirname(configPath)
  const options = config.compilerOptions ?? {}
  const paths = []
  if (options.outDir) paths.push(resolve(dir, options.outDir))
  paths.push(
    options.tsBuildInfoFile
      ? resolve(dir, options.tsBuildInfoFile)
      : resolve(dir, 'tsconfig.tsbuildinfo'),
  )
  return paths
}

const args = process.argv.slice(2)
const configs = args.length
  ? args.map((a) => join(isAbsolute(a) ? a : resolve(ROOT, a), 'tsconfig.json'))
  : projectDirs(['tsconfig.json', 'tsconfig.tests.json'])

// The solution files themselves have no `outDir`, but `tsconfig.tests.json`
// does name a build-info path, so include them in the sweep.
const solutionConfigs = args.length ? [] : ['tsconfig.json', 'tsconfig.tests.json']

const removed = []
for (const configPath of [...configs, ...solutionConfigs.map((s) => resolve(ROOT, s))]) {
  if (!existsSync(configPath)) {
    console.error(`clean-lib: no tsconfig at ${configPath}`)
    process.exit(1)
  }
  for (const target of outputsOf(configPath)) {
    if (!existsSync(target)) continue
    rmSync(target, { recursive: true, force: true })
    removed.push(
      target
        .slice(ROOT.length + 1)
        .split('\\')
        .join('/'),
    )
  }
}

console.log(
  removed.length ? `clean-lib removed ${removed.join(', ')}` : 'clean-lib: nothing to remove',
)
