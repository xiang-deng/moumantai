/**
 * `runDsh` — the installer's spawn of the `dsh` launcher.
 *
 * The launcher forwards to pnpm, so what a timeout has to stop is a process
 * TREE: killing only the launcher orphans pnpm, which still holds the pipes the
 * call is reading, so `close` never fires and the install never settles. The
 * fake launchers here stand in for that tree with a grandchild that never exits
 * and inherits stdout.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DshCommandError, DshTimeoutError, runDsh } from '../src/install/dsh-cli.ts'

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** A fake launcher in a temp dir; `script` is handed a file to leave its child's pid in. */
function fakeDsh(script: (pidFile: string) => string): { bin: string; pidFile: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-run-dsh-'))
  temps.push(dir)
  const bin = path.join(dir, 'fake-dsh.mjs')
  const pidFile = path.join(dir, 'pnpm.pid')
  fs.writeFileSync(bin, script(pidFile), 'utf8')
  return { bin, pidFile }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function eventually(check: () => boolean, ms = 5_000): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (check()) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return check()
}

/** A "pnpm" that never exits and keeps the launcher's stdout open. */
const PNPM = (pidFile: string, detached: boolean) => `
  import { spawn } from 'node:child_process'
  import fs from 'node:fs'
  const pnpm = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'inherit',
    detached: ${String(detached)},
  })
  pnpm.unref()
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(pnpm.pid))
  console.log('Progress: resolved 1, reused 0, downloaded 0, added 0')
`

describe('runDsh', () => {
  it('kills the whole tree on timeout and rejects with a timeout naming the command', async () => {
    // The launcher waits on its pnpm forever, the way a wedged install does. On
    // Windows the pnpm is detached: a plain child dies with the launcher there
    // (libuv puts it in the launcher's kill-on-close job object), so only one
    // outside that job shows whether the TREE is killed. On POSIX a plain child
    // is enough — killing the launcher alone orphans it.
    const { bin, pidFile } = fakeDsh(
      (f) => `${PNPM(f, process.platform === 'win32')}\nsetInterval(() => {}, 1000)\n`,
    )

    const started = Date.now()
    const error = await runDsh(['plugin', '--profile', 'p', 'add', 'x'], {
      dshBin: bin,
      timeoutMs: 1_500,
    }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(DshTimeoutError)
    expect((error as DshTimeoutError).code).toBe('DSH_COMMAND_TIMEOUT')
    expect((error as Error).message).toContain('dsh plugin --profile p add x')
    expect((error as Error).message).toContain('1.5s')
    expect((error as Error).message).toContain('Progress: resolved 1')
    expect(Date.now() - started).toBeLessThan(8_000)

    const pnpm = Number(fs.readFileSync(pidFile, 'utf8'))
    expect(await eventually(() => !alive(pnpm))).toBe(true)
  }, 20_000)

  it('settles when the launcher exits even if a grandchild still holds its stdout', async () => {
    // The launcher is done; something it started outlives it with the pipe.
    const { bin, pidFile } = fakeDsh((f) => `${PNPM(f, true)}\nprocess.exit(0)\n`)
    try {
      await expect(
        runDsh(['plugin', 'add', 'x'], { dshBin: bin, timeoutMs: 15_000 }),
      ).resolves.toContain('Progress: resolved 1')
    } finally {
      try {
        process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
  }, 20_000)

  it('still resolves with the output on exit 0 and rejects with the exit code otherwise', async () => {
    const ok = fakeDsh(() => "console.log('one'); console.error('two')")
    const out = await runDsh(['plugin', 'add', 'x'], { dshBin: ok.bin })
    expect(out).toContain('one')
    expect(out).toContain('two')

    const bad = fakeDsh(() => "console.error('ERR_PNPM_X boom'); process.exit(3)")
    const error = await runDsh(['plugin', 'add', 'y'], { dshBin: bad.bin }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DshCommandError)
    expect((error as DshCommandError).exitCode).toBe(3)
    expect((error as DshCommandError).output).toContain('ERR_PNPM_X boom')
  }, 20_000)
})
