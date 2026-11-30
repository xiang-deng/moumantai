/**
 * `moumantai init` on a throwaway `$DSH_HOME`.
 *
 * The three cases that matter are the three ways a profile can already exist:
 * not at all, initialized by an earlier `moumantai init`, and initialized by
 * some *other* DSH product. The last one is refused untouched: the kernel is a
 * complete tree that cannot compose with another product's bundle, and
 * Moumantai shares that product's home (keys, logins, settings, model) without
 * sharing its profile.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import {
  BUNDLES,
  EXIT_ERROR,
  EXIT_OK,
  initMoumantaiProfile,
  recordingIo,
  repoCheckout,
  runCli,
  REPO_ROOT,
} from '../src/index.ts'

afterEach(() => {
  removeHomes()
})

function manifestOf(profileDir: string): {
  dsh?: { profile?: { bundles?: string[] } }
  [key: string]: unknown
} {
  return JSON.parse(readFileSync(path.join(profileDir, 'package.json'), 'utf8')) as ReturnType<
    typeof manifestOf
  >
}

/** Every file under `root`, by relative path, with its bytes. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = path.join(entry.parentPath, entry.name)
    out[path.relative(root, file)] = readFileSync(file).toString('base64')
  }
  return out
}

/** A profile the way another DSH product (or a bare `dsh plugin`) leaves one: `dsh-base` first. */
function foreignProfile(home: string, name: string): string {
  const dir = path.join(home, 'profiles', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: `dsh-profile-${name}`,
        private: true,
        dependencies: {},
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
            patchReload: 'live',
          },
        },
      },
      undefined,
      2,
    ),
    'utf8',
  )
  writeFileSync(path.join(dir, 'cordis.patch.yml'), '[]\n', 'utf8')
  return dir
}

describe('initMoumantaiProfile', () => {
  it('creates everything the composition needs on a fresh home', () => {
    const home = tempHome()
    const dir = path.join(home, 'profiles', 'moumantai')

    const result = initMoumantaiProfile(dir)

    expect(result.created).toBe(true)
    expect(result.addedBundles).toEqual([])
    expect(manifestOf(dir).dsh?.profile?.bundles).toEqual([...BUNDLES])

    // pnpm 11 fails the install on an unapproved build script, pnpm 10 skips
    // it silently (P15/P5): both keys carry the answers.
    const workspace = readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')
    expect(workspace).toContain('allowBuilds:\n  better-sqlite3: true\n  esbuild: true\n')
    expect(workspace).toContain('onlyBuiltDependencies:\n  - better-sqlite3\n  - esbuild\n')

    // `cordis:include` writes apps.cordis.yml here but never creates the dir.
    expect(existsSync(path.join(dir, 'moumantai'))).toBe(true)

    // `dsh-agent-presets` is configured with `default: mmt-home`; a missing
    // default preset fails every agent mount (P1).
    expect(readFileSync(path.join(result.presetDir, 'agent.cordis.yml'), 'utf8')).toBe('[]\n')
    expect(readFileSync(path.join(result.presetDir, 'preset.yml'), 'utf8')).toContain(
      'Moumantai Home',
    )
    expect(result.presetDir).toBe(path.join(home, 'moumantai', 'presets', 'mmt-home'))
    // The edit agent's `mmt-edit` ships inside `@moumantai/drafts`; init no
    // longer writes a user-owned copy that could shadow it.
    expect(existsSync(path.join(home, 'moumantai', 'presets', 'mmt-edit'))).toBe(false)

    // Running out of the checkout, so the profile tree resolves host packages.
    expect(result.linkedCheckout).toBe(REPO_ROOT)
    expect(result.linked).toContain('@moumantai/runtime')
    const link = path.join(home, 'profiles', 'node_modules', '@moumantai', 'runtime')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
  })

  it('is idempotent: a second run adds nothing', () => {
    const home = tempHome()
    const dir = path.join(home, 'profiles', 'moumantai')
    initMoumantaiProfile(dir)
    const before = readFileSync(path.join(dir, 'package.json'), 'utf8')

    const again = initMoumantaiProfile(dir)

    expect(again.created).toBe(false)
    expect(again.addedBundles).toEqual([])
    expect(again.linked).toEqual([])
    expect(again.wroteBuiltDependencies).toBe(false)
    expect(readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe(before)
  })

  it('refuses a profile that composes another product, and leaves the home byte-identical', () => {
    const home = tempHome()
    const dir = foreignProfile(home, 'web')
    const before = snapshot(home)

    expect(() => initMoumantaiProfile(dir)).toThrow(/needs its own profile/)
    expect(() => initMoumantaiProfile(dir)).toThrow('@deepseek-ai/dsh-base')

    // Nothing written: not the manifest, not pnpm-workspace.yaml, not the
    // presets beside the profile, not the checkout links.
    expect(snapshot(home)).toEqual(before)
    expect(existsSync(path.join(home, 'moumantai'))).toBe(false)
    expect(existsSync(path.join(home, 'profiles', 'node_modules'))).toBe(false)
  })

  it('re-runs on an existing Moumantai profile, keeping its own keys', () => {
    const home = tempHome()
    const dir = path.join(home, 'profiles', 'moumantai')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify(
        {
          name: 'dsh-profile-moumantai',
          private: true,
          type: 'module',
          dependencies: { 'some-app': '1.0.0' },
          scripts: { postinstall: 'echo hi' },
          dsh: { profile: { bundles: [...BUNDLES], patchReload: 'live' } },
        },
        undefined,
        2,
      ),
      'utf8',
    )
    writeFileSync(
      path.join(dir, 'pnpm-workspace.yaml'),
      'packages:\n  - .\nnodeLinker: hoisted\n',
      'utf8',
    )
    const manifestBefore = readFileSync(path.join(dir, 'package.json'), 'utf8')

    const result = initMoumantaiProfile(dir)

    expect(result.created).toBe(false)
    expect(result.addedBundles).toEqual([])
    expect(result.wroteModuleType).toBe(false)
    expect(readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe(manifestBefore)
    // The user's own workspace keys survive the allowlist merge.
    const workspace = readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')
    expect(workspace).toContain('nodeLinker: hoisted')
    expect(workspace).toContain('onlyBuiltDependencies')
    expect(workspace).toContain('allowBuilds')
  })

  it('completes a manifest missing a Moumantai bundle, in kernel-then-plugin order', () => {
    const home = tempHome()
    const dir = path.join(home, 'profiles', 'partial')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify(
        { name: 'p', private: true, dsh: { profile: { bundles: ['@moumantai/dsh-plugin'] } } },
        undefined,
        2,
      ),
      'utf8',
    )

    const result = initMoumantaiProfile(dir)

    expect(result.addedBundles).toEqual(['@moumantai/dsh-kernel'])
    expect(manifestOf(dir).dsh?.profile?.bundles).toEqual([...BUNDLES])
  })

  it('makes the profile `type: module` whatever it declared (the artifacts are ESM)', () => {
    const home = tempHome()

    // Fresh profile: the key is absent, so it is added and reported.
    const fresh = path.join(home, 'profiles', 'fresh')
    expect(initMoumantaiProfile(fresh).wroteModuleType).toBe(true)
    expect(manifestOf(fresh)['type']).toBe('module')
    // A second run does not "re-add" it.
    expect(initMoumantaiProfile(fresh).wroteModuleType).toBe(false)

    // A Moumantai profile carries nobody else's CommonJS: the artifacts in
    // `.moumantai/builds/` are the only `.js` this manifest governs.
    const cjs = path.join(home, 'profiles', 'cjs')
    mkdirSync(cjs, { recursive: true })
    writeFileSync(
      path.join(cjs, 'package.json'),
      JSON.stringify(
        { name: 'p', private: true, type: 'commonjs', dsh: { profile: { bundles: [...BUNDLES] } } },
        undefined,
        2,
      ),
      'utf8',
    )
    expect(initMoumantaiProfile(cjs).wroteModuleType).toBe(true)
    expect(manifestOf(cjs)['type']).toBe('module')
  })

  it('does not junction a checkout when the CLI is an installed package', () => {
    const home = tempHome()
    const dir = path.join(home, 'profiles', 'installed')

    const result = initMoumantaiProfile(dir, { link: false })

    expect(result.linkedCheckout).toBeUndefined()
    expect(result.linked).toEqual([])
    expect(existsSync(path.join(home, 'profiles', 'node_modules', '@moumantai', 'runtime'))).toBe(
      false,
    )
  })
})

describe('repoCheckout', () => {
  it('recognizes this checkout', () => {
    expect(repoCheckout()).toBe(REPO_ROOT)
  })

  it('rejects a directory that is not a workspace root holding this package', () => {
    const home = tempHome()
    expect(repoCheckout(home)).toBeUndefined()
    writeFileSync(
      path.join(home, 'package.json'),
      JSON.stringify({ workspaces: ['packages/*'] }),
      'utf8',
    )
    // A workspaces glob is not enough: `packages/cli/src` has to be there too.
    expect(repoCheckout(home)).toBeUndefined()
  })
})

describe('moumantai init', () => {
  it('reports the profile, the preset and the model routes', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['init', '--profile', 'moumantai'], io)).toBe(EXIT_OK)

    const text = io.text()
    expect(text).toContain('Profile "moumantai" created')
    expect(text).toContain('build scripts approved (allowBuilds + onlyBuiltDependencies')
    expect(text).toContain(path.join(home, 'moumantai', 'presets', 'mmt-home'))
    expect(text).toContain('Model routes:')
    // No credential anywhere on this temp home, so init has to say so.
    expect(text).toContain('none configured')
    expect(text).toContain('moumantai start --profile moumantai')
  })

  it('emits a machine-readable report under --json', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['init', '--json'], io)).toBe(EXIT_OK)

    const report = JSON.parse(io.text()) as {
      profile: string
      created: boolean
      presetDir: string
      wroteModuleType: boolean
      credentials: {
        routes: Array<{ provider: string; source: string }>
        anyConfigured: boolean
        model: { provider: string; model: string; source: string; configured: boolean }
      }
    }
    expect(report.profile).toBe('moumantai')
    expect(report.created).toBe(true)
    expect(report.credentials.anyConfigured).toBe(false)
    // The routes come from the kernel bundle's own row list, not a second list.
    expect(report.credentials.routes.map((r) => r.provider)).toContain('anthropic')
    expect(report.credentials.routes.map((r) => r.provider)).toContain('opencode-go')
    expect(report.wroteModuleType).toBe(true)
    // No choice saved in DSH: the kernel's own default is the one in effect.
    expect(report.credentials.model).toEqual({
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      source: 'kernel',
      configured: false,
    })
  })

  it('--install in a checkout installs nothing: the workspace links are the bundles', async () => {
    // A registry install would shadow the linked checkout packages in the
    // profile tree (and they are not published at all).
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })
    // A launcher child inherits `process.env`, not `io.env`: keep any at the temp home.
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      expect(await runCli(['init', '--install', '--json'], io)).toBe(EXIT_OK)
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
    const report = JSON.parse(io.text()) as { linkedCheckout?: string; install?: unknown }
    expect(report.linkedCheckout).toBe(REPO_ROOT)
    expect(report.install).toBeUndefined()
  })

  it('refuses another product profile with exit 1 and says what to do instead', async () => {
    const home = tempHome()
    const dir = foreignProfile(home, 'web')
    const before = snapshot(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['init', '--profile', 'web'], io)).toBe(EXIT_ERROR)

    const text = io.stderr.join('\n')
    expect(text).toContain('needs its own profile')
    expect(text).toContain('API keys')
    expect(text).toContain('"moumantai"')
    expect(text).toContain(dir)
    expect(snapshot(home)).toEqual(before)
  })

  it('sees a credential that is already in the environment', async () => {
    const home = tempHome()
    const io = recordingIo({
      env: { DSH_HOME: home, OPENCODE_API_KEY: 'placeholder-not-a-real-key' },
    })

    expect(await runCli(['init', '--json'], io)).toBe(EXIT_OK)
    const report = JSON.parse(io.text()) as {
      credentials: { anyConfigured: boolean; routes: Array<{ provider: string; source: string }> }
    }
    expect(report.credentials.anyConfigured).toBe(true)
    expect(report.credentials.routes.find((r) => r.provider === 'opencode-go')?.source).toBe('env')
  })

  it('sees a record stored in .credentials.yaml', async () => {
    const home = tempHome()
    writeFileSync(
      path.join(home, '.credentials.yaml'),
      // The shape `dsh-credentials-local` writes for an api-key login.
      'version: 1\nrecords:\n  llm-pi-ai/anthropic:\n    kind: api-key\n    key: placeholder\n',
      'utf8',
    )
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['init', '--json'], io)).toBe(EXIT_OK)
    const report = JSON.parse(io.text()) as {
      credentials: { routes: Array<{ provider: string; source: string }>; problems: string[] }
    }
    expect(report.credentials.routes.find((r) => r.provider === 'anthropic')?.source).toBe(
      'credentials-file',
    )
    expect(report.credentials.problems).toEqual([])
  })

  it('reports a credentials document DSH would reject, instead of crashing', async () => {
    const home = tempHome()
    // The pre-release flat layout: DSH refuses it at boot until it is nested under `refs:`.
    writeFileSync(
      path.join(home, '.credentials.yaml'),
      'OPENCODE_API_KEY: placeholder-not-a-real-key\n',
      'utf8',
    )
    const json = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['init', '--json'], json)).toBe(EXIT_OK)
    const report = JSON.parse(json.text()) as {
      credentials: { anyConfigured: boolean; problems: string[] }
    }
    expect(report.credentials.anyConfigured).toBe(false)
    expect(report.credentials.problems).toHaveLength(1)
    expect(report.credentials.problems[0]).toContain('refs:')
    // The parser's diagnostics never quote a value.
    expect(report.credentials.problems[0]).not.toContain('placeholder-not-a-real-key')

    const text = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['init'], text)).toBe(EXIT_OK)
    expect(text.text()).toContain('pre-release flat layout')
  })

  it('sees an API key the DSH Models page stored under `refs:`', async () => {
    const home = tempHome()
    writeFileSync(
      path.join(home, '.credentials.yaml'),
      'version: 1\nrefs:\n  OPENCODE_API_KEY: placeholder-not-a-real-key\n',
      'utf8',
    )
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['init', '--json'], io)).toBe(EXIT_OK)
    const report = JSON.parse(io.text()) as {
      credentials: {
        anyConfigured: boolean
        routes: Array<{ provider: string; source: string }>
        model: { configured: boolean }
      }
    }
    expect(report.credentials.routes.find((r) => r.provider === 'opencode-go')?.source).toBe(
      'credentials-file',
    )
    expect(report.credentials.anyConfigured).toBe(true)
    expect(report.credentials.model.configured).toBe(true)
  })

  it('reports the model chosen in DSH, and judges the credential for THAT provider', async () => {
    const home = tempHome()
    // What DSH's model picker saves, plus the reference its Models page records.
    writeFileSync(
      path.join(home, 'settings.yaml'),
      [
        'agent-default-model:',
        '  provider: anthropic',
        '  model: claude-placeholder',
        'llm-pi-ai:',
        '  providers:',
        '    anthropic:',
        '      apiKeyEnv: ANTHROPIC_API_KEY',
        '',
      ].join('\n'),
      'utf8',
    )
    // The kernel default's key is present; the chosen provider's is not.
    const io = recordingIo({
      env: { DSH_HOME: home, OPENCODE_API_KEY: 'placeholder-not-a-real-key' },
    })

    expect(await runCli(['init', '--json'], io)).toBe(EXIT_OK)
    const report = JSON.parse(io.text()) as {
      credentials: {
        routes: Array<{ provider: string; source: string; envVar?: string }>
        model: { provider: string; model: string; source: string; configured: boolean }
      }
    }
    expect(report.credentials.model).toEqual({
      provider: 'anthropic',
      model: 'claude-placeholder',
      source: 'settings',
      configured: false,
    })
    expect(report.credentials.routes.find((r) => r.provider === 'anthropic')?.envVar).toBe(
      'ANTHROPIC_API_KEY',
    )

    // Store that reference the way the Models page does: now the model in use is covered.
    writeFileSync(
      path.join(home, '.credentials.yaml'),
      'version: 1\nrefs:\n  ANTHROPIC_API_KEY: placeholder-not-a-real-key\n',
      'utf8',
    )
    const again = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['init'], again)).toBe(EXIT_OK)
    expect(again.text()).toContain('anthropic/claude-placeholder')
    expect(again.text()).toContain('settings.yaml')
    expect(again.text()).not.toContain('no credential for the model in use')
  })

  it('says when the model in use has no credential, and that a DSH choice overrides the default', async () => {
    const home = tempHome()
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['init'], io)).toBe(EXIT_OK)
    const text = io.text()
    expect(text).toContain('opencode-go/deepseek-v4.1-flash')
    expect(text).toContain('overrides')
    expect(text).toContain('no credential for the model in use')
  })

  it('reads model and provider overrides from the profile cordis.patch.yml (DSH 0.2.2)', async () => {
    const home = tempHome()
    const profileDir = path.join(home, 'profiles', 'moumantai')
    initMoumantaiProfile(profileDir)
    writeFileSync(
      path.join(profileDir, 'cordis.patch.yml'),
      [
        '- id: agent-default-model',
        '  config:',
        '    provider: anthropic',
        '    model: claude-sonnet-4-5',
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      anthropic:',
        '        apiKeyEnv: ANTHROPIC_API_KEY',
        '',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      path.join(home, '.credentials.yaml'),
      'version: 1\nrefs:\n  ANTHROPIC_API_KEY: placeholder-not-a-real-key\n',
      'utf8',
    )

    const jsonIo = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['init', '--json'], jsonIo)).toBe(EXIT_OK)
    const report = JSON.parse(jsonIo.text()) as {
      credentials: {
        settingsFile?: string
        model: { provider: string; model: string; source: string; configured: boolean }
      }
    }
    expect(report.credentials.settingsFile).toBe(path.join(profileDir, 'cordis.patch.yml'))
    expect(report.credentials.model).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      source: 'settings',
      configured: true,
    })

    const textIo = recordingIo({ env: { DSH_HOME: home } })
    expect(await runCli(['init'], textIo)).toBe(EXIT_OK)
    expect(textIo.text()).toContain('anthropic/claude-sonnet-4-5')
    expect(textIo.text()).toContain('cordis.patch.yml')
    expect(textIo.text()).not.toContain('no credential for the model in use')
  })

  it('gives stored .credentials.yaml refs precedence over ambient environment variables', async () => {
    const home = tempHome()
    writeFileSync(
      path.join(home, '.credentials.yaml'),
      'version: 1\nrefs:\n  OPENCODE_API_KEY: stored-placeholder\n',
      'utf8',
    )
    const io = recordingIo({
      env: { DSH_HOME: home, OPENCODE_API_KEY: 'ambient-placeholder' },
    })

    expect(await runCli(['init', '--json'], io)).toBe(EXIT_OK)
    const report = JSON.parse(io.text()) as {
      credentials: { routes: Array<{ provider: string; source: string }> }
    }
    expect(report.credentials.routes.find((r) => r.provider === 'opencode-go')?.source).toBe(
      'credentials-file',
    )
  })
})
