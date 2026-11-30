/**
 * What every drafts suite shares, whichever package it lives in: the dev
 * composition behind a stand-in `dsh plugin add`, an author's checkout of the
 * fixture app outside the repo, and a read of what one instance serves.
 *
 * The one stand-in is the launcher ({@link writeFakeDsh}): pnpm is a network
 * install, not a unit. Everything else is the real composition.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bootTestHost, TEST_PROFILE, type TestHost } from './boot.ts'
import { fixtureAppDir } from './fixture.ts'
import { tempHome } from './home.ts'

/** The fixture app's id. */
export const FIXTURE_APP_ID = 'test-app'
/** The component id of the button {@link fixtureCheckout} adds to `notes-list`. */
export const ADD_BUTTON = 'add_btn'

/**
 * A stand-in for the `dsh plugin --profile <p> add <spec>` launcher.
 *
 * The real command shells out to pnpm. What a test needs is the RESULT, as
 * pnpm 11.3 leaves it:
 *
 *  - a local directory → the manifest records `link:<dir>` and `node_modules`
 *    gets a junction to it (P5);
 *  - a `git+file://<dir>` spec → the manifest records the spec VERBATIM and
 *    `node_modules` gets a copy; re-adding it changes nothing in the manifest.
 *
 * Each call appends its spec to `<home>/fake-dsh.log`. Nothing about the
 * installer's own behaviour is stubbed.
 *
 * @param home - the harness home to write it into.
 * @returns the absolute script path, for the installer row's `dshBin`.
 */
export function writeFakeDsh(home: string): string {
  const bin = path.join(home, 'fake-dsh.mjs')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(
    bin,
    `import fs from 'node:fs'
     import path from 'node:path'
     import { fileURLToPath } from 'node:url'
     const args = process.argv.slice(2)
     if (args[0] !== 'plugin') { console.error('unexpected: ' + args.join(' ')); process.exit(2) }
     const profile = args[args.indexOf('--profile') + 1]
     const spec = args[args.indexOf('add') + 1]
     fs.appendFileSync(${JSON.stringify(path.join(home, 'fake-dsh.log'))}, spec + '\\n')
     const git = spec.startsWith('git+file:')
     const src = git ? fileURLToPath(spec.slice('git+'.length)) : spec
     const dir = path.join(process.env.DSH_HOME ?? '', 'profiles', profile)
     const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'))
     const manifestPath = path.join(dir, 'package.json')
     const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
     manifest.dependencies = { ...manifest.dependencies, [pkg.name]: git ? spec : 'link:' + src }
     fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
     const dest = path.join(dir, 'node_modules', ...pkg.name.split('/'))
     fs.mkdirSync(path.dirname(dest), { recursive: true })
     if (git) {
       fs.rmSync(dest, { recursive: true, force: true })
       fs.cpSync(src, dest, { recursive: true })
     } else if (!fs.existsSync(dest)) {
       fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir')
     }
     console.log('added ' + pkg.name)\n`,
    'utf8',
  )
  return bin
}

/**
 * Boot `moumantai-test` as a `MOUMANTAI_DEV=1` host: `mmt-drafts` and the dev
 * watcher mounted, the device server in dev mode (a test patch replaces the
 * row's whole `config:` block, so its `pairingRequired: false` is restated),
 * and the installer behind {@link writeFakeDsh}. Pass the same `home` (kept)
 * to boot it again, as after a restart.
 *
 * @param home - the harness home; a fresh temp home by default.
 * @param keepHome - keep `home` when this host disposes (the first boot of a restart).
 */
export async function bootDevHost(home = tempHome(), keepHome = false): Promise<TestHost> {
  return await bootTestHost({
    home,
    keepHome,
    env: { MOUMANTAI_DEV: '1' },
    patch: [
      { id: 'mmt-device-server', config: { pairingRequired: false, devMode: true } },
      {
        id: 'mmt-installer',
        config: {
          presetRoot: path.join(home, 'moumantai', 'presets'),
          includeRow: 'mmt-apps-include',
          profile: TEST_PROFILE,
          dshBin: writeFakeDsh(home),
          installTimeoutMs: 120_000,
        },
      },
    ],
  })
}

/**
 * The author's checkout of the fixture, in a temp directory outside the repo
 * (so the dev watcher never touches repo fixtures): the fixture plus one
 * tappable button wired to `add_note`, and a `node_modules` of its own for a
 * draft to link to.
 *
 * @param temps - collects the directory to remove after the test.
 * @returns the checkout's package directory.
 */
export function fixtureCheckout(temps: string[]): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mmt-draft-src-')), FIXTURE_APP_ID)
  temps.push(path.dirname(dir))
  fs.cpSync(fixtureAppDir, dir, { recursive: true })
  const face = path.join(dir, 'faces', 'notes-list.ts')
  const source = fs.readFileSync(face, 'utf8')
  const edited = source
    .replace(
      "import { scaffold, column, text, pathRef } from '@moumantai/app/ui'",
      "import { scaffold, column, text, button, pathRef } from '@moumantai/app/ui'",
    )
    .replace(
      "column('content', ['count_label'])",
      `column('content', ['count_label', '${ADD_BUTTON}'])`,
    )
    .replace(
      "text('count_label', pathRef('/total')),",
      `text('count_label', pathRef('/total')),
    button('${ADD_BUTTON}', 'Add note', { action: { tool: 'add_note', args: { content: 'from a tap' } } }),`,
    )
  if (edited === source) throw new Error('fixture edit did not apply; the face changed shape')
  fs.writeFileSync(face, edited, 'utf8')
  const marker = path.join(dir, 'node_modules', 'marker')
  fs.mkdirSync(marker, { recursive: true })
  fs.writeFileSync(path.join(marker, 'package.json'), '{"name":"marker"}', 'utf8')
  return dir
}

/** A source edit a preview must pick up: `notes-list` reports 42 more. */
export function editFixtureFace(dir: string): void {
  const file = path.join(dir, 'faces', 'notes-list.ts')
  const source = fs.readFileSync(file, 'utf8')
  const edited = source.replace('total: agg?.total ?? 0', 'total: (agg?.total ?? 0) + 42')
  if (edited === source) throw new Error('fixture edit did not apply; the face changed shape')
  fs.writeFileSync(file, edited, 'utf8')
}

/**
 * The two planes {@link resolvedTotal} reads, structurally — this package does
 * not import the runtime, and a booted host's `ctx` satisfies it.
 */
export interface InstanceReader {
  mmtActivator: { lease(key: string, kind: 'view'): Promise<{ release(): void }> }
  mmtFaces: { resolved(key: string, faceId: string): { data: Record<string, unknown> } | undefined }
}

/**
 * What `notes-list` resolves on one instance (the live app or a preview).
 *
 * A `view` lease is refused (`APP_UPDATING`) while the instance is mid-update.
 * Under `MOUMANTAI_DEV=1` a promote's mirror into the checkout also trips the
 * dev watcher, whose rebuild of the same source runs right after the promote's
 * own update — so a read that lands in it waits it out and asks again.
 *
 * @param ctx - a booted host's root context.
 * @param key - the activator key: an app id or `draft.<id>`.
 */
export async function resolvedTotal(ctx: InstanceReader, key: string): Promise<unknown> {
  const deadline = Date.now() + 60_000
  for (;;) {
    let lease
    try {
      lease = await ctx.mmtActivator.lease(key, 'view')
    } catch (error) {
      const updating = (error as { code?: unknown } | null)?.code === 'APP_UPDATING'
      if (!updating || Date.now() > deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, 50))
      continue
    }
    try {
      return ctx.mmtFaces.resolved(key, 'notes-list')?.data['total']
    } finally {
      lease.release()
    }
  }
}
