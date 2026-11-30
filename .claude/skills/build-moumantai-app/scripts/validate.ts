#!/usr/bin/env node
/**
 * Phase-gate validator for a mini app under apps/<id>/.
 *
 * Run via:
 *   npx tsx .claude/skills/build-moumantai-app/scripts/validate.ts apps/<id> [--tsc]
 *
 * A cheap static pre-flight for the checks the real installer
 * (`packages/runtime/src/install/{manifest,validate}.ts`) performs at
 * `moumantai app install` time — so an author finds them before a host does.
 * It is NOT authoritative: the installer is.
 *
 * Checks:
 *   - Required files present (package.json, index.ts, schema.ts, drizzle/*.sql,
 *     >=1 tool, >=1 face); design.md is warned about, not required.
 *   - `package.json#moumantai` has every required field, `id` is kebab-case,
 *     `sdk` is declared, and `capabilities` names only real capabilities.
 *   - EVERY face ships both a `.compact.ts` and an `.expanded.ts` variant, and
 *     BOTH are imported and listed in `faces: [...]`. A v2 artifact is one
 *     bundle: nothing is discovered on disk and nothing auto-loads.
 *   - Imports come from the allowed roots; relative imports carry `.ts`. This one
 *     is a SKILL convention, not an installer check: what really constrains an
 *     app's imports is `apps/tsconfig.json`'s `paths` plus esbuild's
 *     `packages: 'external'`, so a stray import fails the build or resolves at
 *     runtime rather than being refused at install.
 *   - `scaffold(...)`'s root component id is literally "root".
 *   - No tool name uses the reserved `view_` prefix, and every `invokeTool`
 *     action names a tool declared `ui: 'direct'`.
 *   - Every absolute `pathRef('/a/b')` in a face has its top-level key produced
 *     by the sibling `<face>.resolve.ts` (best-effort static scan).
 *   - With `--tsc`: `tsc --noEmit -p apps/tsconfig.json`, reporting only the
 *     lines that touch this app.
 *
 * Exits 0 on pass, 1 on any violation. Prints a short, grouped report.
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'fs'
import { join, resolve, relative, basename } from 'path'
import { spawnSync } from 'child_process'

interface Finding {
  level: 'error' | 'warn'
  where: string
  msg: string
}

const findings: Finding[] = []

function err(where: string, msg: string) {
  findings.push({ level: 'error', where, msg })
}
function warn(where: string, msg: string) {
  findings.push({ level: 'warn', where, msg })
}

/** Mirrors `APP_CAPABILITIES` in `packages/app-sdk/src/define-app.ts`. */
const CAPABILITIES = ['http', 'assets', 'credentials', 'notifications', 'background']

/** Mirrors `APP_ID_RE` in `packages/runtime/src/install/manifest.ts`. */
const APP_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** Mirrors `VIEW_TOOL_PREFIX` in `packages/runtime/src/install/validate.ts`. */
const VIEW_TOOL_PREFIX = 'view_'

const IMPORT_WHITELIST_PREFIXES = [
  '@moumantai/app',
  // Enums that live on the wire (`BodyKind`, `SizeClass`, `ComponentDef`) come
  // from the generated protocol bindings; `apps/scoreboard` does this.
  '@moumantai/protocol',
  'drizzle-orm',
  'zod',
]

function isWhitelistedImport(spec: string): boolean {
  if (spec.startsWith('./') || spec.startsWith('../')) return true
  // Node builtins, `node:`-prefixed only — a bare `crypto` / `fs` specifier
  // resolves differently under a bundler and is not what an app should write.
  if (spec.startsWith('node:')) return true
  for (const p of IMPORT_WHITELIST_PREFIXES) {
    if (spec === p || spec.startsWith(p + '/')) return true
  }
  return false
}

function listFiles(dir: string, recurse = false): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      if (recurse) out.push(...listFiles(full, true))
      continue
    }
    out.push(full)
  }
  return out
}

function checkRequiredFiles(appDir: string): void {
  for (const f of ['package.json', 'index.ts', 'schema.ts']) {
    if (!existsSync(join(appDir, f))) err(f, 'required file missing')
  }
  // design.md is the skill's Phase-1 gate, not something the host reads — the
  // shipped example apps predate it, so its absence is a warning.
  if (!existsSync(join(appDir, 'design.md'))) {
    warn(
      'design.md',
      'no design doc (Phase-1 gate); expected for a new app, fine for an existing one',
    )
  }
  if (existsSync(join(appDir, 'manifest.ts'))) {
    err('manifest.ts', 'v1 leftover — the manifest is `package.json#moumantai`; delete this file')
  }

  const sqls = listFiles(join(appDir, 'drizzle')).filter((f) => f.endsWith('.sql'))
  if (sqls.length === 0) {
    err(
      'drizzle/*.sql',
      `no migration SQL committed — run \`npx moumantai app migrate-gen ${basename(appDir)}\` and commit the output`,
    )
  }

  if (listFiles(join(appDir, 'tools')).filter((f) => f.endsWith('.ts')).length === 0) {
    err('tools/', 'at least one tool .ts required')
  }
  if (collectFaceFiles(join(appDir, 'faces')).length === 0) {
    err('faces/', 'at least one face .ts required (faces/<id>/<id>.compact.ts)')
  }
}

function checkManifest(appDir: string): void {
  const file = join(appDir, 'package.json')
  if (!existsSync(file)) return
  let pkg: Record<string, unknown>
  try {
    pkg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  } catch (e) {
    err('package.json', `unparsable (${String(e)})`)
    return
  }
  if (pkg.type !== 'module') err('package.json', '"type": "module" is required')
  const m = pkg.moumantai as Record<string, unknown> | undefined
  if (!m) {
    err('package.json#moumantai', 'missing — this is the whole authored manifest')
    return
  }
  for (const key of ['id', 'displayName', 'description', 'icon', 'color', 'entry', 'sdk']) {
    if (typeof m[key] !== 'string' || m[key] === '') {
      err('package.json#moumantai', `${key} is required`)
    }
  }
  if (typeof m.id === 'string') {
    if (!APP_ID_RE.test(m.id)) err('package.json#moumantai', `id "${m.id}" must be kebab-case`)
    if (m.id !== basename(appDir)) {
      warn('package.json#moumantai', `id "${String(m.id)}" != directory name "${basename(appDir)}"`)
    }
    if (m.id === 'home') err('package.json#moumantai', 'id "home" is reserved')
  }
  if (
    typeof m.icon === 'string' &&
    (m.icon.includes('/') || /[\u{1F300}-\u{1FAFF}]/u.test(m.icon))
  ) {
    err('package.json#moumantai', 'icon must be a Material Symbols name, not a path or emoji')
  }
  if (m.capabilities !== undefined) {
    if (!Array.isArray(m.capabilities)) {
      err('package.json#moumantai', 'capabilities must be an array')
    } else {
      for (const c of m.capabilities) {
        if (!CAPABILITIES.includes(String(c))) {
          err('package.json#moumantai', `unknown capability "${String(c)}"`)
        }
      }
      if (m.capabilities.length > 0) {
        warn(
          'package.json#moumantai',
          `requests ${m.capabilities.join(', ')} — the app installs as "staged" until \`moumantai app approve ${String(m.id)}\``,
        )
      }
    }
  }
  const deps = (pkg.dependencies ?? {}) as Record<string, string>
  if (!deps['@moumantai/app']) err('package.json', '@moumantai/app must be a dependency')
  if (typeof m.entry === 'string' && !existsSync(join(appDir, m.entry))) {
    err('package.json#moumantai', `entry "${String(m.entry)}" does not exist`)
  }
}

/** Every face `.ts` under faces/, one level deep. */
function collectFaceFiles(
  facesDir: string,
): { absPath: string; relPath: string; fileName: string }[] {
  const out: { absPath: string; relPath: string; fileName: string }[] = []
  if (!existsSync(facesDir)) return out
  for (const entry of readdirSync(facesDir)) {
    const full = join(facesDir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      for (const sub of readdirSync(full)) {
        if (!sub.endsWith('.ts')) continue
        out.push({ absPath: join(full, sub), relPath: `${entry}/${sub}`, fileName: sub })
      }
    } else if (st.isFile() && entry.endsWith('.ts')) {
      out.push({ absPath: full, relPath: entry, fileName: entry })
    }
  }
  return out
}

interface FaceRecord {
  compact?: { fileName: string; relPath: string; absPath: string }
  expanded?: { fileName: string; relPath: string; absPath: string }
  bare?: { fileName: string; relPath: string; absPath: string }
}

function checkFaceVariants(appDir: string): Map<string, FaceRecord> {
  const faces = new Map<string, FaceRecord>()
  const facesDir = join(appDir, 'faces')
  if (!existsSync(facesDir)) return faces

  for (const fe of collectFaceFiles(facesDir)) {
    if (fe.fileName.endsWith('.resolve.ts') || fe.fileName.endsWith('.parts.ts')) continue
    const base = fe.fileName.slice(0, -3)
    const rec = (id: string) => faces.get(id) ?? {}
    if (base.endsWith('.compact')) {
      const id = base.slice(0, -'.compact'.length)
      faces.set(id, { ...rec(id), compact: fe })
    } else if (base.endsWith('.expanded')) {
      const id = base.slice(0, -'.expanded'.length)
      faces.set(id, { ...rec(id), expanded: fe })
    } else {
      faces.set(base, { ...rec(base), bare: fe })
    }
  }

  const indexPath = join(appDir, 'index.ts')
  const indexSrc = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : ''
  const facesArrayMatch = indexSrc.match(/faces\s*:\s*\[([\s\S]*?)\]/)
  const facesArraySrc = facesArrayMatch ? facesArrayMatch[1]! : ''

  for (const [faceId, rec] of faces.entries()) {
    if (rec.bare) {
      err(
        `faces/${rec.bare.relPath}`,
        'v1 layout — a face variant is explicit: rename to `<id>.compact.ts` or `<id>.expanded.ts`',
      )
    }
    // BOTH variants are required, and BOTH must be registered. This is the
    // inverse of the v1 rule ("register the default only; variants auto-load"),
    // which no longer holds: `spec.faces` is the complete registry.
    if (!rec.compact) {
      err(
        `faces/${faceId}`,
        `no \`${faceId}.compact.ts\` — watch and small panels will fall back to the expanded layout`,
      )
    }
    if (!rec.expanded) {
      err(
        `faces/${faceId}`,
        `no \`${faceId}.expanded.ts\` — phone and PWA will fall back to the compact layout`,
      )
    }

    for (const variant of ['compact', 'expanded'] as const) {
      const f = rec[variant]
      if (!f || indexSrc === '') continue
      const moduleBase = f.fileName.replace(/\.ts$/, '').replace(/\./g, '\\.')
      const importRe = new RegExp(
        `import\\s+(\\w+)\\s+from\\s+['"]\\./faces/(?:[^'"]+/)?${moduleBase}\\.ts['"]`,
      )
      const importMatch = indexSrc.match(importRe)
      if (!importMatch) {
        // Give the .js case its own message: it is the single most common
        // carry-over mistake from v1.
        const jsRe = new RegExp(
          `import\\s+\\w+\\s+from\\s+['"]\\./faces/(?:[^'"]+/)?${moduleBase}\\.js['"]`,
        )
        err(
          'index.ts',
          jsRe.test(indexSrc)
            ? `"faces/${f.relPath}" is imported with a .js extension — app sources import each other with .ts`
            : `${variant} face "faces/${f.relPath}" is not imported`,
        )
        continue
      }
      const name = importMatch[1]!
      if (!new RegExp(`\\b${name}\\b`).test(facesArraySrc)) {
        err(
          'index.ts',
          `${variant} face "${faceId}" is imported as \`${name}\` but is not in the \`faces: [...]\` array — every size variant must be registered`,
        )
      }
    }
  }
  return faces
}

const IMPORT_RE = /^\s*import\s+(?:(?:type\s+)?(?:[\w*{},\s]+)\s+from\s+)?['"]([^'"]+)['"]/gm

function appTsFiles(appDir: string): string[] {
  return [
    join(appDir, 'index.ts'),
    join(appDir, 'schema.ts'),
    ...listFiles(join(appDir, 'tools')).filter((f) => f.endsWith('.ts')),
    ...listFiles(join(appDir, 'refresh-tasks')).filter((f) => f.endsWith('.ts')),
    ...collectFaceFiles(join(appDir, 'faces')).map((f) => f.absPath),
  ].filter(existsSync)
}

function checkImports(appDir: string): void {
  for (const file of appTsFiles(appDir)) {
    const src = readFileSync(file, 'utf8')
    const rel = relative(appDir, file)
    IMPORT_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = IMPORT_RE.exec(src)) !== null) {
      const spec = m[1]!
      if (spec === 'moumantai' || spec.startsWith('moumantai/')) {
        err(rel, `v1 import "${spec}" — the SDK is "@moumantai/app" and "@moumantai/app/ui"`)
        continue
      }
      if (!isWhitelistedImport(spec)) {
        err(rel, `non-whitelisted import: "${spec}"`)
        continue
      }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        if (!spec.endsWith('.ts')) {
          err(rel, `relative import must carry the .ts extension: "${spec}"`)
        }
      }
    }
  }
}

function checkToolsAndActions(appDir: string): void {
  const directTools = new Set<string>()
  const allTools = new Set<string>()
  for (const file of listFiles(join(appDir, 'tools')).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(file, 'utf8')
    const rel = relative(appDir, file)
    const nameMatch = src.match(/name\s*:\s*['"]([a-z0-9_]+)['"]/)
    if (!nameMatch) {
      warn(rel, 'could not read the tool name statically; skipping its action checks')
      continue
    }
    const name = nameMatch[1]!
    allTools.add(name)
    if (name.startsWith(VIEW_TOOL_PREFIX)) {
      err(
        rel,
        `tool "${name}" uses the reserved "${VIEW_TOOL_PREFIX}" prefix — the framework mints view_<faceId> itself`,
      )
    }
    if (!/input\s*:/.test(src)) {
      err(rel, 'no `input:` — v2 tool inputs are a zod schema, not a `parameters` bag')
    }
    if (/parameters\s*:\s*\{/.test(src)) {
      err(rel, 'v1 `parameters: { … }` vocabulary — use `input: z.object({ … })`')
    }
    if (/ui\s*:\s*['"]direct['"]/.test(src)) directTools.add(name)
  }

  const ACTION_RE = /invokeTool\(\s*['"]([a-z0-9_]+)['"]/g
  for (const fe of collectFaceFiles(join(appDir, 'faces'))) {
    const src = readFileSync(fe.absPath, 'utf8')
    ACTION_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = ACTION_RE.exec(src)) !== null) {
      const tool = m[1]!
      // The framework mints `view_<faceId>` on the agent's own layer, so an
      // action may name one even though no file in tools/ declares it. The
      // installer skips these too (`install/validate.ts`).
      if (tool.startsWith(VIEW_TOOL_PREFIX)) continue
      if (!allTools.has(tool)) {
        err(`faces/${fe.relPath}`, `invokeTool("${tool}") names no tool in tools/`)
      } else if (!directTools.has(tool)) {
        err(
          `faces/${fe.relPath}`,
          `invokeTool("${tool}") names a tool that is not \`ui: 'direct'\` — the installer refuses this`,
        )
      }
    }
    if (/escalationPrompt/.test(src)) {
      err(`faces/${fe.relPath}`, 'v1 `escalationPrompt` — the option is `askAgent`')
    }
    if (/\bprogress\(/.test(src)) {
      err(
        `faces/${fe.relPath}`,
        'there is no `progress` builder — use `progressRing` or `progressBar`',
      )
    }
  }
}

function checkRootComponentId(appDir: string): void {
  for (const fe of collectFaceFiles(join(appDir, 'faces'))) {
    if (fe.fileName.endsWith('.resolve.ts') || fe.fileName.endsWith('.parts.ts')) continue
    const src = readFileSync(fe.absPath, 'utf8')
    if (/scaffold\(/.test(src) && !/scaffold\(\s*['"]root['"]/.test(src)) {
      err(`faces/${fe.relPath}`, 'scaffold(...) root component id must be literally "root"')
    }
  }
}

const PATHREF_RE = /pathRef\(\s*['"]([^'"]+)['"]\s*\)/g

/**
 * Drop line and block comments so a scan sees code only.
 *
 * Without this, the commented-out examples the scaffolder leaves behind — and
 * this skill's own docblocks, which spell `pathRef` out to explain it — are
 * reported as resolver drift in a skeleton the author has not filled in yet.
 * Naive on purpose: a `//` inside a string literal is not worth a tokenizer
 * here, and the only cost of over-stripping is a check that says less.
 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/**
 * Best-effort resolver-contract check: the top-level key of every absolute
 * `pathRef` path should appear as a property name in the face's own
 * `<face>.resolve.ts`. Catches the "/summary" vs "/summary_display" rename,
 * which renders blank with no error at runtime.
 */
function checkResolverContract(appDir: string, faces: Map<string, FaceRecord>): void {
  for (const [faceId, rec] of faces.entries()) {
    const resolvePath = rec.compact
      ? join(appDir, 'faces', rec.compact.relPath.replace(/[^/]+$/, `${faceId}.resolve.ts`))
      : undefined
    if (!resolvePath || !existsSync(resolvePath)) continue
    const resolveSrc = readFileSync(resolvePath, 'utf8')

    const sources = [rec.compact, rec.expanded]
      .filter((f): f is NonNullable<typeof f> => f !== undefined)
      .map((f) => f.absPath)
    const partsPath = join(appDir, 'faces', faceId, `${faceId}.parts.ts`)
    if (existsSync(partsPath)) sources.push(partsPath)

    const seen = new Map<string, string[]>()
    for (const abs of sources) {
      const src = stripComments(readFileSync(abs, 'utf8'))
      PATHREF_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = PATHREF_RE.exec(src)) !== null) {
        const p = m[1]!
        if (!p.startsWith('/')) continue
        // `/$params/<key>` reads view-state, not resolver output.
        if (p.startsWith('/$params/') || p.startsWith('/$form/')) continue
        const list = seen.get(p) ?? []
        list.push(relative(appDir, abs))
        seen.set(p, list)
      }
    }

    for (const [p, locs] of seen.entries()) {
      const topKey = p.split('/').filter(Boolean)[0]!
      const esc = topKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // Accept `status: { … }` and the object shorthand `status,` alike — the
      // latter is how a resolver returns a locally-built group.
      const re = new RegExp(`['"]?\\b${esc}\\b['"]?\\s*[:,}]`)
      if (!re.test(resolveSrc)) {
        err(
          locs.join(', '),
          `pathRef("${p}") — key "${topKey}" is not produced by ${faceId}.resolve.ts. Resolver contract drift?`,
        )
      }
    }
  }
}

function runTsc(appDir: string, repoRoot: string): void {
  const tsconfig = join(repoRoot, 'apps', 'tsconfig.json')
  if (!existsSync(tsconfig)) {
    warn('tsc', 'apps/tsconfig.json not found; skipping type-check')
    return
  }
  const proc = spawnSync('npx', ['tsc', '--noEmit', '-p', tsconfig], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  })
  if (proc.status !== 0) {
    const out = (proc.stdout || '') + (proc.stderr || '')
    const appId = basename(appDir)
    const appLines = out
      .split('\n')
      .filter((line) => line.includes(`apps/${appId}/`) || line.includes(`apps\\${appId}\\`))
    if (appLines.length > 0) {
      err(
        'tsc',
        `type-check failed for apps/${appId}:\n    ` + appLines.slice(0, 10).join('\n    '),
      )
    } else {
      warn(
        'tsc',
        `\`task apps:typecheck\` failed but no error touches apps/${appId}; probably another app:\n    ` +
          out.split('\n').slice(0, 5).join('\n    '),
      )
    }
  }
}

// ---------------------------------------------------------------------------

function main() {
  const argv = process.argv.slice(2)
  const doTsc = argv.includes('--tsc')
  const targetArg = argv.find((a) => !a.startsWith('--'))
  if (!targetArg) {
    console.error('usage: validate.ts <apps/<id>> [--tsc]')
    process.exit(2)
  }
  const appDir = resolve(targetArg)
  if (!existsSync(appDir)) {
    console.error(`not found: ${appDir}`)
    process.exit(2)
  }

  // repoRoot: walk up from appDir until we find a dir containing .git or CLAUDE.md
  let repoRoot = appDir
  while (repoRoot !== '/' && repoRoot.length > 3) {
    if (existsSync(join(repoRoot, 'CLAUDE.md')) || existsSync(join(repoRoot, '.git'))) break
    const parent = resolve(repoRoot, '..')
    if (parent === repoRoot) break
    repoRoot = parent
  }

  checkRequiredFiles(appDir)
  checkManifest(appDir)
  const faces = checkFaceVariants(appDir)
  checkImports(appDir)
  checkToolsAndActions(appDir)
  checkRootComponentId(appDir)
  checkResolverContract(appDir, faces)
  if (doTsc) runTsc(appDir, repoRoot)

  const errors = findings.filter((f) => f.level === 'error')
  const warnings = findings.filter((f) => f.level === 'warn')

  if (errors.length === 0 && warnings.length === 0) {
    console.log(`OK: ${relative(repoRoot, appDir)} passes all skill validator checks.`)
    console.log('The installer is authoritative — `moumantai app link` is the real gate.')
    process.exit(0)
  }

  if (errors.length > 0) {
    console.log(`\nErrors (${errors.length}):`)
    for (const f of errors) console.log(`  [${f.where}] ${f.msg}`)
  }
  if (warnings.length > 0) {
    console.log(`\nWarnings (${warnings.length}):`)
    for (const f of warnings) console.log(`  [${f.where}] ${f.msg}`)
  }
  process.exit(errors.length > 0 ? 1 : 0)
}

main()
