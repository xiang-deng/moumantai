import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { AppBuilds } from '../src/builds/index.ts'
import {
  AppValidationError,
  collectActions,
  stageValidate,
  VIEW_TOOL_PREFIX,
} from '../src/install/validate.ts'
import { makeProfile, FIXTURE_APP_DIR, type TestProfile } from './support/profile.ts'

let profile: TestProfile | undefined

afterEach(() => {
  profile?.dispose()
  profile = undefined
})

/** A context that looks like a row mounted from `profile.dir`. */
function rowContext(p: TestProfile): Context {
  const ctx = new Context()
  ctx.baseUrl = p.baseUrl
  return ctx
}

/** Hand-write an artifact so a negative case needs no bundler. */
function writeArtifact(p: TestProfile, name: string, body: string): string {
  const file = path.join(p.buildsRoot, `${name}.js`)
  fs.writeFileSync(file, body, 'utf8')
  return pathToFileURL(file).href
}

describe('AppBuilds', () => {
  it('writes a content-hashed artifact inside the profile and returns a file URL', async () => {
    profile = makeProfile()
    const builds = new AppBuilds(rowContext(profile), { buildsRoot: './.moumantai/builds' })
    expect(builds.root).toBe(profile.buildsRoot)

    const built = await builds.build(FIXTURE_APP_DIR)
    expect(built.artifactHash).toMatch(/^[a-f0-9]{64}$/)
    expect(built.artifactPath).toBe(path.join(profile.buildsRoot, `${built.artifactHash}.js`))
    expect(built.artifact).toBe(pathToFileURL(built.artifactPath).href)
    expect(builds.has(built.artifactHash)).toBe(true)
    expect(builds.urlFor(built.artifactHash)).toBe(built.artifact)

    // Idempotent in the only sense that matters: the same source hashes to the
    // same name and the file at it holds the same bytes. It IS rewritten —
    // atomically — because the alternative is trusting whatever sits at a
    // content-addressed path, and a killed install leaves a truncated file
    // there that no later build would ever replace (see `quiescence.test.ts`).
    const bytes = fs.readFileSync(built.artifactPath)
    const again = await builds.build(FIXTURE_APP_DIR)
    expect(again.artifactHash).toBe(built.artifactHash)
    expect(again.artifactPath).toBe(built.artifactPath)
    expect(fs.readFileSync(again.artifactPath).equals(bytes)).toBe(true)
  }, 60_000)

  it('takes an absolute buildsRoot as given', async () => {
    profile = makeProfile()
    const absolute = path.join(profile.home, 'elsewhere')
    const builds = new AppBuilds(rowContext(profile), { buildsRoot: absolute })
    expect(builds.root).toBe(absolute)
  })
})

describe('stageValidate', () => {
  it('accepts the fixture app', async () => {
    profile = makeProfile()
    const builds = new AppBuilds(rowContext(profile), { buildsRoot: './.moumantai/builds' })
    const built = await builds.build(FIXTURE_APP_DIR)
    const validated = await stageValidate('test-app', built.artifact)
    expect(validated.toolNames).toContain('add_note')
    expect(validated.faceIds.sort()).toEqual(['notes-list', 'notes-summary'])
    // A clean app produces no guidance to print.
    expect(validated.warnings).toEqual([])
  }, 60_000)

  it('carries the declared secret NAMES forward, normalized to an array', async () => {
    profile = makeProfile()
    const url = writeArtifact(
      profile,
      'declares-secrets',
      `export default { tools: [], faces: [], secrets: ['API_KEY', 'WEBHOOK_URL'] }
`,
    )
    // The installer copies these onto the install record, which is what lets
    // the directory answer readiness without importing the artifact again.
    expect((await stageValidate('spend-tracker', url)).secrets).toEqual(['API_KEY', 'WEBHOOK_URL'])

    const none = writeArtifact(
      profile,
      'no-secrets',
      `export default { tools: [], faces: [] }
`,
    )
    expect((await stageValidate('x', none)).secrets).toEqual([])
  })

  it('refuses a secret whose MOUMANTAI_<APP>_<NAME> is not a credential reference', async () => {
    profile = makeProfile()
    const url = writeArtifact(
      profile,
      'bad-secret-name',
      `export default { tools: [], faces: [], secrets: ['api-key'] }
`,
    )

    // Without this check the failure is LATE and opaque: readiness reports the
    // reference permanently unset, and activation dies inside DSH's
    // `credentialRef` with a TypeError that never names `secrets: ['api-key']`.
    const err = await stageValidate('notes', url).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AppValidationError)
    expect((err as AppValidationError).problems).toEqual([
      expect.stringContaining('MOUMANTAI_NOTES_api-key'),
    ])
  })

  it('refuses the same secret declared twice', async () => {
    profile = makeProfile()
    const url = writeArtifact(
      profile,
      'duplicate-secret',
      `export default { tools: [], faces: [], secrets: ['API_KEY', 'API_KEY'] }
`,
    )
    const err = await stageValidate('notes', url).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AppValidationError)
    expect((err as AppValidationError).problems).toEqual([
      expect.stringContaining('secret "API_KEY" is declared 2 times'),
    ])
  })

  it('collects a compact face’s discipline warnings instead of refusing it', async () => {
    profile = makeProfile()
    // Seven body children and a full-screen ring on a face that a watch gets.
    // Both are authoring guidance the renderer cannot report, so they arrive as
    // warnings — and the app still installs.
    const children = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const leaves = children
      .map(
        (id) =>
          `{ id: '${id}', component: { case: 'text', value: { text: { literal: '${id}' } } } }`,
      )
      .join(',')
    const url = writeArtifact(
      profile,
      'over-full-compact',
      `export default {
         tools: [],
         faces: [{
           id: 'glance', label: 'Glance', position: 0, kind: 'compact',
           viewToolDescription: 'Show the glance face.',
           components: [
             { id: 'root', component: { case: 'scaffold', value: { body: 'body' } } },
             { id: 'body', component: { case: 'column', value: { children: ${JSON.stringify(children)} } } },
             ${leaves},
             { id: 'ring', component: { case: 'progressRing', value: { size: 180 } } },
           ],
           resolve: () => ({}),
         }],
       }
`,
    )

    const validated = await stageValidate('x', url)

    expect(validated.faceIds).toEqual(['glance'])
    // Two discipline warnings, plus the single-variant note: this spec registers
    // only the compact layout, so every other size class renders it too.
    expect(validated.warnings).toEqual([
      expect.stringContaining('single-variant'),
      expect.stringContaining('compact-discipline'),
      expect.stringContaining('compact-discipline'),
    ])
    expect(validated.warnings.join(' ')).toContain('7 children')
    expect(validated.warnings.join(' ')).toContain('180dp')
  })

  it('leaves an expanded face of the same shape alone', async () => {
    profile = makeProfile()
    // The identical graph without `kind: 'compact'` is a phone face; the limits
    // are about a 192dp round screen, so they must not fire here.
    const url = writeArtifact(
      profile,
      'over-full-expanded',
      `const ids = ['a','b','c','d','e','f','g']
       export default {
         tools: [],
         faces: [{
           id: 'glance', label: 'Glance', position: 0,
           viewToolDescription: 'Show the glance face.',
           components: [
             { id: 'root', component: { case: 'scaffold', value: { body: 'body' } } },
             { id: 'body', component: { case: 'column', value: { children: ids } } },
             ...ids.map((id) => ({ id, component: { case: 'text', value: { text: { literal: id } } } })),
             { id: 'ring', component: { case: 'progressRing', value: { size: 180 } } },
           ],
           resolve: () => ({}),
         }],
       }
`,
    )

    const { warnings } = await stageValidate('x', url)
    expect(warnings.filter((w) => w.includes('compact-discipline'))).toEqual([])
  })

  it('warns when a face registers exactly one size class and no default', async () => {
    profile = makeProfile()
    // `selectForSize` serves the only registration to every size class, so a
    // watch gets the phone layout with no error anywhere — the installer is the
    // one place that can say so.
    const url = writeArtifact(
      profile,
      'single-variant',
      `export default {
         tools: [],
         faces: [{
           id: 'glance', label: 'Glance', position: 0, kind: 'expanded',
           viewToolDescription: 'Show the glance face.',
           components: [
             { id: 'root', component: { case: 'column', value: { children: ['hi'] } } },
             { id: 'hi', component: { case: 'text', value: { text: { literal: 'hi' } } } },
           ],
           resolve: () => ({}),
         }],
       }
`,
    )

    const { warnings } = await stageValidate('x', url)

    expect(warnings).toEqual([expect.stringContaining('single-variant')])
    expect(warnings[0]).toContain('face "glance"')
    expect(warnings[0]).toContain('expanded')
  })

  it('does not warn when both size classes are registered', async () => {
    profile = makeProfile()
    const face = (kind: string) =>
      `{ id: 'glance', label: 'Glance', position: 0, kind: '${kind}',
         viewToolDescription: 'Show the glance face.',
         components: [
             { id: 'root', component: { case: 'column', value: { children: ['hi'] } } },
             { id: 'hi', component: { case: 'text', value: { text: { literal: 'hi' } } } },
           ],
         resolve: () => ({}) }`
    const url = writeArtifact(
      profile,
      'both-variants',
      `export default { tools: [], faces: [${face('compact')}, ${face('expanded')}] }
`,
    )

    const validated = await stageValidate('x', url)

    expect(validated.faceIds).toEqual(['glance'])
    expect(validated.warnings).toEqual([])
  })

  it('refuses an artifact that does not export a defineApp() spec', async () => {
    profile = makeProfile()
    const url = writeArtifact(profile, 'not-an-app', 'export default { hello: 1 }\n')
    await expect(stageValidate('x', url)).rejects.toThrow(AppValidationError)
  })

  it('refuses the reserved view_ tool prefix', async () => {
    profile = makeProfile()
    const url = writeArtifact(
      profile,
      'reserved',
      // Composed rather than written out: the boundary gate reserves the prefix
      // repo-wide, and this test exists to prove the installer refuses it.
      `export default { tools: [{ name: ${JSON.stringify(`${VIEW_TOOL_PREFIX}notes`)}, invocation: { model: true, ui: 'direct' } }], faces: [] }\n`,
    )
    const err = (await stageValidate('x', url).catch((e: unknown) => e)) as AppValidationError
    expect(err).toBeInstanceOf(AppValidationError)
    // The diagnostic the installer actually produces, verbatim and alone: a
    // reserved name is the only thing wrong with this artifact. `loadSpec`
    // refuses the prefix before `stageValidate`'s own scan runs, and
    // `stageValidate` wraps that message as the single problem — so this text is
    // what a human sees, and asserting it keeps the two gates from drifting into
    // "refused for some other reason".
    expect(err.problems).toEqual([
      `reserved tool prefix ${VIEW_TOOL_PREFIX}: ${VIEW_TOOL_PREFIX}notes`,
    ])
  })

  it('refuses an action naming a tool that is not ui: direct, and lists every problem at once', async () => {
    profile = makeProfile()
    const url = writeArtifact(
      profile,
      'bad-actions',
      `const face = (id, action) => ({
         id, label: id, position: 0, viewToolDescription: '',
         components: [{ id: 'root', component: { case: 'column', value: { children: ['b'] } } },
                      { id: 'b', component: { case: 'button', value: { label: 'go', action } } }],
         resolve: () => ({}),
       })
       export default {
         tools: [
           { name: 'model_only', invocation: { model: true, ui: 'forbidden' } },
           { name: 'tappable', invocation: { model: true, ui: 'direct' } },
         ],
         faces: [face('a', { tool: 'model_only' }), face('b', { tool: 'ghost' })],
       }\n`,
    )
    const err = await stageValidate('x', url).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AppValidationError)
    const problems = (err as AppValidationError).problems
    expect(problems.some((p) => p.includes(`"model_only"`) && p.includes(`ui: 'direct'`))).toBe(
      true,
    )
    expect(problems.some((p) => p.includes('unknown tool "ghost"'))).toBe(true)
  })

  it('lets a framework view_ action through — it is navigation, not an app tool', async () => {
    profile = makeProfile()
    const url = writeArtifact(
      profile,
      'view-action',
      `export default {
         tools: [],
         faces: [{
           id: 'a', label: 'a', position: 0, viewToolDescription: 'steer',
           components: [{ id: 'root', component: { case: 'column', value: { children: ['b'] } } },
                        { id: 'b', component: { case: 'button', value: { label: 'go', action: { tool: 'view_a' } } } }],
           resolve: () => ({}),
         }],
       }\n`,
    )
    await expect(stageValidate('x', url)).resolves.toBeDefined()
  })

  it('refuses duplicate tool and face ids', async () => {
    profile = makeProfile()
    const url = writeArtifact(
      profile,
      'dupes',
      `const f = { id: 'a', label: 'a', position: 0, viewToolDescription: '', components: [{ id: 'root', component: { case: 'column', value: { children: [] } } }], resolve: () => ({}) }
       export default {
         tools: [{ name: 't', invocation: { model: true, ui: 'direct' } }, { name: 't', invocation: { model: true, ui: 'direct' } }],
         faces: [f, { ...f }],
       }\n`,
    )
    const err = (await stageValidate('x', url).catch((e: unknown) => e)) as AppValidationError
    expect(err.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('tool "t"'),
        expect.stringContaining('face "a"'),
      ]),
    )
  })
})

describe('collectActions', () => {
  it('finds actions wherever a component nests them', () => {
    const components = [
      { id: 'root', component: { case: 'column', value: { children: ['a', 'b'] } } },
      { id: 'a', component: { case: 'button', value: { action: { tool: 'one' } } } },
      {
        id: 'b',
        component: {
          case: 'topBar',
          value: {
            actions: [
              { id: 'x', component: { case: 'iconButton', value: { action: { tool: 'two' } } } },
            ],
          },
        },
      },
    ]
    expect(
      collectActions(components as never)
        .map((a) => a.tool)
        .sort(),
    ).toEqual(['one', 'two'])
  })

  it('survives a cyclic graph', () => {
    const node: Record<string, unknown> = {
      id: 'a',
      component: { case: 'column', value: { action: { tool: 'one' } } },
    }
    node.self = node
    expect(collectActions([node] as never)).toHaveLength(1)
  })
})
