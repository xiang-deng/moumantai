import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { coerceUiArgsOrError } from '../src/coerce-ui-args.ts'
import type { ToolParameter } from '../src/types.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const fixturePath = join(__dirname, '../../../shared/protocol/fixtures/form-semantics/spec.json')
const fixture = JSON.parse(readFileSync(fixturePath, 'utf-8')) as Spec

interface Spec {
  version: number
  server_coercion: { cases: ServerCoercionCase[] }
  server_rejection: { cases: ServerRejectionCase[] }
}
interface ServerCoercionCase {
  name: string
  wire_args: Record<string, unknown>
  tool_params: Record<string, ToolParameter>
  expected_coerced_args: Record<string, unknown>
  expected_coerced_types: Record<string, string>
}
interface ServerRejectionCase {
  name: string
  wire_args: Record<string, unknown>
  tool_params: Record<string, ToolParameter>
  expected_error_pattern: string
}

describe('form-semantics conformance (fixture-driven)', () => {
  describe('server_coercion', () => {
    for (const c of fixture.server_coercion.cases) {
      it(c.name, () => {
        const result = coerceUiArgsOrError(c.tool_params, c.wire_args)
        expect(result.error).toBeUndefined()
        expect(result.args).toEqual(c.expected_coerced_args)
        for (const [name, type] of Object.entries(c.expected_coerced_types)) {
          expect(typeof result.args![name]).toBe(type)
        }
      })
    }
  })

  describe('server_rejection', () => {
    for (const c of fixture.server_rejection.cases) {
      it(c.name, () => {
        const result = coerceUiArgsOrError(c.tool_params, c.wire_args)
        expect(result.error).toMatch(new RegExp(c.expected_error_pattern))
      })
    }
  })
})
