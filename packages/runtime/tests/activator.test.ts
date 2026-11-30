import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as AppRow from '../src/app/row.ts'
import { mountPlane, settle, type TestPlane } from './support/plane.ts'
import { artifactLoads, rowConfig, writeArtifact, type ArtifactLoads } from './support/artifact.ts'

let plane: TestPlane | undefined
/** Fresh per test, so a load count can never carry over from an earlier one. */
let loads: ArtifactLoads

beforeEach(() => {
  loads = artifactLoads()
})

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
})

async function installApp(
  p: TestPlane,
  appId: string,
  tag = appId,
): Promise<{ url: string; hash: string }> {
  const artifact = loads.write(p.buildsRoot, { tag, spec: `{ tools: [], faces: [] }` })
  await p.ctx.plugin(
    AppRow,
    rowConfig({ appId, artifact: artifact.url, artifactHash: artifact.hash }),
  )
  return artifact
}

describe('activator leases', () => {
  it('two chat leases and one release keep the app warm', async () => {
    plane = await mountPlane()
    await installApp(plane, 'notes')

    const a = await plane.ctx.mmtActivator.lease('notes', 'chat')
    const b = await plane.ctx.mmtActivator.lease('notes', 'chat')
    a.release()

    expect(plane.ctx.mmtActivator.peek('notes')).toBe(b.app)
    b.release()
    // Releasing the last lease does not dispose — residency is a policy, not
    // a refcount side effect.
    expect(plane.ctx.mmtActivator.peek('notes')).toBeDefined()
  })

  it('release is idempotent', async () => {
    plane = await mountPlane()
    await installApp(plane, 'notes')
    const lease = await plane.ctx.mmtActivator.lease('notes', 'view')
    lease.release()
    lease.release()
    // Two releases of one lease must not underflow into a negative refcount
    // that keeps the app pinned forever.
    expect(plane.ctx.mmtActivator.listWarm()).toHaveLength(1)
  })

  it('a lease carries the app id, its scope and the open app', async () => {
    plane = await mountPlane()
    await installApp(plane, 'notes')
    const lease = await plane.ctx.mmtActivator.lease('app:notes', 'delegate')
    expect(lease.appId).toBe('notes')
    expect(lease.scope).toBe('app:notes')
    expect(lease.app.appId).toBe('notes')
    lease.release()
  })

  it('rejects an unknown app with a typed error', async () => {
    plane = await mountPlane()
    await expect(plane.ctx.mmtActivator.lease('ghost', 'view')).rejects.toMatchObject({
      code: 'APP_NOT_INSTALLED',
      appId: 'ghost',
    })
  })

  it('concurrent first leases mount the artifact once', async () => {
    plane = await mountPlane()
    await installApp(plane, 'notes', 'race')

    const leases = await Promise.all([
      plane.ctx.mmtActivator.lease('notes', 'view'),
      plane.ctx.mmtActivator.lease('notes', 'chat'),
      plane.ctx.mmtActivator.lease('notes', 'delegate'),
    ])
    expect(loads.count('race')).toBe(1)
    expect(new Set(leases.map((l) => l.app)).size).toBe(1)
    for (const l of leases) l.release()
  })
})

describe('activator update', () => {
  it('drains, disposes, applies, re-registers, then announces — in that order', async () => {
    plane = await mountPlane()
    const v1 = await installApp(plane, 'notes', 'u1')
    const v2 = writeArtifact(plane.buildsRoot, { tag: 'u2', spec: `{ tools: [], faces: [] }` })

    const lease = await plane.ctx.mmtActivator.lease('notes', 'view')
    lease.release()

    const order: string[] = []
    plane.ctx.on('moumantai/app/updating', async () => {
      order.push('updating')
      await new Promise((r) => setTimeout(r, 10))
      order.push('drained')
    })
    plane.ctx.on('moumantai/app/disposing', () => order.push('disposing'))
    plane.ctx.on('moumantai/app/updated', () => order.push('updated'))

    const next = rowConfig({ appId: 'notes', artifact: v2.url, artifactHash: v2.hash })
    await plane.ctx.mmtActivator.update('notes', next, async () => {
      order.push('apply')
      // The installer's callback is what actually swaps the row: the loader
      // restart re-runs `apply`, which re-registers with the activator.
      const rowFiber = await plane!.ctx.plugin(AppRow, next)
      order.push(`row:${String(rowFiber.state)}`)
    })

    expect(order).toEqual(['updating', 'drained', 'disposing', 'apply', 'row:2', 'updated'])
    // The build is a digest, so the payload is asserted by RELATION: the new
    // one is whatever the new row config hashes to, and it differs from the
    // one that was just disposed.
    const updated = plane.of('moumantai/app/updated')
    expect(updated).toHaveLength(1)
    const event = updated[0] as { appId: string; generation: number; previousGeneration: number }
    expect(event.appId).toBe('notes')
    expect(event.generation).toBe(plane.ctx.mmtActivator.generationOf('notes'))
    expect(event.generation).not.toBe(event.previousGeneration)
    expect(v1.hash).not.toBe(v2.hash)
  })

  it('refuses a view lease while updating and makes chat wait', async () => {
    plane = await mountPlane()
    await installApp(plane, 'notes', 'gate')
    const next = rowConfig({
      appId: 'notes',
      artifact: writeArtifact(plane.buildsRoot, { tag: 'gate2', spec: `{ tools: [], faces: [] }` })
        .url,
    })

    let releaseApply!: () => void
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve
    })
    const update = plane.ctx.mmtActivator.update('notes', next, async () => {
      await applyGate
      await plane!.ctx.plugin(AppRow, next)
    })
    await settle()

    await expect(plane.ctx.mmtActivator.lease('notes', 'view')).rejects.toMatchObject({
      code: 'APP_UPDATING',
    })

    let chatResolved = false
    const chat = plane.ctx.mmtActivator.lease('notes', 'chat').then((l) => {
      chatResolved = true
      return l
    })
    await settle()
    expect(chatResolved).toBe(false)

    releaseApply()
    await update
    const lease = await chat
    expect(chatResolved).toBe(true)
    lease.release()
  })

  it('waits for an in-flight view lease to drain before disposing', async () => {
    plane = await mountPlane()
    await installApp(plane, 'notes', 'drain')
    const next = rowConfig({
      appId: 'notes',
      artifact: writeArtifact(plane.buildsRoot, { tag: 'drain2', spec: `{ tools: [], faces: [] }` })
        .url,
    })

    const held = await plane.ctx.mmtActivator.lease('notes', 'view')
    const order: string[] = []
    plane.ctx.on('moumantai/app/disposing', () => order.push('disposing'))

    const update = plane.ctx.mmtActivator.update('notes', next, async () => {
      await plane!.ctx.plugin(AppRow, next)
    })
    await settle()
    expect(order).toEqual([])

    order.push('released')
    held.release()
    await update
    expect(order).toEqual(['released', 'disposing'])
  })

  it('serializes two concurrent updates', async () => {
    plane = await mountPlane()
    await installApp(plane, 'notes', 's1')
    const order: string[] = []
    const mk = (tag: string) =>
      rowConfig({
        appId: 'notes',
        artifact: writeArtifact(plane!.buildsRoot, { tag, spec: `{ tools: [], faces: [] }` }).url,
      })

    const runUpdate = (label: string) => {
      const next = mk(label)
      return plane!.ctx.mmtActivator.update('notes', next, async () => {
        order.push(`${label}:start`)
        await new Promise((r) => setTimeout(r, 15))
        await plane!.ctx.plugin(AppRow, next)
        order.push(`${label}:end`)
      })
    }

    await Promise.all([runUpdate('a'), runUpdate('b')])
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })
})

describe('activator eviction', () => {
  it('evicts the coldest unleased app when the warm budget is full', async () => {
    plane = await mountPlane({ activator: { maxWarmApps: 2 } })
    await installApp(plane, 'app-a')
    await installApp(plane, 'app-b')
    await installApp(plane, 'app-c')

    const a = await plane.ctx.mmtActivator.lease('app-a', 'view')
    a.release()
    const b = await plane.ctx.mmtActivator.lease('app-b', 'view')
    b.release()
    const c = await plane.ctx.mmtActivator.lease('app-c', 'view')
    c.release()

    expect(
      plane.ctx.mmtActivator
        .listWarm()
        .map((x) => x.appId)
        .sort(),
    ).toEqual(['app-b', 'app-c'])
  })

  it('never evicts a leased app, even when it is the coldest', async () => {
    plane = await mountPlane({ activator: { maxWarmApps: 1 } })
    await installApp(plane, 'app-a')
    await installApp(plane, 'app-b')

    const held = await plane.ctx.mmtActivator.lease('app-a', 'chat')
    const b = await plane.ctx.mmtActivator.lease('app-b', 'view')

    expect(plane.ctx.mmtActivator.peek('app-a')).toBeDefined()
    expect(plane.ctx.mmtActivator.peek('app-b')).toBeDefined()
    held.release()
    b.release()
  })

  it('a hold blocks eviction without keeping the app leased', async () => {
    plane = await mountPlane({ activator: { maxWarmApps: 1 } })
    await installApp(plane, 'app-a')
    await installApp(plane, 'app-b')

    const first = await plane.ctx.mmtActivator.lease('app-a', 'view')
    first.release()
    const release = plane.ctx.mmtActivator.hold('app-a')

    const b = await plane.ctx.mmtActivator.lease('app-b', 'view')
    expect(plane.ctx.mmtActivator.peek('app-a')).toBeDefined()
    b.release()
    release()
  })
})
