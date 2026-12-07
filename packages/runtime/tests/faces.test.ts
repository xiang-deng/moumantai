import { afterEach, describe, expect, it } from 'vitest'
import { DeviceClass, SizeClass } from '@moumantai/protocol/generated/moumantai/v1'
import * as AppRow from '../src/app/row.ts'
import { filterComponentsForDevice } from '../src/faces/device-filter.ts'
import { mountPlane, settle, waitFor, type TestPlane } from './support/plane.ts'
import { rowConfig, writeArtifact } from './support/artifact.ts'

let plane: TestPlane | undefined

afterEach(async () => {
  await plane?.dispose()
  plane = undefined
})

/**
 * An artifact with three faces:
 *  - `list`      — plain, no view state, and an `Image` a panel cannot render;
 *  - `list` (compact variant) — the watch layout, text only;
 *  - `summary`   — parameterized by `category`, `paramsMerge: 'replace'`;
 *  - `filters`   — parameterized with `paramsMerge: 'merge'`.
 */
const APP_BODY = `
import { defineFace, defineTool } from '@moumantai/app'
import { column, text, image, button, invokeTool, pathRef } from '@moumantai/app/ui'
import { z } from 'zod'

const listFace = defineFace({
  id: 'list',
  label: 'All notes',
  position: 0,
  viewToolDescription: 'Show every note.',
  components: [
    column('root', ['title', 'hero', 'add']),
    text('title', pathRef('/title')),
    image('hero', { url: 'https://example.test/hero.png' }),
    button('add', 'Add', { action: invokeTool('add_note', { content: 'x' }) }),
  ],
  resolve: () => ({ title: 'expanded layout' }),
})

const listCompact = defineFace({
  id: 'list',
  kind: 'compact',
  label: 'All notes',
  position: 0,
  viewToolDescription: 'Show every note.',
  components: [column('root', ['title']), text('title', pathRef('/title'))],
  resolve: () => ({ title: 'compact layout' }),
})

const summaryFace = defineFace({
  id: 'summary',
  label: 'Summary',
  position: 1,
  params: { category: { type: 'string' } },
  viewToolDescription: 'Filter the summary by category.',
  components: [column('root', ['line']), text('line', pathRef('/line'))],
  resolve: ({ params }) => ({ line: 'category=' + String(params.category ?? 'all') }),
})

const filtersFace = defineFace({
  id: 'filters',
  label: 'Filters',
  position: 2,
  params: { category: { type: 'string' }, starred: { type: 'boolean' } },
  paramsMerge: 'merge',
  viewToolDescription: 'Chips compose; null resets one dimension.',
  components: [column('root', ['line']), text('line', pathRef('/line'))],
  resolve: ({ params }) => ({ line: JSON.stringify(params) }),
})

const addNote = defineTool({
  name: 'add_note',
  description: 'Add a note.',
  input: z.object({ content: z.string() }),
  invocation: { model: true, ui: 'direct' },
  execute: async () => ({ result: { ok: true } }),
})
`

const APP_SPEC = `{ tools: [addNote], faces: [listFace, listCompact, summaryFace, filtersFace] }`

async function mountApp(appId = 'notes'): Promise<TestPlane> {
  const p = await mountPlane()
  const { url, hash } = writeArtifact(p.buildsRoot, {
    tag: 'faces',
    body: APP_BODY,
    spec: APP_SPEC,
  })
  await p.ctx.plugin(AppRow, rowConfig({ appId, artifact: url, artifactHash: hash }))
  const lease = await p.ctx.mmtActivator.lease(appId, 'view')
  lease.release()
  await settle()
  return p
}

describe('face variants and device filtering', () => {
  it('serves the compact variant to a watch and the default elsewhere', async () => {
    plane = await mountApp()
    const compact = plane.ctx.mmtFaces.componentsFor('notes', 'list', SizeClass.COMPACT)
    const expanded = plane.ctx.mmtFaces.componentsFor('notes', 'list', SizeClass.EXPANDED)

    expect(compact.map((c) => c.id)).toEqual(['root', 'title'])
    expect(expanded.map((c) => c.id)).toEqual(['root', 'title', 'hero', 'add'])
    // A size class with no variant falls back to the authored default.
    expect(
      plane.ctx.mmtFaces.componentsFor('notes', 'list', SizeClass.UNSPECIFIED).map((c) => c.id),
    ).toEqual(['root', 'title', 'hero', 'add'])
  })

  it('drops a component the device class cannot render', async () => {
    plane = await mountApp()
    const phone = plane.ctx.mmtFaces.componentsFor(
      'notes',
      'list',
      SizeClass.EXPANDED,
      DeviceClass.PHONE,
    )
    const panel = plane.ctx.mmtFaces.componentsFor(
      'notes',
      'list',
      SizeClass.EXPANDED,
      DeviceClass.HMI_PANEL,
    )

    expect(phone.map((c) => c.id)).toEqual(['root', 'title', 'hero', 'add'])
    // `Image` is phone/watch/iot only; the panel keeps everything else.
    expect(panel.map((c) => c.id)).toEqual(['root', 'title', 'add'])
  })

  it('sends nothing to a device class it has never heard of', async () => {
    plane = await mountApp()
    const components = plane.ctx.mmtFaces.componentsFor(
      'notes',
      'list',
      SizeClass.EXPANDED,
      DeviceClass.UNSPECIFIED,
    )
    expect(components).toEqual([])
  })

  it('filterComponentsForDevice keeps Glass to HUD-safe components (drops Image)', async () => {
    plane = await mountApp()
    const all = plane.ctx.mmtFaces.componentsFor('notes', 'list', SizeClass.EXPANDED)
    const glass = filterComponentsForDevice(all, DeviceClass.GLASS)
    expect(glass.map((c) => c.id)).toEqual(['root', 'title', 'add'])
  })
})

describe('device-scoped face params', () => {
  it('keeps two devices on independent view state', async () => {
    plane = await mountApp()
    await plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'summary', { category: 'work' })
    await plane.ctx.mmtFaces.setParams('watch-1', 'notes', 'summary', { category: 'home' })

    expect(plane.ctx.mmtFaces.getParams('phone-1', 'notes', 'summary')).toEqual({
      category: 'work',
    })
    expect(plane.ctx.mmtFaces.getParams('watch-1', 'notes', 'summary')).toEqual({
      category: 'home',
    })
    expect(plane.ctx.mmtFaces.resolved('notes', 'summary', 'phone-1')?.data).toMatchObject({
      line: 'category=work',
    })
    expect(plane.ctx.mmtFaces.resolved('notes', 'summary', 'watch-1')?.data).toMatchObject({
      line: 'category=home',
    })
  })

  it('replaces the whole bag by default and composes under paramsMerge: merge', async () => {
    plane = await mountApp()
    await plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'summary', { category: 'work' })
    await plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'summary', {})
    expect(plane.ctx.mmtFaces.getParams('phone-1', 'notes', 'summary')).toEqual({})

    await plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'filters', { category: 'work' })
    await plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'filters', { starred: true })
    expect(plane.ctx.mmtFaces.getParams('phone-1', 'notes', 'filters')).toEqual({
      category: 'work',
      starred: true,
    })

    // `null` is the per-dimension reset, not a stored value.
    await plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'filters', { category: null })
    expect(plane.ctx.mmtFaces.getParams('phone-1', 'notes', 'filters')).toEqual({ starred: true })
  })

  it('rejects params that fail the face schema', async () => {
    plane = await mountApp()
    await expect(
      plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'summary', { category: 42 }),
    ).rejects.toMatchObject({ code: 'FACE_PARAMS_INVALID', faceId: 'summary' })
    await expect(
      plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'list', { category: 'x' }),
    ).rejects.toThrow(/declares no params/)
  })

  it('sweeps stored state a new generation can no longer honour', async () => {
    plane = await mountApp()
    await plane.ctx.mmtFaces.setParams('phone-1', 'notes', 'summary', { category: 'work' })
    expect(plane.ctx.mmtFaces.getParams('phone-1', 'notes', 'summary')).toEqual({
      category: 'work',
    })

    // A new artifact where `summary` bumped its paramsVersion.
    const bumped = writeArtifact(plane.buildsRoot, {
      tag: 'bumped',
      body: APP_BODY.replace(
        "params: { category: { type: 'string' } },",
        "params: { category: { type: 'string' } }, paramsVersion: 2,",
      ),
      spec: APP_SPEC,
    })
    const next = rowConfig({ appId: 'notes', artifact: bumped.url, artifactHash: bumped.hash })
    await plane.ctx.mmtActivator.update('notes', next, async () => {
      await plane!.ctx.plugin(AppRow, next)
    })
    const lease = await plane.ctx.mmtActivator.lease('notes', 'view')
    lease.release()

    // The sweep is a durable delete on the control domain's write chain, so it
    // lands a tick or two after activation rather than synchronously.
    await waitFor(
      () => Object.keys(plane!.ctx.mmtFaces.getParams('phone-1', 'notes', 'summary')).length === 0,
    )
    expect(plane.ctx.mmtFaces.getParams('phone-1', 'notes', 'summary')).toEqual({})
  })
})

describe('mounted set and invalidation', () => {
  it('resolves and announces the faces a device says it is viewing', async () => {
    plane = await mountApp()
    plane.reset()

    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:notes' })
    await settle()

    const announced = plane.of('moumantai/face/updated')
    expect(announced.map((e) => e['faceId']).sort()).toEqual(['filters', 'list', 'summary'])
    expect(plane.ctx.mmtFaces.mountedFaceIds('notes')).toEqual(
      new Set(['list', 'summary', 'filters']),
    )
    expect(plane.ctx.mmtFaces.resolved('notes', 'list')?.data).toMatchObject({
      title: 'expanded layout',
    })
  })

  it('announces an unparameterized face once, and a parameterized one per device', async () => {
    plane = await mountApp()
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:notes' })
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'watch-1', scope: 'app:notes' })
    await settle()
    plane.reset()

    plane.ctx.emit('moumantai/tool/executed', {
      appId: 'notes',
      toolName: 'add_note',
      origin: 'ui',
      isError: false,
    })
    await settle()

    const events = plane.of('moumantai/face/updated')
    const list = events.filter((e) => e['faceId'] === 'list')
    const summary = events.filter((e) => e['faceId'] === 'summary')
    // One resolution for everyone…
    expect(list).toEqual([{ appId: 'notes', faceId: 'list' }])
    // …but view state is per device, so the summary is announced per device.
    expect(summary.map((e) => e['deviceId']).sort()).toEqual(['phone-1', 'watch-1'])
  })

  it('forgets a device that left: its faces are no longer resolved for it', async () => {
    plane = await mountApp()
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:notes' })
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'watch-1', scope: 'app:notes' })
    await settle()

    plane.ctx.mmtFaces.unmount('watch-1')
    expect(plane.ctx.mmtFaces.mountedEntries('notes').map((m) => m.deviceId)).toEqual(['phone-1'])
    plane.reset()
    plane.ctx.emit('moumantai/tool/executed', {
      appId: 'notes',
      toolName: 'add_note',
      origin: 'ui',
      isError: false,
    })
    await settle()
    const summary = plane.of('moumantai/face/updated').filter((e) => e['faceId'] === 'summary')
    expect(summary.map((e) => e['deviceId'])).toEqual(['phone-1'])

    // The last one out leaves nothing mounted, so nothing is resolved at all.
    plane.ctx.mmtFaces.unmount('phone-1')
    expect(plane.ctx.mmtFaces.mountedFaceIds('notes').size).toBe(0)
  })

  it('scopes a tool-driven invalidation to the device that tapped', async () => {
    plane = await mountApp()
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:notes' })
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'watch-1', scope: 'app:notes' })
    await settle()
    plane.reset()

    plane.ctx.emit('moumantai/tool/executed', {
      appId: 'notes',
      toolName: 'add_note',
      origin: 'ui',
      deviceId: 'phone-1',
      isError: false,
    })
    await settle()

    const summary = plane.of('moumantai/face/updated').filter((e) => e['faceId'] === 'summary')
    expect(summary).toEqual([{ appId: 'notes', faceId: 'summary', deviceId: 'phone-1' }])
  })

  it('resolves nothing while no device is viewing', async () => {
    plane = await mountApp()
    await settle()
    plane.reset()

    plane.ctx.emit('moumantai/tool/executed', {
      appId: 'notes',
      toolName: 'add_note',
      origin: 'agent',
      isError: false,
    })
    await settle()

    expect(plane.of('moumantai/face/updated')).toEqual([])
  })

  it('batches many invalidations into one resolution round', async () => {
    plane = await mountApp()
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:notes' })
    await settle()
    plane.reset()

    for (let i = 0; i < 5; i += 1) {
      plane.ctx.mmtFaces.invalidate('notes')
    }
    await settle()

    const list = plane.of('moumantai/face/updated').filter((e) => e['faceId'] === 'list')
    expect(list).toHaveLength(1)
  })

  it('drops the mounted set and resolutions when the app disposes', async () => {
    plane = await mountApp()
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:notes' })
    await settle()
    expect(plane.ctx.mmtFaces.resolved('notes', 'list')).toBeDefined()

    plane.ctx.emit('moumantai/app/disposing', { appId: 'notes', generation: 1 })
    expect(plane.ctx.mmtFaces.resolved('notes', 'list')).toBeUndefined()
    expect(plane.ctx.mmtFaces.list('notes')).toEqual([])
  })
})

describe('component actions', () => {
  it('maps a tapped component id to its action', async () => {
    plane = await mountApp()
    const action = plane.ctx.mmtFaces.componentAction('notes', 'list', 'add')
    expect(action?.tool).toBe('add_note')
    expect(plane.ctx.mmtFaces.componentAction('notes', 'list', 'title')).toBeUndefined()
    expect(plane.ctx.mmtFaces.componentAction('notes', 'list', 'nope')).toBeUndefined()
  })
})

describe('face stamps', () => {
  it('carries the app build and a revision that moves with resolution', async () => {
    plane = await mountApp()
    const before = plane.ctx.mmtFaces.stamp('notes')
    plane.ctx.emit('moumantai/view/changed', { deviceId: 'phone-1', scope: 'app:notes' })
    await settle()
    const after = plane.ctx.mmtFaces.stamp('notes')

    // The stamp's `generation` is the app's BUILD, so a resolution inside one
    // build leaves it alone and only the revision moves.
    expect(after.generation).toBe(BigInt(plane.ctx.mmtActivator.generationOf('notes')))
    expect(after.generation).toBe(before.generation)
    expect(after.revision).toBeGreaterThan(before.revision)
    expect(after.epoch).toBe(before.epoch)
  })
})
