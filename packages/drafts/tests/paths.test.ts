/**
 * Where a draft worktree lives, and who decides.
 *
 * The bug this pins: `draftsRoot()` defaulted to `process.env.DSH_HOME ?? ''`,
 * so a host started without the variable set produced the RELATIVE path
 * `moumantai/drafts` and created worktrees under whatever the process's working
 * directory happened to be — then promoted an app from there.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { Config, DraftsRuntime, draftsRoot, sourcesRoot } from '../src/index.ts'

const temp: string[] = []
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-drafts-'))
  temp.push(dir)
  return dir
}

let previousHome: string | undefined
let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  previousHome = undefined
  for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** The two services `DraftsRuntime` injects, reduced to what it reads. */
class StubControlStore extends Service {
  readonly domain = {
    table: () => ({ put: async () => {}, get: () => undefined }),
  } as never
  constructor(context: Context) {
    super(context, 'mmtControlStore')
  }
}

async function mount(config?: { draftsRoot?: string }): Promise<DraftsRuntime> {
  const root = new Context()
  ctx = root
  new StubControlStore(root)
  root.provide('mmtInstaller', {} as never)
  root.provide('mmtBuilds', {} as never)
  root.provide('mmtAgentBinding', { registerEditWorld: () => () => {} } as never)
  return new DraftsRuntime(root, config)
}

describe('draftsRoot', () => {
  it('is `<home>/moumantai/drafts` for an explicit home', () => {
    expect(draftsRoot('/tmp/dsh')).toBe(path.join('/tmp/dsh', 'moumantai', 'drafts'))
  })

  it('puts promoted new-app sources under `<home>/moumantai/sources`', () => {
    expect(sourcesRoot('/tmp/dsh')).toBe(path.join('/tmp/dsh', 'moumantai', 'sources'))
  })

  it('resolves the harness home rather than reading DSH_HOME raw', () => {
    previousHome = process.env.DSH_HOME
    const home = tempDir()
    process.env.DSH_HOME = home
    expect(draftsRoot()).toBe(path.join(home, 'moumantai', 'drafts'))
  })

  it('is ABSOLUTE even with no DSH_HOME set — never relative to the cwd', () => {
    previousHome = process.env.DSH_HOME
    delete process.env.DSH_HOME
    const resolved = draftsRoot()
    expect(path.isAbsolute(resolved)).toBe(true)
    expect(resolved.endsWith(path.join('moumantai', 'drafts'))).toBe(true)
    expect(resolved).not.toBe(path.join('moumantai', 'drafts'))
  })
})

describe('the mmt-drafts row', () => {
  it('accepts an empty config and falls back to the resolved home', async () => {
    previousHome = process.env.DSH_HOME
    const home = tempDir()
    process.env.DSH_HOME = home
    const drafts = await mount()
    expect(drafts.dirRoot).toBe(path.join(home, 'moumantai', 'drafts'))
    expect(fs.existsSync(drafts.dirRoot)).toBe(true)
  })

  it('honours a configured draftsRoot, resolved to absolute', async () => {
    const root = path.join(tempDir(), 'elsewhere')
    const drafts = await mount({ draftsRoot: root })
    expect(drafts.dirRoot).toBe(root)
    expect(drafts.dir('abc')).toBe(path.join(root, 'abc'))
    expect(fs.existsSync(root)).toBe(true)
  })

  it('declares a Standard Schema Config that tolerates a config-less row', () => {
    expect(Config.parse(undefined)).toEqual({})
    expect(Config.parse({ draftsRoot: '/x' })).toEqual({ draftsRoot: '/x' })
  })
})
