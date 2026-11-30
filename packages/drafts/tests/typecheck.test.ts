/**
 * How the draft `typecheck` finds `tsc`: by Node module resolution from the
 * draft, the way `generate_migration` finds drizzle-kit — so a pnpm layout,
 * where a dependency is the package's sibling in the store and nothing sits at
 * `<draft>/node_modules/typescript/bin/tsc`, still runs the check.
 *
 * The npm layout (a real TypeScript linked under the draft) is `edit.test.ts`.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { typecheckDraft } from '../src/edit/typecheck.ts'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/**
 * `<root>/node_modules/.pnpm/app@1.0.0/node_modules/{app,typescript}` — the
 * draft and a stand-in TypeScript side by side, whose `tsc` reports one error.
 *
 * @returns the draft directory.
 */
function pnpmLayout(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-tsc-pnpm-'))
  temps.push(root)
  const store = path.join(root, 'node_modules', '.pnpm', 'app@1.0.0', 'node_modules')
  const draft = path.join(store, 'app')
  fs.mkdirSync(draft, { recursive: true })
  fs.writeFileSync(path.join(draft, 'package.json'), JSON.stringify({ name: 'app' }))
  fs.writeFileSync(path.join(draft, 'index.ts'), "export const n: number = 'one'\n")

  const ts = path.join(store, 'typescript')
  fs.mkdirSync(path.join(ts, 'bin'), { recursive: true })
  fs.writeFileSync(
    path.join(ts, 'package.json'),
    JSON.stringify({ name: 'typescript', bin: { tsc: './bin/tsc', tsserver: './bin/tsserver' } }),
  )
  fs.writeFileSync(
    path.join(ts, 'bin', 'tsc'),
    "console.log(\"index.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\")\n" +
      'process.exit(2)\n',
  )
  return draft
}

describe('typecheckDraft', () => {
  it('runs the tsc Node resolves from the draft when none sits under its node_modules', async () => {
    const draft = pnpmLayout()
    expect(fs.existsSync(path.join(draft, 'node_modules', 'typescript', 'bin', 'tsc'))).toBe(false)

    expect(await typecheckDraft(draft, undefined, new AbortController().signal)).toEqual({
      ok: false,
      errors: ["index.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'."],
    })
  })

  it('skips, not fails, when no TypeScript resolves at all', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-tsc-none-'))
    temps.push(dir)
    fs.writeFileSync(path.join(dir, 'index.ts'), 'export {}\n')

    const result = await typecheckDraft(dir, undefined, new AbortController().signal)
    expect(result.ok).toBe(true)
    expect(result).toHaveProperty('skipped')
  })
})
