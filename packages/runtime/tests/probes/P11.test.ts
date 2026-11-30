/**
 * P11 as a DSH-bump tripwire.
 *
 * The probe answered: a row `fiber.update(config)` reaches `restart()`, which
 * disposes the whole subtree the row's `apply` created, re-runs `apply`, and
 * lets the new child import the NEW artifact URL — in the strict order
 * `CHILD-DISPOSE(old)` → `apply` → `CHILD-ACTIVATE(new)`, with no overlap. A
 * rewritten artifact at the SAME URL is served stale from the ESM module
 * cache, which is why artifact filenames must be content-hashed.
 *
 * Every one of those facts is load-bearing for the app row + data plane, and
 * every one is core `cordis@4.0.2` fiber semantics that a version bump could
 * change silently. This is the assertion, not the probe's scaffolding.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function artifactDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-'))
  temps.push(dir)
  return dir
}

/** Write an ESM module exporting `VERSION`, and return its `file://` URL. */
function writeArtifact(dir: string, name: string, version: string): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, `export const VERSION = ${JSON.stringify(version)}\n`, 'utf8')
  // P11 caveat: a bare `D:\...` path is not a valid import specifier.
  return pathToFileURL(file).href
}

interface HostConfig {
  artifact: string
}

describe('P11 — row config update recreates the lazy child', () => {
  it('disposes the old child before apply re-runs, then activates the new one', async () => {
    const dir = artifactDir()
    const v1 = writeArtifact(dir, 'art-aaa1111.js', 'v1')
    const v2 = writeArtifact(dir, 'art-bbb2222.js', 'v2')
    const log: string[] = []

    const child = {
      name: 'p11-child',
      async apply(ctx: Context, config: HostConfig) {
        const mod = (await import(config.artifact)) as { VERSION: string }
        log.push(`CHILD-ACTIVATE ${mod.VERSION}`)
        ctx.effect(() => () => log.push(`CHILD-DISPOSE ${mod.VERSION}`))
      },
    }
    const host = {
      name: 'p11-host',
      apply(ctx: Context, config: HostConfig) {
        log.push(`HOST-APPLY ${path.basename(config.artifact)}`)
        ctx.effect(() => () => log.push('HOST-DISPOSE'))
        // The child fiber is an effect of the host's fiber — which is what
        // makes a host restart tear the child down first.
        ctx.plugin(child, config)
      },
    }

    const ctx = new Context()
    const fiber = await ctx.plugin(host, { artifact: v1 })
    // Awaiting the PARENT does not wait for an async child (the probe's
    // test-authoring trap); wait for the child's own activation instead.
    await waitForLog(log, 'CHILD-ACTIVATE v1')

    await fiber.update({ artifact: v2 })
    await waitForLog(log, 'CHILD-ACTIVATE v2')

    expect(log).toEqual([
      'HOST-APPLY art-aaa1111.js',
      'CHILD-ACTIVATE v1',
      'HOST-DISPOSE',
      'CHILD-DISPOSE v1',
      'HOST-APPLY art-bbb2222.js',
      'CHILD-ACTIVATE v2',
    ])
    // No overlap window: the old generation is fully gone before the new one
    // opens, so a singleton resource (a sqlite handle, a registered face)
    // cannot collide on a config swap.
    expect(log.indexOf('CHILD-DISPOSE v1')).toBeLessThan(log.indexOf('CHILD-ACTIVATE v2'))
    await ctx.fiber.dispose()
  })

  it('serves a rewritten artifact at the same URL stale — hashes are mandatory', async () => {
    const dir = artifactDir()
    const stable = writeArtifact(dir, 'art-same.js', 'v1')
    const versions: string[] = []

    const child = {
      name: 'p11-stale-child',
      async apply(_ctx: Context, config: HostConfig) {
        const mod = (await import(config.artifact)) as { VERSION: string }
        versions.push(mod.VERSION)
      },
    }
    const host = {
      name: 'p11-stale-host',
      apply(ctx: Context, config: HostConfig) {
        ctx.plugin(child, config)
      },
    }

    const ctx = new Context()
    const fiber = await ctx.plugin(host, { artifact: stable })
    await waitForCount(versions, 1)

    fs.writeFileSync(
      path.join(dir, 'art-same.js'),
      `export const VERSION = 'v2-REWRITTEN'\n`,
      'utf8',
    )
    await fiber.restart()
    await waitForCount(versions, 2)
    expect(versions).toEqual(['v1', 'v1'])

    // The same new content under a content-hashed name imports fresh.
    const hashed = writeArtifact(dir, 'art-same-9f3c21.js', 'v2-REWRITTEN')
    await fiber.update({ artifact: hashed })
    await waitForCount(versions, 3)
    expect(versions).toEqual(['v1', 'v1', 'v2-REWRITTEN'])
    await ctx.fiber.dispose()
  })

  it('a bare fiber.update always restarts; the DIFF lives in the loader', async () => {
    let applies = 0
    const host = {
      name: 'p11-noop-host',
      apply(_ctx: Context, _config: HostConfig) {
        applies += 1
      },
    }
    const ctx = new Context()
    const fiber = await ctx.plugin(host, { artifact: 'file:///same.js' })
    expect(applies).toBe(1)

    // Measured 2026-09-06 at cordis@4.0.2: `Fiber.update()` restarts even for a
    // deep-equal config. The early return P11 recorded belongs to the LOADER's
    // `Entry.update`, which diffs the row options first — so an installer that
    // writes an identical row through `ctx.loader.update` gets no restart, and
    // `AppActivator.update()` therefore also accepts "the registration I
    // already hold already equals `next`" as the row having come back.
    await fiber.update({ artifact: 'file:///same.js' })
    expect(applies).toBe(2)

    await fiber.restart()
    expect(applies).toBe(3)
    await ctx.fiber.dispose()
  })
})

async function waitForLog(log: string[], entry: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!log.includes(entry)) {
    if (Date.now() >= deadline) throw new Error(`never saw ${entry}; log = ${log.join(' | ')}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function waitForCount(values: unknown[], count: number, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (values.length < count) {
    if (Date.now() >= deadline) throw new Error(`never reached ${String(count)} entries`)
    await new Promise((r) => setTimeout(r, 5))
  }
}
