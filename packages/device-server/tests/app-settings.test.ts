/**
 * `/admin/apps/:id/settings` on the REAL composed host (T7.10 / D3).
 *
 * The whole point of the route is that only the running host can answer it: the
 * settings schema lives inside the app's built artifact, so reading it means
 * importing the artifact, and writing a section means validating against the
 * author's own Zod and then making the LIVE app see the new value. A second
 * process editing a JSON file could do none of that, which is why this suite
 * boots the profile, mounts the fixture app's row, and goes in over a real
 * loopback socket with the token from `admin.json` — the path the CLI takes.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  bootTestHost,
  buildFixtureArtifact,
  fixtureAppDir,
  type TestHost,
} from '@moumantai/test-support'
import * as AppRow from '@moumantai/runtime/app'
import type { AppRowConfig } from '@moumantai/runtime'
import type {} from '@moumantai/runtime'
import type { ToolContext } from '@moumantai/app'
import { runAppTool } from '@moumantai/dsh'
import type { AdminEndpointFile } from '../src/admin/index.ts'

const APP_ID = 'test-app'
const SETTINGS_ROUTE = `/admin/apps/${APP_ID}/settings`

let host: TestHost | undefined

afterEach(async () => {
  await host?.dispose()
  host = undefined
})

function endpoint(current: TestHost): AdminEndpointFile {
  const file = path.join(current.home, 'moumantai', 'admin.json')
  return JSON.parse(fs.readFileSync(file, 'utf8')) as AdminEndpointFile
}

async function call(
  current: TestHost,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const { url, token } = endpoint(current)
  const response = await fetch(`${url}${route}`, {
    method,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return {
    status: response.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  }
}

/** Boot the profile and mount the fixture app's row, so it can be leased. */
async function mountFixture(settingsVersion: number): Promise<TestHost> {
  const current = await bootTestHost()
  host = current
  current.ctx.mmtDatabases.create(APP_ID, path.join(fixtureAppDir, 'drizzle'))
  const artifact = await buildFixtureArtifact(current.home)
  const config: AppRowConfig = {
    appId: APP_ID,
    package: '@moumantai-apps/test-app',
    packageDir: fixtureAppDir,
    artifact: artifact.url,
    artifactHash: artifact.artifactHash,
    dbSchemaHash: '',
    displayName: 'Test App',
    description: 'Synthetic app for framework tests.',
    icon: 'science',
    color: '#607D8B',
    grants: [],
    settingsVersion,
    sdk: '^0.2.0',
  }
  await current.ctx.plugin(AppRow, config)
  return current
}

describe('per-app settings over the admin API', () => {
  it('reads defaults, writes a section, and the live app’s next tool call sees it', async () => {
    const current = await mountFixture(4)
    const { ctx } = current

    // (a) Nothing stored yet: the answer is the schema's own defaults, and the
    //     schema travels with them because only the host can read the artifact.
    const initial = await call(current, 'GET', SETTINGS_ROUTE)
    expect(initial.status).toBe(200)
    expect(initial.json['value']).toEqual({
      defaultCategory: 'general',
      maxNotes: 50,
      units: 'metric',
    })
    expect(initial.json['version']).toBe(4)
    const schema = initial.json['schema'] as Record<string, unknown>
    expect(schema['type']).toBe('object')
    const properties = schema['properties'] as Record<string, Record<string, unknown>>
    expect(Object.keys(properties).sort()).toEqual([
      'coverUrl',
      'defaultCategory',
      'maxNotes',
      'units',
    ])
    expect(properties['units']!['enum']).toEqual(['metric', 'imperial'])

    // The app is held open across the write, which is the case the store has to
    // get right: the data plane captured `settings` at activation.
    const lease = await ctx.mmtActivator.lease(APP_ID, 'delegate')
    try {
      // (b) A valid write comes back as Zod's output, so declared defaults are
      //     filled in rather than left for every reader to re-derive.
      const written = await call(current, 'PUT', SETTINGS_ROUTE, {
        value: { defaultCategory: 'ledger', units: 'imperial' },
      })
      expect(written.status).toBe(200)
      expect(written.json['value']).toEqual({
        defaultCategory: 'ledger',
        maxNotes: 50,
        units: 'imperial',
      })

      // (c) It is durable: a fresh read off the domain agrees.
      const reread = await call(current, 'GET', SETTINGS_ROUTE)
      expect(reread.json['value']).toEqual({
        defaultCategory: 'ledger',
        maxNotes: 50,
        units: 'imperial',
      })

      // (d) And the WARM app sees it. The fixture's `add_note` falls back to
      //     `settings.defaultCategory`, read off the live `ActiveApp` exactly
      //     the way the DSH tool adapter reads it on every call.
      const app = lease.app
      expect(app.settings['defaultCategory']).toBe('ledger')
      const tool = app.toolRegistry.get('add_note')
      expect(tool).toBeDefined()
      const result = await runAppTool(
        tool!,
        { content: 'a coffee' },
        {
          db: app.db as ToolContext['db'],
          kv: app.kv,
          settings: app.settings,
          context: app.context,
          setContext: app.setContext,
          secrets: app.capabilities.secrets,
          scope: `app:${APP_ID}`,
          signal: AbortSignal.timeout(10_000),
        },
      )
      expect(result).toMatchObject({ category: 'ledger' })
    } finally {
      lease.release()
    }
  }, 180_000)

  it('refuses an invalid section with the failing fields and leaves the stored one alone', async () => {
    const current = await mountFixture(1)

    await call(current, 'PUT', SETTINGS_ROUTE, { value: { defaultCategory: 'kept' } })

    const rejected = await call(current, 'PUT', SETTINGS_ROUTE, {
      value: { defaultCategory: 'lost', maxNotes: 'many', units: 'furlongs' },
    })
    expect(rejected.status).toBe(400)
    const error = rejected.json['error'] as {
      code: string
      message: string
      issues: Array<{ path: string; message: string }>
    }
    expect(error.code).toBe('APP_SETTINGS_INVALID')
    // The issue list is the reason this is a 400 and not a bare "rejected":
    // whoever typed the section has to learn WHICH field was wrong.
    expect(error.issues.map((issue) => issue.path).sort()).toEqual(['maxNotes', 'units'])
    expect(error.message).not.toContain('APP_SETTINGS_INVALID:')

    // Nothing partial landed.
    const after = await call(current, 'GET', SETTINGS_ROUTE)
    expect(after.json['value']).toMatchObject({ defaultCategory: 'kept', units: 'metric' })

    // And an id with no row is a 404 before anything is activated.
    const missing = await call(current, 'GET', '/admin/apps/not-installed/settings')
    expect(missing.status).toBe(404)
    expect((missing.json['error'] as { code: string }).code).toBe('APP_NOT_INSTALLED')
  }, 180_000)
})
