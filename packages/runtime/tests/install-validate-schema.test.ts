/**
 * The install-time gate on a tool's JSON Schema.
 *
 * `tools.register()` asserts a tool's OUTPUT schema and nothing about its
 * `parameters`, so before this gate existed an unrepresentable author input
 * either reached the model as a broken tool declaration or threw much later,
 * inside PTC-mode type rendering, on a turn that had nothing to do with the
 * install. The point of these tests is the boundary: which author schemas are a
 * projection concern (accepted, refinement dropped) and which are an authoring
 * error (refused, tool named).
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { AppValidationError, stageValidate } from '../src/install/validate.ts'
import { makeProfile, type TestProfile } from './support/profile.ts'

let profile: TestProfile | undefined

afterEach(() => {
  profile?.dispose()
  profile = undefined
})

/**
 * A one-tool artifact whose `input` is the given Zod expression.
 *
 * Hand-written rather than bundled: the point is the schema, and esbuild would
 * add seconds per case for nothing. `zod` and `@moumantai/app` resolve from the
 * repo's own `node_modules` because the file lives inside the repo tree.
 */
function artifactWithInput(p: TestProfile, name: string, inputExpr: string): string {
  const file = path.join(p.buildsRoot, `${name}.js`)
  fs.writeFileSync(
    file,
    `import { z } from 'zod'
import { defineApp, defineTool } from '@moumantai/app'
export default defineApp({
  tools: [
    defineTool({
      name: 'do_thing',
      description: 'does a thing',
      input: ${inputExpr},
      execute: async () => ({ result: null }),
    }),
  ],
  faces: [],
})
`,
    'utf8',
  )
  return pathToFileURL(file).href
}

const validate = (expr: string, name: string): Promise<unknown> => {
  profile = makeProfile()
  return stageValidate('schema-app', artifactWithInput(profile, name, expr))
}

describe('stageValidate — tool input schemas', () => {
  it('accepts arrays, nested objects, integers, enums, unions and optionals', async () => {
    const validated = (await validate(
      `z.object({
        tags: z.array(z.string()),
        where: z.object({ lat: z.number(), lon: z.number() }),
        limit: z.number().int().positive().optional(),
        meal: z.enum(['breakfast', 'lunch']),
        due: z.union([z.string().regex(/^\\d{4}$/), z.literal('')]).optional(),
        note: z.string().default(''),
      })`,
      'ok-shapes',
    )) as { toolNames: string[] }
    expect(validated.toolNames).toEqual(['do_thing'])
  })

  it('accepts value refinements the projection drops — the author’s Zod still enforces them', async () => {
    const validated = (await validate(
      `z.object({ mail: z.string().email(), amount: z.number().min(1).max(5) })`,
      'ok-refinements',
    )) as { toolNames: string[] }
    expect(validated.toolNames).toEqual(['do_thing'])
  })

  it('refuses an intersection, naming the tool and the offending keyword', async () => {
    const err = await validate(
      `z.object({ both: z.intersection(z.string(), z.number()) })`,
      'bad-intersection',
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AppValidationError)
    const problems = (err as AppValidationError).problems
    expect(problems.some((p) => p.includes('tool "do_thing" input schema'))).toBe(true)
    expect(problems.some((p) => p.includes('allOf'))).toBe(true)
  })

  it('refuses a record, whose additionalProperties is a schema rather than a boolean', async () => {
    const err = await validate(
      `z.object({ meta: z.record(z.string(), z.number()) })`,
      'bad-record',
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AppValidationError)
    expect(
      (err as AppValidationError).problems.some((p) => p.includes('additionalProperties')),
    ).toBe(true)
  })

  it('refuses a tuple, which the subset has no form for', async () => {
    const err = await validate(
      `z.object({ pair: z.tuple([z.string(), z.number()]) })`,
      'bad-tuple',
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AppValidationError)
    expect((err as AppValidationError).problems.some((p) => p.includes('prefixItems'))).toBe(true)
  })

  it('refuses a non-object input — tool arguments are named', async () => {
    const err = await validate(`z.string()`, 'bad-scalar').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AppValidationError)
    expect(
      (err as AppValidationError).problems.some((p) =>
        p.includes('input must be an object schema'),
      ),
    ).toBe(true)
  })
})
