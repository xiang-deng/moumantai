/**
 * Package-boundary gate.
 *
 * Enforces Moumantai's two-planes + shell layering (mini-app plane, agent
 * plane, device shell, author SDK) and the `ctx.get('<key>')` Cordis policy.
 *
 * Rules
 *   sdk-no-host          `packages/app-sdk` and `packages/app-tools` are the author-facing
 *                        SDK: no DSH, no agent plane, no mini-app plane, no shell.
 *   runtime-no-agent     `packages/runtime` (mini-app plane) never depends on
 *                        `@moumantai/dsh` (agent plane), `@moumantai/device-server` (shell)
 *                        or `@moumantai/drafts` (the dev-only drafts plane).
 *   runtime-dsh-value    `packages/runtime/src` may take a VALUE dependency on only the
 *                        `@deepseek-ai/*` packages listed in DSH_VALUE_ALLOWED below:
 *                        cordis, cordis-plugin-*, dsh-storage-domain, dsh-credentials,
 *                        dsh-atomic-write, dsh-util-values, dsh-tools, schemastery. Scoped to `src/`
 *                        because it is a statement about the SHIPPED package:
 *                        its tests mount the real DSH storage stack on a bare
 *                        `Context` to get a genuine plane, which is the point of
 *                        "prefer a real Cordis Context over mocks". The layering
 *                        rules that are about coupling rather than dependency
 *                        weight (`runtime-no-agent`) still cover the tests.
 *   voice-is-a-leaf      `packages/voice` is a pipeline, not a plane: no DSH, no
 *                        agent plane, no mini-app plane, no shell.
 *   dsh-no-shell         `packages/dsh` (agent plane) never depends on the shell or on drafts.
 *   drafts-no-shell      `packages/drafts` never depends on the shell: the shell takes the
 *                        drafts row when it is mounted, never the other way round.
 *   shell-drafts-type    `packages/device-server/src` takes `@moumantai/drafts` as types
 *                        only — it is a devDependency there, so a value import would be a
 *                        production dependency the manifest does not declare. Scoped to
 *                        `src/` for the same reason as `runtime-dsh-value`: the shell's
 *                        tests boot a dev host and legitimately use drafts' values.
 *   clients-no-host      `clients/**` never depend on DSH or on any host package.
 *   no-cross-tree        no package imports from `clients/`, `apps/`, or `server/`.
 *   tests-no-apps        `packages/**` tests never import from `apps/`.
 *   ctx-get              every `ctx.get('<key>')` in package SOURCE must be in
 *                        CTX_GET_ALLOWLIST below (tests may probe for absence).
 *   view-prefix          `view_` is reserved for the framework's face-tool synthesizer.
 *
 * Type-only imports (`import type … from`, `import { type X } from`, `export type … from`)
 * are exempt from the layering rules — a type edge costs nothing at runtime and the
 * declaration-merge idiom (plan §1.4) depends on it. They are NOT exempt from
 * `no-cross-tree` / `tests-no-apps`: importing from `apps/` couples the framework to a
 * plugin at any level (root `CLAUDE.md`, "Tests must not import from `apps/`").
 *
 * Dependency-free Node. Exit 1 with one `file:line  rule  detail` line per violation.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, dirname, sep } from 'node:path'

const ROOT = process.cwd()

// ---------------------------------------------------------------------------
// `ctx.get('<key>')` allowlist — (file, key) pairs the gate tolerates.
//
// `ctx.get` is an untracked back-edge: the reader loads whether or not the
// service exists, so Cordis cannot order or restart it. A new `ctx.get` needs
// either a `static inject` (hard dependency), an inverted registration (the
// provider publishes itself from its own `ctx.effect` — this is how the last
// entry, `mmtDelegation`, was retired), a typed `moumantai/*` event, or a line
// here with the reason it cannot be any of those.
//
// The list is EMPTY, and that is the point: it is now a tripwire rather than a
// budget.
// ---------------------------------------------------------------------------
const CTX_GET_ALLOWLIST = []

/**
 * The one module allowed to mint `view_`-prefixed tool names. It lives in the
 * agent plane: a `view_<faceId>` tool is a `ToolDefinition` for the model, built
 * from a face spec the mini-app plane owns.
 */
const VIEW_TOOL_SYNTHESIZER = 'packages/dsh/src/synthesize/index.ts'

// ---------------------------------------------------------------------------
// File walk
// ---------------------------------------------------------------------------
const SKIP_DIRS = new Set(['node_modules', 'dist', 'lib', 'build', '.next', 'coverage', '.git'])
const SOURCE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/

function walk(dir, acc = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return acc
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue
    const p = join(dir, name)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) walk(p, acc)
    else if (SOURCE_RE.test(name)) acc.push(p)
  }
  return acc
}

// ---------------------------------------------------------------------------
// Import parsing
// ---------------------------------------------------------------------------

/**
 * True when an import/export clause contributes nothing at runtime:
 *   `import type X from`, `import type { X } from`, `import type {} from`,
 *   `export type { X } from`, and a braced clause whose every binding is
 *   `type`-prefixed (`import { type A, type B } from`).
 */
function isTypeOnlyClause(clause) {
  const c = clause.trim()
  if (/^type\b/.test(c)) return true
  const braced = /^\{([\s\S]*)\}$/.exec(c)
  if (!braced) return false
  const body = braced[1].trim()
  if (body === '') return false // `import {} from 'x'` still runs the module
  return body
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .every((s) => /^type\s/.test(s))
}

/** Every module specifier a file references, with line number and type-only flag. */
function importsOf(src) {
  const out = []
  const lineOf = (index) => src.slice(0, index).split('\n').length

  // `import <clause> from '<spec>'` / `export <clause> from '<spec>'`. The clause is
  // spelled out — `[type] [default,] {…} | * [as ns] | name` — because a lazy
  // `[\s\S]*?` let `export type X = …` run on to the NEXT statement's `from`, which
  // classified a later value import as type-only and let it through.
  const fromRe =
    /(?:^|[\n;])\s*(import|export)\s+((?:type\s+)?(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?|[\w$]+))\s*from\s*['"]([^'"]+)['"]/g
  for (let m; (m = fromRe.exec(src)); ) {
    out.push({ spec: m[3], line: lineOf(m.index + 1), typeOnly: isTypeOnlyClause(m[2]) })
  }
  // `import '<spec>'` — side effect, always a value edge.
  const bareRe = /(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g
  for (let m; (m = bareRe.exec(src)); ) {
    out.push({ spec: m[1], line: lineOf(m.index + 1), typeOnly: false })
  }
  // `import('<spec>')` — dynamic, always a value edge.
  const dynRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  for (let m; (m = dynRe.exec(src)); ) {
    out.push({ spec: m[1], line: lineOf(m.index + 1), typeOnly: false })
  }
  return out
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------
// `dsh-atomic-write`, `dsh-util-values` and `dsh-tools` are leaf utilities, not
// planes: the first is crash-safe file replacement, the second is the lossless-
// JSON boundary the wire depends on, the third contributes only
// `assertSupportedJsonSchema` (the enforced JSON Schema subset the installer
// gates author tool inputs against). Reimplementing any of them in the mini-app
// plane would mint a second canonical definition of a shared contract, which is
// the thing root `CLAUDE.md` forbids outright.
const DSH_VALUE_ALLOWED =
  /^@deepseek-ai\/(cordis|cordis-plugin-[^/]+|dsh-storage-domain|dsh-credentials|dsh-atomic-write|dsh-util-values|dsh-tools|schemastery)(\/|$)/
const AGENT_PLANE = /^@moumantai\/dsh(-|\/|$)/
const SHELL = /^@moumantai\/device-server(\/|$)/
const MINI_APP_PLANE = /^@moumantai\/runtime(\/|$)/
const DRAFTS = /^@moumantai\/drafts(\/|$)/
const DSH_ANY = /^@deepseek-ai\//

const under = (rel, prefix) => rel === prefix || rel.startsWith(prefix + '/')

/** Where a relative specifier lands, as a repo-relative posix path (or null). */
function resolveRelative(file, spec) {
  if (!spec.startsWith('.')) return null
  return relative(ROOT, resolve(dirname(file), spec))
    .split(sep)
    .join('/')
}

const RULES = [
  {
    id: 'sdk-no-host',
    applies: (rel) => under(rel, 'packages/app-sdk') || under(rel, 'packages/app-tools'),
    check: ({ spec, typeOnly }) => {
      if (typeOnly) return null
      if (DSH_ANY.test(spec)) return `SDK must not import DSH (${spec})`
      if (AGENT_PLANE.test(spec)) return `SDK must not import the agent plane (${spec})`
      if (MINI_APP_PLANE.test(spec)) return `SDK must not import the mini-app plane (${spec})`
      if (SHELL.test(spec)) return `SDK must not import the shell (${spec})`
      if (DRAFTS.test(spec)) return `SDK must not import drafts (${spec})`
      return null
    },
  },
  {
    id: 'runtime-no-agent',
    applies: (rel) => under(rel, 'packages/runtime'),
    check: ({ spec, typeOnly }) => {
      if (typeOnly) return null
      if (AGENT_PLANE.test(spec)) return `mini-app plane must not import the agent plane (${spec})`
      if (SHELL.test(spec)) return `mini-app plane must not import the shell (${spec})`
      if (DRAFTS.test(spec)) return `mini-app plane must not import drafts (${spec})`
      return null
    },
  },
  {
    id: 'runtime-dsh-value',
    applies: (rel) => under(rel, 'packages/runtime/src'),
    check: ({ spec, typeOnly }) => {
      if (typeOnly) return null
      if (!DSH_ANY.test(spec)) return null
      if (DSH_VALUE_ALLOWED.test(spec)) return null
      return `value import of ${spec}; the mini-app plane may take a runtime dependency on only cordis, cordis-plugin-*, dsh-storage-domain, dsh-credentials, dsh-atomic-write, dsh-util-values, dsh-tools, schemastery (import it as \`import type\` instead)`
    },
  },
  {
    id: 'voice-is-a-leaf',
    // `@moumantai/voice` is an audio pipeline: buffer, transcribe, synthesize,
    // emit events. It has no `ctx`, no service key and no row (the row lands
    // post-cut, T7.1), and it carries the `openai` dependency so the host does
    // not. The moment it reaches for Cordis or a plane it stops being a leaf
    // the shell can mount and becomes a second place transport state lives.
    applies: (rel) => under(rel, 'packages/voice'),
    check: ({ spec, typeOnly }) => {
      if (typeOnly) return null
      if (DSH_ANY.test(spec)) return `voice must not import DSH (${spec})`
      if (AGENT_PLANE.test(spec)) return `voice must not import the agent plane (${spec})`
      if (MINI_APP_PLANE.test(spec)) return `voice must not import the mini-app plane (${spec})`
      if (SHELL.test(spec)) return `voice must not import the shell (${spec})`
      if (DRAFTS.test(spec)) return `voice must not import drafts (${spec})`
      return null
    },
  },
  {
    id: 'dsh-no-shell',
    applies: (rel) => under(rel, 'packages/dsh'),
    check: ({ spec, typeOnly }) => {
      if (typeOnly) return null
      if (SHELL.test(spec)) return `agent plane must not import the shell (${spec})`
      if (DRAFTS.test(spec)) return `agent plane must not import drafts (${spec})`
      return null
    },
  },
  {
    id: 'drafts-no-shell',
    applies: (rel) => under(rel, 'packages/drafts'),
    check: ({ spec, typeOnly }) => {
      if (typeOnly) return null
      return SHELL.test(spec) ? `drafts must not import the shell (${spec})` : null
    },
  },
  {
    id: 'shell-drafts-type',
    applies: (rel) => under(rel, 'packages/device-server/src'),
    check: ({ spec, typeOnly }) => {
      if (typeOnly) return null
      return DRAFTS.test(spec)
        ? `value import of ${spec}; drafts is a devDependency of the shell, import it as \`import type\``
        : null
    },
  },
  {
    id: 'clients-no-host',
    applies: (rel) => under(rel, 'clients'),
    check: ({ spec, typeOnly }) => {
      if (typeOnly) return null
      if (DSH_ANY.test(spec)) return `client must not import DSH (${spec})`
      if (MINI_APP_PLANE.test(spec)) return `client must not import the mini-app plane (${spec})`
      if (AGENT_PLANE.test(spec)) return `client must not import the agent plane (${spec})`
      if (SHELL.test(spec)) return `client must not import the shell (${spec})`
      if (DRAFTS.test(spec)) return `client must not import drafts (${spec})`
      return null
    },
  },
  {
    id: 'no-cross-tree',
    applies: (rel) => under(rel, 'packages'),
    check: ({ spec }, file) => {
      const target = resolveRelative(file, spec)
      if (!target) return null
      for (const tree of ['clients', 'apps', 'server']) {
        if (under(target, tree)) return `packages must not import from ${tree}/ (${spec})`
      }
      return null
    },
  },
  {
    id: 'tests-no-apps',
    applies: (rel) => under(rel, 'packages') && /(^|\/)tests\//.test(rel),
    check: ({ spec }, file) => {
      const target = resolveRelative(file, spec)
      if (target && under(target, 'apps')) return `tests must not import from apps/ (${spec})`
      return null
    },
  },
]

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
const allowed = new Set(CTX_GET_ALLOWLIST.map(([f, k]) => `${f}::${k}`))
const violations = []
const seenAllowlistUse = new Set()

const files = [...walk(join(ROOT, 'packages')), ...walk(join(ROOT, 'clients'))]

for (const file of files) {
  const rel = relative(ROOT, file).split(sep).join('/')
  const src = readFileSync(file, 'utf8')

  const parsed = importsOf(src)
  for (const rule of RULES) {
    if (!rule.applies(rel)) continue
    for (const imp of parsed) {
      const detail = rule.check(imp, file)
      if (detail) violations.push({ rel, line: imp.line, rule: rule.id, detail })
    }
  }

  const lines = src.split('\n')
  const isTest = /(^|\/)tests\//.test(rel)
  lines.forEach((line, i) => {
    // (c) ctx.get('<key>') back-edges — source only, like `runtime-dsh-value`.
    // The rule is about the SHIPPED package: an untracked read Cordis cannot
    // order or restart. In a test, `ctx.get` is the only API that can express
    // "this service is NOT here" — `packages/cli/tests/auth.test.ts` asserts
    // exactly that about a kernel-only boot — and an assertion that a service
    // is absent is the opposite of a hidden back-edge.
    if (isTest) return
    const getRe = /\bctx\.get\(\s*['"]([^'"]+)['"]/g
    for (let m; (m = getRe.exec(line)); ) {
      const key = m[1]
      const id = `${rel}::${key}`
      if (allowed.has(id)) {
        seenAllowlistUse.add(id)
        continue
      }
      violations.push({
        rel,
        line: i + 1,
        rule: 'ctx-get',
        detail: `ctx.get('${key}') is not allowlisted; use \`static inject\` for a hard dependency, or add ['${rel}', '${key}'] with a // TODO(stage-N) to CTX_GET_ALLOWLIST`,
      })
    }
    // (d) reserved `view_` tool-name prefix
    if (rel !== VIEW_TOOL_SYNTHESIZER && /\bname:\s*['"`]view_/.test(line)) {
      violations.push({
        rel,
        line: i + 1,
        rule: 'view-prefix',
        detail: `\`view_\` is reserved for the framework's face-tool synthesizer (${VIEW_TOOL_SYNTHESIZER})`,
      })
    }
  })
}

// A stale allowlist entry is a silent licence to reintroduce the back-edge.
for (const [f, k] of CTX_GET_ALLOWLIST) {
  if (!seenAllowlistUse.has(`${f}::${k}`)) {
    violations.push({
      rel: 'scripts/check-package-boundaries.mjs',
      line: 0,
      rule: 'ctx-get-stale',
      detail: `CTX_GET_ALLOWLIST entry ['${f}', '${k}'] matches no ctx.get call; delete it`,
    })
  }
}

if (violations.length) {
  violations.sort(
    (a, b) => a.rel.localeCompare(b.rel) || a.line - b.line || a.rule.localeCompare(b.rule),
  )
  for (const v of violations) console.error(`${v.rel}:${v.line}  ${v.rule}  ${v.detail}`)
  console.error(`\n${violations.length} boundary violation(s)`)
  process.exit(1)
}

console.log(
  `package boundaries ok (${files.length} files, ${CTX_GET_ALLOWLIST.length} allowlisted ctx.get sites)`,
)
