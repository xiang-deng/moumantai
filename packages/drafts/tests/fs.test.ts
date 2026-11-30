/**
 * `mirrorInto` makes one tree match another, including where a path changed
 * from a file to a directory or back — a promote that moves `faces/list.ts`
 * into `faces/list/` must land, and so must its rollback.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mirrorInto } from '../src/fs.ts'

let base: string

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-mirror-'))
})

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

function tree(dir: string, files: Record<string, string>): string {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), content, 'utf8')
  }
  return dir
}

describe('mirrorInto', () => {
  it('replaces a file with a directory and a directory with a file', () => {
    const from = tree(path.join(base, 'from'), { 'faces/list/index.ts': 'dir', 'util.ts': 'file' })
    const to = tree(path.join(base, 'to'), { 'faces/list': 'file', 'util.ts/inner.ts': 'dir' })

    mirrorInto(from, to)

    expect(fs.readFileSync(path.join(to, 'faces', 'list', 'index.ts'), 'utf8')).toBe('dir')
    expect(fs.readFileSync(path.join(to, 'util.ts'), 'utf8')).toBe('file')
  })

  it('prunes what the source dropped and never touches node_modules or .git', () => {
    const from = tree(path.join(base, 'from'), { 'index.ts': 'new' })
    const to = tree(path.join(base, 'to'), {
      'index.ts': 'old',
      'faces/gone.ts': 'x',
      'node_modules/dep/index.js': 'dep',
      '.git/HEAD': 'ref',
    })

    mirrorInto(from, to)

    expect(fs.readFileSync(path.join(to, 'index.ts'), 'utf8')).toBe('new')
    expect(fs.existsSync(path.join(to, 'faces'))).toBe(false)
    expect(fs.existsSync(path.join(to, 'node_modules', 'dep', 'index.js'))).toBe(true)
    expect(fs.existsSync(path.join(to, '.git', 'HEAD'))).toBe(true)
  })
})
