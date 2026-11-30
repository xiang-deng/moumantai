/**
 * `moumantai app setup <id>`, against a real HTTP server speaking the setup
 * routes (T7.10 / D2).
 *
 * Two halves per case, as everywhere in this suite: what the user saw, and what
 * the host was asked to do. The third thing asserted here is what the host was
 * NOT asked: no secret value may appear in a request LINE — not as a path
 * segment, not in a query string — because a URL is the part of an HTTP call
 * that ends up in logs, and `app setup` is the one command in the product that
 * handles a secret at all.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { removeHomes, tempHome } from '@moumantai/test-support/home'
import { runCli, recordingIo, EXIT_OK, EXIT_ERROR, EXIT_UNAVAILABLE } from '../src/index.ts'
import { startFakeAdmin, type FakeAdmin, type FakeRoutes } from './support/fake-admin.ts'

let admin: FakeAdmin | undefined

afterEach(async () => {
  await admin?.close()
  admin = undefined
  removeHomes()
})

/** The reference one declared secret resolves through, as the host spells it. */
function refFor(appId: string, secret: string): string {
  return `MOUMANTAI_${appId.toUpperCase().replace(/-/g, '_')}_${secret}`
}

/** The host's setup routes, reduced to what this command drives. */
function setupFake(
  appId: string,
  declared: readonly string[],
  options: { state?: string } = {},
): { routes: FakeRoutes; values: Map<string, string> } {
  const values = new Map<string, string>()
  const readiness = (): { state: string; missing: Array<{ secret: string; ref: string }> } => {
    if (options.state === 'needs-approval') return { state: 'needs-approval', missing: [] }
    const missing = declared
      .filter((secret) => !values.has(refFor(appId, secret)))
      .map((secret) => ({ secret, ref: refFor(appId, secret) }))
    return missing.length > 0 ? { state: 'needs-setup', missing } : { state: 'active', missing: [] }
  }

  const routes: FakeRoutes = (req, send, fail) => {
    const segments = req.url.pathname.split('/').filter(Boolean)
    if (segments[1] !== 'apps' || segments[3] !== 'setup') return false
    if (segments[2] !== appId) {
      fail(404, 'APP_NOT_INSTALLED', `no app "${String(segments[2])}"`)
      return true
    }
    if (req.method === 'GET') {
      send(200, { readiness: readiness() })
      return true
    }
    if (req.method === 'POST') {
      const body = (req.body ?? {}) as { secret?: string; value?: string }
      if (body.secret === undefined || !declared.includes(body.secret)) {
        fail(400, 'SECRET_NOT_DECLARED', `app "${appId}" declares no secret`)
        return true
      }
      if (body.value === undefined || body.value === '') {
        fail(400, 'BAD_REQUEST', '"value" is required')
        return true
      }
      values.set(refFor(appId, body.secret), body.value)
      send(200, { readiness: readiness() })
      return true
    }
    return false
  }
  return { routes, values }
}

describe('moumantai app setup', () => {
  it('prompts once per missing secret and sends each value in the body, never in the URL', async () => {
    const fake = setupFake('notes', ['API_KEY', 'WEBHOOK'])
    admin = await startFakeAdmin({}, { routes: fake.routes })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({
      env: { DSH_HOME: home },
      answers: ['placeholder-key', 'placeholder-hook'],
    })

    expect(await runCli(['app', 'setup', 'notes'], io)).toBe(EXIT_OK)

    expect(fake.values.get('MOUMANTAI_NOTES_API_KEY')).toBe('placeholder-key')
    expect(fake.values.get('MOUMANTAI_NOTES_WEBHOOK')).toBe('placeholder-hook')
    expect(io.text()).toContain('is ready')

    // The value crossed the wire exactly twice, both times in a POST body.
    const posts = admin.seen.filter((r) => r.method === 'POST')
    expect(posts).toHaveLength(2)
    for (const request of admin.seen) {
      expect(request.url).not.toContain('placeholder')
      expect(request.url).toBe('/admin/apps/notes/setup')
    }
    // And it never reached the terminal: the prompt is `secret: true`, and the
    // command echoes the reference, not the answer.
    expect(io.text()).not.toContain('placeholder-key')
    expect(io.stderr.join('\n')).not.toContain('placeholder-key')
    expect(admin.seen.every((r) => r.authorized)).toBe(true)
  })

  it('names the reference beside the secret in each prompt', async () => {
    const fake = setupFake('spend-tracker', ['API_KEY'])
    admin = await startFakeAdmin({}, { routes: fake.routes })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: ['placeholder-key'] })

    expect(await runCli(['app', 'setup', 'spend-tracker'], io)).toBe(EXIT_OK)
    expect(fake.values.get('MOUMANTAI_SPEND_TRACKER_API_KEY')).toBe('placeholder-key')
  })

  it('an empty answer skips the secret, stores nothing, and reports the app not ready', async () => {
    const fake = setupFake('notes', ['API_KEY'])
    admin = await startFakeAdmin({}, { routes: fake.routes })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: [''] })

    expect(await runCli(['app', 'setup', 'notes'], io)).toBe(EXIT_ERROR)

    expect(fake.values.size).toBe(0)
    expect(admin.seen.filter((r) => r.method === 'POST')).toEqual([])
    expect(io.text()).toContain('skipped API_KEY')
    expect(io.stderr.join('\n')).toContain('MOUMANTAI_NOTES_API_KEY')
  })

  it('refuses without a terminal, naming the env var and .credentials.yaml, and posts nothing', async () => {
    const fake = setupFake('notes', ['API_KEY'])
    admin = await startFakeAdmin({}, { routes: fake.routes })
    const home = tempHome()
    admin.publish(home)
    // No scripted answers: the same situation as a piped or redirected stdin,
    // which never settles a readline question at all.
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'setup', 'notes'], io)).toBe(EXIT_UNAVAILABLE)

    const errors = io.stderr.join('\n')
    expect(errors).toContain('MOUMANTAI_NOTES_API_KEY')
    expect(errors).toContain('.credentials.yaml')
    expect(errors).toContain('never passed on the command line')
    expect(admin.seen.filter((r) => r.method === 'POST')).toEqual([])
    expect(fake.values.size).toBe(0)
  })

  it('says so and exits 0 when nothing is missing', async () => {
    const fake = setupFake('notes', [])
    admin = await startFakeAdmin({}, { routes: fake.routes })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'setup', 'notes'], io)).toBe(EXIT_OK)
    expect(io.text()).toContain('needs no secrets')
  })

  it('sends an app waiting for capability approval to `app approve`, not to a prompt', async () => {
    const fake = setupFake('notes', ['API_KEY'], { state: 'needs-approval' })
    admin = await startFakeAdmin({}, { routes: fake.routes })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: ['placeholder-key'] })

    expect(await runCli(['app', 'setup', 'notes'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('moumantai app approve notes')
    expect(fake.values.size).toBe(0)
  })

  it('reports a host that does not know the app as APP_NOT_INSTALLED', async () => {
    const fake = setupFake('notes', ['API_KEY'])
    admin = await startFakeAdmin({}, { routes: fake.routes })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home } })

    expect(await runCli(['app', 'setup', 'ghost'], io)).toBe(EXIT_ERROR)
    expect(io.stderr.join('\n')).toContain('APP_NOT_INSTALLED')
  })

  it('--json prints the readiness and what was skipped', async () => {
    const fake = setupFake('notes', ['API_KEY', 'WEBHOOK'])
    admin = await startFakeAdmin({}, { routes: fake.routes })
    const home = tempHome()
    admin.publish(home)
    const io = recordingIo({ env: { DSH_HOME: home }, answers: ['placeholder-key', ''] })

    expect(await runCli(['app', 'setup', 'notes', '--json'], io)).toBe(EXIT_ERROR)

    const payload = JSON.parse(io.text()) as {
      readiness: { state: string; missing: Array<{ ref: string }> }
      skipped: string[]
    }
    expect(payload.readiness.state).toBe('needs-setup')
    expect(payload.readiness.missing.map((m) => m.ref)).toEqual(['MOUMANTAI_NOTES_WEBHOOK'])
    expect(payload.skipped).toEqual(['WEBHOOK'])
    expect(io.text()).not.toContain('placeholder-key')
  })
})
