/**
 * The `moumantai` bin runs however it is launched.
 *
 * A package manager never runs `lib/bin.js` at its real path: pnpm's
 * `node_modules/@moumantai/cli` is a link into its store, and npm's `.bin`
 * entries are symlinks on POSIX. Node resolves the main module to its real path
 * (`import.meta.url`) while `process.argv[1]` keeps the link, so an "am I the
 * entry module" comparison between the two made every such launch exit 0
 * having done nothing. Runs the BUILT bin (`host:test` builds first).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO_ROOT, USAGE } from '../src/index.ts'

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** `node <bin> --help`, through `bin` as given. */
function help(bin: string): { status: number | null; stdout: string } {
  const run = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', timeout: 60_000 })
  return { status: run.status, stdout: run.stdout }
}

describe('moumantai bin entry', () => {
  const cliDir = path.join(REPO_ROOT, 'packages', 'cli')
  const firstLine = USAGE.split('\n')[0]!

  it('prints the usage when run at its real path', () => {
    const run = help(path.join(cliDir, 'lib', 'bin.js'))
    expect(run.status).toBe(0)
    expect(run.stdout).toContain(firstLine)
  })

  it('prints the usage when run through a link to the package, as pnpm and npx do', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-bin-'))
    temps.push(dir)
    const link = path.join(dir, 'cli')
    // A directory junction needs no privilege on Windows; a dir symlink elsewhere.
    fs.symlinkSync(cliDir, link, process.platform === 'win32' ? 'junction' : 'dir')

    const run = help(path.join(link, 'lib', 'bin.js'))
    expect(run.status).toBe(0)
    expect(run.stdout).toContain(firstLine)
  })
})
