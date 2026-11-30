/**
 * The edit agent's path policy, on a real directory tree with real links.
 *
 * The layout mirrors a draft on disk: the draft's `node_modules` is a link to
 * the live app's own (OUTSIDE the draft), so the policy has to judge where a
 * path really lands, not how it is spelled.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PathDeniedError,
  deniedCall,
  resolveRead,
  resolveWrite,
  type EditRoots,
} from '../src/edit/policy.ts'

const LINK = process.platform === 'win32' ? 'junction' : 'dir'

let base: string
let draft: string
let live: string
let other: string
let outside: string
let roots: EditRoots

function file(p: string, content = 'x'): string {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content, 'utf8')
  return p
}

beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-policy-')))
  draft = path.join(base, 'drafts', 'd1')
  live = path.join(base, 'apps', 'live')
  other = path.join(base, 'apps', 'other')
  outside = path.join(base, 'secret')
  file(path.join(draft, 'index.ts'))
  file(path.join(live, 'index.ts'))
  file(path.join(live, 'node_modules', 'pkg', 'index.js'))
  file(path.join(other, 'faces', 'list.ts'))
  file(path.join(outside, 'key.txt'))
  // The draft's dependencies are the live app's — a link that leaves the draft.
  fs.symlinkSync(path.join(live, 'node_modules'), path.join(draft, 'node_modules'), LINK)
  // And one link that leaves every root.
  fs.symlinkSync(outside, path.join(draft, 'escape'), LINK)
  roots = { draft, read: [live, other] }
})

afterEach(() => {
  for (const link of ['node_modules', 'escape']) {
    const p = path.join(draft, link)
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(p)
  }
  fs.rmSync(base, { recursive: true, force: true })
})

describe('edit path policy', () => {
  it('reads and writes inside the draft, including a file that does not exist yet', () => {
    expect(resolveRead(roots, 'index.ts')).toBe(path.join(draft, 'index.ts'))
    expect(resolveWrite(roots, 'faces/new/new.compact.ts')).toBe(
      path.join(draft, 'faces', 'new', 'new.compact.ts'),
    )
    expect(resolveWrite(roots, path.join(draft, 'index.ts'))).toBe(path.join(draft, 'index.ts'))
  })

  it('refuses a `..` escape, for reads and writes', () => {
    expect(() => resolveRead(roots, '../../secret/key.txt')).toThrow(PathDeniedError)
    expect(() => resolveWrite(roots, '../d2/index.ts')).toThrow(PathDeniedError)
    // `..` into a read root reads, but still does not write.
    expect(resolveRead(roots, '../../apps/other/faces/list.ts')).toBe(
      path.join(other, 'faces', 'list.ts'),
    )
    expect(() => resolveWrite(roots, '../../apps/other/faces/list.ts')).toThrow(PathDeniedError)
  })

  it('judges an absolute path by where it lands', () => {
    expect(() => resolveRead(roots, path.join(outside, 'key.txt'))).toThrow(PathDeniedError)
    expect(() => resolveWrite(roots, path.join(outside, 'new.txt'))).toThrow(PathDeniedError)
    expect(() => resolveRead(roots, os.homedir())).toThrow(PathDeniedError)
  })

  it('reads another installed app, and never writes it', () => {
    const list = path.join(other, 'faces', 'list.ts')
    expect(resolveRead(roots, list)).toBe(list)
    expect(() => resolveWrite(roots, list)).toThrow(PathDeniedError)
  })

  it('follows a link to where it really points: out of every root is refused', () => {
    expect(() => resolveRead(roots, 'escape/key.txt')).toThrow(PathDeniedError)
    expect(() => resolveWrite(roots, 'escape/new.txt')).toThrow(PathDeniedError)
  })

  it('reads through the node_modules link only as far as the read roots allow, and never writes through it', () => {
    const inLive = path.join(live, 'node_modules', 'pkg', 'index.js')
    expect(resolveRead(roots, 'node_modules/pkg/index.js')).toBe(inLive)
    // The same path is unreadable once the live app is not a read root.
    expect(() => resolveRead({ draft, read: [other] }, 'node_modules/pkg/index.js')).toThrow(
      PathDeniedError,
    )
    expect(() => resolveWrite(roots, 'node_modules/pkg/index.js')).toThrow(PathDeniedError)
    expect(() => resolveWrite(roots, 'node_modules/pkg/added.js')).toThrow(PathDeniedError)
  })

  it('refuses a write under a real node_modules or .git directory at any depth', () => {
    fs.mkdirSync(path.join(draft, 'lib', 'node_modules'), { recursive: true })
    expect(() => resolveWrite(roots, 'lib/node_modules/x.js')).toThrow(/node_modules or \.git/)
    expect(() => resolveWrite(roots, '.git/config')).toThrow(/node_modules or \.git/)
    expect(() => resolveWrite(roots, 'faces/.git/hooks/pre-commit')).toThrow(
      /node_modules or \.git/,
    )
    // A name that merely contains the word is fine.
    expect(resolveWrite(roots, 'faces/my.git.notes.ts')).toBe(
      path.join(draft, 'faces', 'my.git.notes.ts'),
    )
  })
})

describe('the edit world’s guard on DSH’s file tools', () => {
  it('judges each tool’s path argument as a read or a write', () => {
    // Reads and searches reach the read roots; writes and edits only the draft.
    expect(deniedCall(roots, 'read', { file_path: path.join(other, 'faces', 'list.ts') })).toBe(
      undefined,
    )
    expect(deniedCall(roots, 'read_image', { file_path: 'escape/key.txt' })).toMatch(
      /outside what you may read/,
    )
    expect(deniedCall(roots, 'grep', { pattern: 'x', path: other })).toBeUndefined()
    expect(deniedCall(roots, 'glob', { pattern: '*', path: outside })).toMatch(
      /outside what you may read/,
    )
    expect(deniedCall(roots, 'write', { file_path: 'faces/new.ts', content: '' })).toBeUndefined()
    expect(deniedCall(roots, 'write', { file_path: path.join(other, 'x.ts') })).toMatch(
      /outside your draft directory/,
    )
    expect(deniedCall(roots, 'edit', { file_path: 'node_modules/pkg/index.js' })).toMatch(
      /outside your draft directory/,
    )
    expect(deniedCall(roots, 'write', { file_path: path.join(os.tmpdir(), 'x.txt') })).toMatch(
      /outside your draft directory/,
    )
  })

  it('leaves a call with no usable path to the tool, and any other tool alone', () => {
    // A search with no `path` runs in the session's cwd: the draft.
    expect(deniedCall(roots, 'grep', { pattern: 'x' })).toBeUndefined()
    expect(deniedCall(roots, 'glob', { pattern: '*', path: '  ' })).toBeUndefined()
    expect(deniedCall(roots, 'read', { file_path: 42 })).toBeUndefined()
    expect(deniedCall(roots, 'read', undefined)).toBeUndefined()
    expect(deniedCall(roots, 'validate_app', { file_path: outside })).toBeUndefined()
  })
})
