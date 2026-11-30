/**
 * `moumantai start` / `moumantai dev`.
 *
 * The spawner is injected, so this asserts the one thing the command decides —
 * the argv and the environment the host is launched with — without leaving a
 * `dsh` process behind. The difference between the two verbs is a single
 * environment variable, and that variable is what the `mmt-dev-watch` row's
 * `disabled:` expression reads, so it is worth a test of its own.
 */
import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  recordingIo,
  runStart,
  runningHost,
  EXIT_ERROR,
  EXIT_UNAVAILABLE,
  type Spawner,
} from '../src/index.ts'

interface Launch {
  args: string[]
  opts: SpawnOptions
}

/** A child that never really runs: the test decides when and how it exits. */
function fakeSpawner(exitWith: { code?: number | null; signal?: NodeJS.Signals } = { code: 0 }): {
  spawner: Spawner
  launches: Launch[]
} {
  const launches: Launch[] = []
  const spawner: Spawner = (args, opts) => {
    launches.push({ args, opts })
    const child = new EventEmitter() as EventEmitter & {
      killed: boolean
      kill(signal?: NodeJS.Signals): boolean
    }
    child.killed = false
    child.kill = () => {
      child.killed = true
      return true
    }
    setImmediate(() => child.emit('exit', exitWith.code ?? null, exitWith.signal ?? null))
    return child as unknown as ChildProcess
  }
  return { spawner, launches }
}

describe('moumantai start', () => {
  it('spawns `dsh --profile <p>` with inherited stdio and no dev flag', async () => {
    const { spawner, launches } = fakeSpawner({ code: 0 })
    const io = recordingIo({ env: { DSH_HOME: 'D:/nowhere' } })

    expect(await runStart(io, ['--profile', 'demo'], { spawner })).toBe(0)

    expect(launches).toHaveLength(1)
    expect(launches[0]?.args).toEqual(['--profile', 'demo'])
    expect(launches[0]?.opts.stdio).toBe('inherit')
    // `spawnDsh` lays `opts.env` over the CLI's own environment, so a
    // `MOUMANTAI_DEV=1` exported in the shell must be cleared, not inherited.
    const env = { MOUMANTAI_DEV: '1', ...launches[0]?.opts.env }
    expect(env.MOUMANTAI_DEV).toBeUndefined()
  })

  it('defaults to the `moumantai` profile', async () => {
    const { spawner, launches } = fakeSpawner()
    await runStart(recordingIo({ env: {} }), [], { spawner })
    expect(launches[0]?.args).toEqual(['--profile', 'moumantai'])
  })

  it('honours MOUMANTAI_PROFILE from the environment', async () => {
    const { spawner, launches } = fakeSpawner()
    await runStart(recordingIo({ env: { MOUMANTAI_PROFILE: 'staging' } }), [], { spawner })
    expect(launches[0]?.args).toEqual(['--profile', 'staging'])
  })

  it('exits with the host exit code', async () => {
    const { spawner } = fakeSpawner({ code: 7 })
    expect(await runStart(recordingIo({ env: {} }), [], { spawner })).toBe(7)
  })

  it('reports a launcher that could not start', async () => {
    const io = recordingIo({ env: {} })
    const spawner: Spawner = () => {
      const child = new EventEmitter() as EventEmitter & { killed: boolean; kill(): boolean }
      child.killed = false
      child.kill = () => true
      setImmediate(() => child.emit('error', new Error('ENOENT dsh')))
      return child as unknown as ChildProcess
    }
    expect(await runStart(io, [], { spawner })).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('failed to start the host')
  })
})

describe('Ctrl-C while the host runs', () => {
  /** A host that runs until the test ends it, recording the signals it was sent. */
  function runningChild(): { spawner: Spawner; sent: string[]; exit(code: number): void } {
    const sent: string[] = []
    const child = new EventEmitter() as EventEmitter & {
      killed: boolean
      kill(signal?: NodeJS.Signals): boolean
    }
    child.killed = false
    child.kill = (signal) => {
      sent.push(signal ?? 'SIGTERM')
      return true
    }
    return {
      spawner: () => child as unknown as ChildProcess,
      sent,
      exit: (code) => child.emit('exit', code, null),
    }
  }

  async function ctrlC(platform: NodeJS.Platform): Promise<string[]> {
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: platform })
    try {
      const host = runningChild()
      const run = runStart(recordingIo({ env: {} }), [], { spawner: host.spawner })
      await new Promise((resolve) => setImmediate(resolve))
      process.emit('SIGINT')
      host.exit(0)
      expect(await run).toBe(0)
      return host.sent
    } finally {
      Object.defineProperty(process, 'platform', real)
    }
  }

  it('forwards SIGINT to the host on POSIX', async () => {
    expect(await ctrlC('linux')).toEqual(['SIGINT'])
  })

  it('on Windows waits for the host, which got the console Ctrl-C itself, instead of killing it', async () => {
    // `kill()` on win32 is TerminateProcess: the host would die mid-dispose,
    // with its session log and databases open.
    expect(await ctrlC('win32')).toEqual([])
  })
})

describe('moumantai dev', () => {
  it('sets MOUMANTAI_DEV=1, which is what the mmt-dev-watch row is gated on', async () => {
    const { spawner, launches } = fakeSpawner()
    await runStart(recordingIo({ env: {} }), ['--profile', 'demo'], { spawner, dev: true })
    expect(launches[0]?.args).toEqual(['--profile', 'demo'])
    expect(launches[0]?.opts.env).toEqual({ MOUMANTAI_DEV: '1' })
  })
})

describe('one host per $DSH_HOME (R4 M10)', () => {
  const homes: string[] = []
  let server: Server | undefined

  afterEach(async () => {
    if (server !== undefined) await new Promise<void>((r) => server?.close(() => r()))
    server = undefined
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  /**
   * A home whose `admin.json` names `pid` and a `/healthz` that answers `ok`.
   * `answer: false` gives the crash case: the file is there, nothing listens.
   */
  async function seedHome(options: { pid: number; answer: boolean }): Promise<string> {
    const home = mkdtempSync(path.join(os.tmpdir(), 'mmt-start-'))
    homes.push(home)
    let port = 1
    if (options.answer) {
      server = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, pid: options.pid, uptimeMs: 5, devicePort: 3000 }))
      })
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('no bind')
      port = address.port
    }
    mkdirSync(path.join(home, 'moumantai'), { recursive: true })
    writeFileSync(
      path.join(home, 'moumantai', 'admin.json'),
      JSON.stringify({
        url: `http://127.0.0.1:${String(port)}`,
        token: 'f'.repeat(64),
        pid: options.pid,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    )
    return home
  }

  it('refuses to start a second host: live pid AND a healthz that answers', async () => {
    // `process.pid` is the live pid, and the server answers -- both signals, so
    // the home is genuinely taken.
    const home = await seedHome({ pid: process.pid, answer: true })
    const { spawner, launches } = fakeSpawner()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runStart(io, [], { spawner })).toBe(EXIT_UNAVAILABLE)
    expect(launches).toHaveLength(0)
    const err = io.stderr.join('\n')
    expect(err).toContain('a Moumantai host is already running')
    expect(err).toContain(String(process.pid))
    expect(err).toContain('One process per $DSH_HOME')
  })

  it('starts anyway when the endpoint file is stale: nothing answers healthz', async () => {
    // The crash case. Refusing on the file alone would make a home permanently
    // unstartable after one hard kill.
    const home = await seedHome({ pid: process.pid, answer: false })
    const { spawner, launches } = fakeSpawner()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runStart(io, [], { spawner })).toBe(0)
    expect(launches).toHaveLength(1)
    expect(await runningHost(io)).toBeUndefined()
  })

  it('starts anyway when the pid is dead, even if something answers that port', async () => {
    // A recycled port with a dead pid is not our host. Requiring BOTH signals is
    // what keeps an unrelated listener from blocking a free home.
    const home = await seedHome({ pid: 0x7ffffffe, answer: true })
    const { spawner, launches } = fakeSpawner()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runStart(io, [], { spawner })).toBe(0)
    expect(launches).toHaveLength(1)
  })

  it('starts on a home that has no endpoint file at all', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'mmt-start-'))
    homes.push(home)
    const { spawner, launches } = fakeSpawner()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runStart(io, [], { spawner })).toBe(0)
    expect(launches).toHaveLength(1)
  })
})
