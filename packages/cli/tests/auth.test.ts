/**
 * `moumantai auth <provider>` against the REAL authorization seam.
 *
 * Nothing here is mocked except the human: the profile is a real one, the tree
 * is really booted in-process, `ctx.authorization` is `dsh-authorization`, and
 * the flows are the ones `dsh-llm-pi-ai` registers. What the test supplies is
 * the {@link AuthorizationInteraction} — the surface half — which is exactly the
 * seam a CLI owns (P14).
 *
 * No browser and no network: the api-key method is a single `secret` prompt that
 * commits through `ctx.credentials`, and the decline path stops at the first
 * question by construction. Every value typed here is a placeholder; a real key
 * never belongs in a test.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AuthorizationDeclinedError } from '@deepseek-ai/dsh-authorization'
import type { AuthorizationInteraction, AuthorizationPrompt } from '@deepseek-ai/dsh-authorization'
import {
  EXIT_ERROR,
  EXIT_OK,
  bootKernelOnly,
  initMoumantaiProfile,
  moumantaiRowIds,
  recordingIo,
  runAuth,
} from '../src/index.ts'
import { PLUGIN_PATCH, readPatchRows } from '@moumantai/test-support'

/** Never a real key: the store only ever sees this string. */
const PLACEHOLDER_KEY = 'placeholder-not-a-real-key'

const homes: string[] = []

function profileHome(profile = 'moumantai'): {
  home: string
  env: Record<string, string | undefined>
} {
  const home = mkdtempSync(path.join(os.tmpdir(), 'mmt-auth-'))
  homes.push(home)
  initMoumantaiProfile(path.join(home, 'profiles', profile))
  return { home, env: { DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' } }
}

/** An interaction that answers every prompt from a script, then declines. */
function scripted(answers: string[]): {
  interaction: AuthorizationInteraction
  prompts: AuthorizationPrompt[]
} {
  const prompts: AuthorizationPrompt[] = []
  const queue = [...answers]
  return {
    prompts,
    interaction: {
      notify() {
        /* the CLI prints these; the test only cares about the questions */
      },
      async prompt(prompt) {
        prompts.push(prompt)
        const answer = queue.shift()
        if (answer === undefined) throw new AuthorizationDeclinedError('nothing was entered')
        return await Promise.resolve(answer)
      },
    },
  }
}

function credentialsText(home: string): string {
  const file = path.join(home, '.credentials.yaml')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

afterEach(() => {
  for (const home of homes.splice(0)) {
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* Windows releases handles a beat later */
    }
  }
})

describe('moumantai auth', () => {
  it('lists the login flows pi-ai registered, with anthropic offering oauth and api-key', async () => {
    const { env } = profileHome()
    const io = recordingIo({ env })

    expect(await runAuth(io, ['--list', '--json'])).toBe(EXIT_OK)
    const { flows } = JSON.parse(io.text()) as {
      flows: Array<{ key: string; methods: Array<{ id: string }> }>
    }

    const anthropic = flows.find((flow) => flow.key === 'llm-pi-ai/anthropic')
    expect(
      anthropic,
      'the kernel must mount dsh-authorization or no flow is registered (P14)',
    ).toBeDefined()
    // Assert on method ids, never on the pi-ai catalog's label text (P14).
    expect(anthropic?.methods.map((m) => m.id)).toEqual(
      expect.arrayContaining(['oauth', 'api-key']),
    )
    expect(flows.length).toBeGreaterThan(1)
  }, 120_000)

  it('api-key stores a record in .credentials.yaml on the test home', async () => {
    const { home, env } = profileHome()
    const io = recordingIo({ env })
    const { interaction, prompts } = scripted([PLACEHOLDER_KEY])

    const code = await runAuth(io, ['anthropic', '--method', 'api-key'], { interaction })

    expect(io.stderr.join('\n')).toBe('')
    expect(code).toBe(EXIT_OK)
    // One masked question, exactly as P14 measured.
    expect(prompts.map((p) => p.kind)).toEqual(['secret'])
    const stored = credentialsText(home)
    expect(stored).toContain('llm-pi-ai/anthropic')
    expect(stored).toContain('version: 1')
    expect(io.text()).toContain('Authorized.')
  }, 120_000)

  it('declining the first question cancels the attempt and stores nothing', async () => {
    const { home, env } = profileHome()
    const io = recordingIo({ env })
    const { interaction, prompts } = scripted([])

    const code = await runAuth(io, ['anthropic', '--method', 'api-key'], { interaction })

    expect(code).toBe(EXIT_ERROR)
    expect(prompts).toHaveLength(1)
    expect(io.text()).toContain('Cancelled; nothing was stored.')
    expect(credentialsText(home)).not.toContain('llm-pi-ai/anthropic')
  }, 120_000)

  it('refuses an unknown provider and an unknown method without starting a flow', async () => {
    const { env } = profileHome()

    const io = recordingIo({ env })
    expect(await runAuth(io, ['not-a-provider'])).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('no login flow for "llm-pi-ai/not-a-provider"')

    const io2 = recordingIo({ env })
    expect(await runAuth(io2, ['anthropic', '--method', 'telepathy'])).toBe(EXIT_ERROR)
    expect(io2.stderr.join('\n')).toContain('is not a login method')
  }, 120_000)
})

describe('bootKernelOnly', () => {
  it('disables every mmt-* row and nothing else, and the kernel seams are live', async () => {
    const { env } = profileHome()
    const host = await bootKernelOnly({ profile: 'moumantai', env })
    try {
      // The disable list is derived from the composition, so a host row added
      // to the patch file after this was written is still off. Assert exactly
      // that: every `mmt-` row in the plugin bundle, and nothing that is not
      // one -- the docstring's claim, checked rather than restated.
      const declared = readPatchRows(PLUGIN_PATCH)
        .map((row) => row.id)
        .filter((id) => id.startsWith('mmt-'))
      expect([...host.disabled].sort()).toEqual([...declared].sort())
      expect(host.disabled.every((id) => id.startsWith('mmt-'))).toBe(true)
      expect(moumantaiRowIds([])).toEqual([])

      // What `auth` and `import-v1` actually reach for. `authorization` is the
      // one that matters most: pi-ai registers no login flow without it (P14).
      expect(host.ctx.authorization).toBeDefined()
      expect(host.ctx.credentials).toBeDefined()
      expect(host.ctx.storageDomain).toBeDefined()

      // No host service: no socket, no app row, no installer.
      expect(host.ctx.get('mmtDeviceServer')).toBeUndefined()
      expect(host.ctx.get('mmtActivator')).toBeUndefined()
      expect(host.ctx.get('mmtInstaller')).toBeUndefined()
    } finally {
      await host.dispose()
    }
  }, 120_000)
})
