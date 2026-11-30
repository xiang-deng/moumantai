import { afterEach, describe, expect, it } from 'vitest'
import type { ToolContext } from '@moumantai/app'
import type { AppDirectory } from '../src/directory/index.ts'
import { pinnedBuildOf } from '../src/app/config.ts'
import { mountPlane, settle, type TestPlane } from './support/plane.ts'

/** Exactly what `put` accepts, so the record cannot drift from the schema. */
type Install = Parameters<AppDirectory['put']>[0]

let plane: TestPlane | undefined

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
})

function install(appId: string, overrides: Partial<Install> = {}): Install {
  return {
    appId,
    packageName: `@moumantai-apps/${appId}`,
    packageDir: `/tmp/${appId}`,
    version: '0.1.0',
    displayName: appId.replace(/-/g, ' '),
    description: `${appId} description`,
    icon: 'science',
    color: '#607D8B',
    sourceKind: 'local',
    source: `/tmp/${appId}`,
    artifact: `file:///tmp/${appId}/artifact.js`,
    artifactHash: 'a'.repeat(64),
    manifestDigest: 'b'.repeat(64),
    dbSchemaHash: '',
    sdk: '*',
    requestedCapabilities: [],
    grantedCapabilities: [],
    presetCapabilities: [],
    settingsVersion: 1,
    state: 'active',
    installedAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function launcherApps(p: TestPlane): Array<Record<string, unknown>> {
  const resolved = p.ctx.mmtFaces.resolved('home', 'main')
  return (resolved?.data['apps'] as Array<Record<string, unknown>>) ?? []
}

describe('home row', () => {
  it('mounts on its own context as a pinned, database-less app', async () => {
    plane = await mountPlane({ home: true })
    const home = plane.ctx.mmtActivator.peek('home')

    expect(home).toBeDefined()
    // Home genuinely has no schema, so `db` is undefined — not a cast.
    expect(home?.db).toBeUndefined()
    // Home has no row config to hash, so its build comes from its id — stable
    // across restarts and distinct from every app's.
    expect(home?.generation).toBe(pinnedBuildOf('home'))
    // `talk_to_app` is the agent plane's (delegation); Home's own spec carries only what runtime can implement.
    expect([...(home?.toolRegistry.keys() ?? [])].sort()).toEqual(['list_apps', 'navigate'])
    expect(plane.of('moumantai/app/activated')).toEqual([
      { appId: 'home', generation: pinnedBuildOf('home') },
    ])
  })

  it('is leasable like any other app and never evicted', async () => {
    plane = await mountPlane({ home: true, activator: { maxWarmApps: 1 } })
    const lease = await plane.ctx.mmtActivator.lease('home', 'chat')
    expect(lease.appId).toBe('home')
    expect(lease.scope).toBe('home')
    lease.release()

    expect(plane.ctx.mmtActivator.listWarm().map((a) => a.appId)).toEqual(['home'])
    expect(plane.ctx.mmtActivator.isInstalled('home')).toBe(true)
  })

  it('launcher rows follow catalog changes without recreating Home', async () => {
    plane = await mountPlane({ home: true })
    const before = plane.ctx.mmtActivator.peek('home')
    expect(launcherApps(plane)).toEqual([])

    await plane.ctx.mmtDirectory.put(install('spend-tracker'))
    await settle()

    expect(launcherApps(plane)).toEqual([
      {
        appId: 'spend-tracker',
        label: 'spend tracker',
        description: 'spend-tracker description',
        icon: 'science',
        color: '#607D8B',
      },
    ])

    await plane.ctx.mmtDirectory.put(install('diet-log'))
    await settle()
    expect(launcherApps(plane).map((a) => a['appId'])).toEqual(['spend-tracker', 'diet-log'])

    await plane.ctx.mmtDirectory.remove('spend-tracker')
    await settle()
    expect(launcherApps(plane).map((a) => a['appId'])).toEqual(['diet-log'])

    // Same handle throughout: the launcher re-resolves, Home is not rebuilt.
    expect(plane.ctx.mmtActivator.peek('home')).toBe(before)
    expect(plane.of('moumantai/app/activated')).toHaveLength(1)
  })

  it('hides a staged app from the launcher', async () => {
    plane = await mountPlane({ home: true })
    await plane.ctx.mmtDirectory.put(install('needs-approval', { state: 'staged' }))
    await settle()
    expect(launcherApps(plane)).toEqual([])

    await plane.ctx.mmtDirectory.setState('needs-approval', 'active')
    await settle()
    expect(launcherApps(plane).map((a) => a['appId'])).toEqual(['needs-approval'])
  })

  it('announces the launcher face to whoever is viewing home', async () => {
    plane = await mountPlane({ home: true })
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'home' })
    await settle()
    plane.reset()

    await plane.ctx.mmtDirectory.put(install('spend-tracker'))
    await settle()

    expect(plane.of('moumantai/face/updated')).toEqual([{ appId: 'home', faceId: 'main' }])
  })

  it('the launcher tells the user what to do when nothing is installed', async () => {
    plane = await mountPlane({ home: true })
    expect(plane.ctx.mmtFaces.resolved('home', 'main')?.data['hint']).toMatch(/No apps installed/)
  })
  it('navigate asks the shell to switch the originating device, and refuses without one', async () => {
    plane = await mountPlane({ home: true })
    const home = plane.ctx.mmtActivator.peek('home')
    const navigate = home?.toolRegistry.get('navigate')
    expect(navigate).toBeDefined()
    // Home has no database; `ToolContext.db` is typed non-optional for authors,
    // so the db-less case needs a cast here (tracked in the landing checklist).
    const ctx = {
      db: undefined,
      kv: home!.kv,
      settings: {},
      context: {},
      setContext: async () => {},
      secrets: home!.capabilities.secrets,
      scope: 'home',
      originDeviceId: 'phone-1',
      signal: new AbortController().signal,
    } as unknown as ToolContext

    const result = await navigate!.execute(ctx, { app_id: 'spend-tracker' })
    expect(result).toEqual({ result: { navigated: true, appId: 'spend-tracker' } })
    expect(plane.of('moumantai/navigate/requested')).toEqual([
      { deviceId: 'phone-1', appId: 'spend-tracker' },
    ])

    const noDevice = await navigate!.execute({ ...ctx, originDeviceId: undefined }, { app_id: 'x' })
    expect(noDevice.error).toMatch(/device/)
    expect(plane.of('moumantai/navigate/requested')).toHaveLength(1)
  })
})
