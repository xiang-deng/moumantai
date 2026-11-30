/**
 * Hand-written artifacts for plane tests.
 *
 * A real artifact is esbuild output with bare imports that resolve from the
 * profile's `node_modules` (P4). These are deliberately smaller: plain ESM with
 * NO imports at all, so a unit test never needs a linked profile tree. What
 * matters for the plane is the shape `loadSpec` checks and the fact that the
 * module body runs exactly once per URL — both of which hold here.
 *
 * Filenames are content-hashed because they must be: re-importing a rewritten
 * file at the same URL serves the ESM cache (P11).
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppRowConfig } from '../../src/app/config.ts'

/**
 * Where load counters live: one bag per {@link artifactLoads} instance, keyed by
 * that instance's id. `globalThis` is unavoidable — an artifact is a separate
 * ESM module and this object is the only thing it shares with the test — but
 * nothing here is shared BETWEEN tests, which is the point: a process-global
 * counter made every count depend on which test ran first.
 */
export const LOAD_COUNTER = '__mmtArtifactLoads'

declare global {
  // eslint-disable-next-line no-var
  var __mmtArtifactLoads: Record<string, Record<string, number>> | undefined
}

let nextLoadsId = 0

/** One test's load counters, from {@link artifactLoads}. */
export interface ArtifactLoads {
  /** Write a content-hashed artifact whose evaluation bumps THIS counter. */
  write(buildsRoot: string, options: WriteArtifactOptions): { url: string; hash: string }
  /** How many times the artifact tagged `tag` was evaluated in this test. */
  count(tag: string): number
}

/**
 * A fresh load counter. Call it per test (a `beforeEach` is the usual place).
 *
 * Each instance stamps its own id into every artifact it writes, so two tests
 * asking for the "same" artifact get two different URLs and therefore two real
 * module evaluations. That is what makes `count()` answer for one test only —
 * the ESM cache would otherwise serve the first test's module and report zero
 * loads for every test after it.
 */
export function artifactLoads(): ArtifactLoads {
  const id = `loads-${String((nextLoadsId += 1))}`
  const bag: Record<string, number> = {}
  ;(globalThis.__mmtArtifactLoads ??= {})[id] = bag
  return {
    write: (buildsRoot, options) => writeSource(buildsRoot, options, id),
    count: (tag) => bag[tag] ?? 0,
  }
}

export interface WriteArtifactOptions {
  /** Marker the artifact bumps on evaluation, so tests can prove laziness. */
  tag: string
  /** Extra module-level source, e.g. face and tool definitions. */
  body?: string
  /** The object literal `export default` receives. Defaults to an empty app. */
  spec?: string
}

/**
 * Write a content-hashed artifact and return its `file://` URL.
 *
 * Counts nothing: a test that needs load counts writes through
 * {@link ArtifactLoads.write} instead. `tag` still varies the content, so two
 * artifacts differing only by tag are two distinct URLs.
 */
export function writeArtifact(
  buildsRoot: string,
  options: WriteArtifactOptions,
): { url: string; hash: string } {
  return writeSource(buildsRoot, options)
}

function writeSource(
  buildsRoot: string,
  options: WriteArtifactOptions,
  loadsId?: string,
): { url: string; hash: string } {
  const tag = JSON.stringify(options.tag)
  const source = [
    loadsId === undefined
      ? `// tag: ${options.tag}`
      : [
          `const bag = ((globalThis.${LOAD_COUNTER} ??= {})[${JSON.stringify(loadsId)}] ??= {})`,
          `bag[${tag}] = (bag[${tag}] ?? 0) + 1`,
        ].join('\n'),
    options.body ?? '',
    `export default ${options.spec ?? '{ tools: [], faces: [] }'}`,
    '',
  ].join('\n')
  const hash = createHash('sha256').update(source).digest('hex')
  fs.mkdirSync(buildsRoot, { recursive: true })
  const file = path.join(buildsRoot, `${hash}.js`)
  if (!fs.existsSync(file)) fs.writeFileSync(file, source, 'utf8')
  return { url: pathToFileURL(file).href, hash }
}

/** A complete row config; every field the loader would persist. */
export function rowConfig(
  overrides: Partial<AppRowConfig> & { appId: string; artifact: string },
): AppRowConfig {
  return {
    package: `@moumantai-apps/${overrides.appId}`,
    packageDir: '',
    artifactHash: '',
    dbSchemaHash: '',
    displayName: overrides.appId,
    description: '',
    icon: 'apps',
    color: '#607D8B',
    grants: [],
    settingsVersion: 1,
    sdk: '*',
    ...overrides,
  }
}

/**
 * A `face(...)` helper for artifact bodies, built on the real SDK.
 *
 * Face validation serializes a face's components to check them, so a
 * hand-rolled object literal is not enough — these must be genuine typed
 * `ComponentDef` messages, exactly as an authored app produces.
 */
export const FACE_SOURCE = `
import { defineFace } from '@moumantai/app'
import { column, text, pathRef } from '@moumantai/app/ui'

function face(id, label, position, extra = {}) {
  return defineFace({
    id,
    label,
    position,
    viewToolDescription: 'Show ' + label,
    components: [column('root', ['line']), text('line', pathRef('/line'))],
    resolve: ({ params }) => ({ line: label, seen: params ?? {} }),
    ...extra,
  })
}
`
