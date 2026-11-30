/**
 * How `app install <src>` classifies its positional.
 *
 * The README's own quick start is `moumantai app install apps/spend-tracker`,
 * and it used to fail: a bare relative path is pnpm's git shorthand, so the
 * install tried to clone `github:apps/spend-tracker` over ssh. The rule now is
 * that such a token is a path only when the directory is really there, which is
 * what lets a git spec and a package name keep passing through untouched.
 *
 * Every case here stays clear of the registry round trip: each token contains a
 * separator, so `looksLikeRegistryId` rejects it and no catalog is consulted.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import { runCli, recordingIo, EXIT_OK } from '../src/index.ts'
import { startFakeAdmin, type FakeAdmin } from './support/fake-admin.ts'

let admin: FakeAdmin | undefined

/** The `src` the CLI asked the host to install. */
function installedSrc(seen: FakeAdmin['seen']): unknown {
  const post = seen.find((r) => r.method === 'POST' && r.url === '/admin/apps')
  return (post?.body as { src?: unknown } | undefined)?.src
}

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

describe('app install target classification', () => {
  it('resolves a bare relative path when that directory exists', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const source = path.join(home, 'apps', 'spend-tracker')
    mkdirSync(source, { recursive: true })
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'install', 'apps/spend-tracker'], io)).toBe(EXIT_OK)

    // Absolute, and the directory the user meant — not a github shorthand.
    expect(installedSrc(admin.seen)).toBe(source)
  })

  it('passes a look-alike git spec through when no such directory exists', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'install', 'owner/repo'], io)).toBe(EXIT_OK)

    // Untouched: pnpm still gets to read it as a git shorthand.
    expect(installedSrc(admin.seen)).toBe('owner/repo')
  })

  it('never claims a scheme-prefixed spec', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    // The registry lane builds exactly this shape, `%26` and all, so it has to
    // survive untouched. A colon cannot open a Windows directory name anyway.
    const spec = 'github:owner/repo#v2-sdk%26path:/spend-tracker'
    expect(await runCli(['app', 'install', spec], io)).toBe(EXIT_OK)

    expect(installedSrc(admin.seen)).toBe(spec)
  })

  it('still resolves the explicit relative form when nothing is there', async () => {
    admin = await startFakeAdmin()
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, cwd: home })

    expect(await runCli(['app', 'install', './missing-app'], io)).toBe(EXIT_OK)

    // `./x` is a path whether or not it exists, so the host reports a missing
    // directory rather than pnpm reporting a failed clone.
    expect(installedSrc(admin.seen)).toBe(path.join(home, 'missing-app'))
  })
})
