import { describe, expect, it } from 'vitest'
import { defineFace } from '@moumantai/app'
import { chip, column, invokeTool, scaffold, text, topBar } from '@moumantai/app/ui'
import { FaceRegistry, registerFaces } from '../src/faces/face-loader.ts'

const resolve = () => ({})

/** The compact layout has no room for a control; the expanded one adds a chip. */
function variants() {
  const compact = defineFace({
    id: 'today',
    label: 'Today',
    position: 0,
    kind: 'compact',
    viewToolDescription: 'Today, small screens.',
    components: [
      scaffold('root', { body: 'content' }),
      column('content', ['title']),
      text('title', 'Today'),
    ],
    resolve,
  })
  const expanded = defineFace({
    id: 'today',
    label: 'Today',
    position: 0,
    kind: 'expanded',
    viewToolDescription: 'Today, large screens.',
    components: [
      scaffold('root', { body: 'content' }),
      column('content', ['title', 'add_chip']),
      text('title', 'Today'),
      chip('add_chip', 'Add meal', { action: invokeTool('add_meal') }),
    ],
    resolve,
  })
  return { compact, expanded }
}

describe('FaceRegistry component actions across size variants', () => {
  it('resolves a control that exists only on the expanded variant', () => {
    const registry = new FaceRegistry()
    const { compact, expanded } = variants()
    registerFaces(registry, [compact, expanded], { skipValidation: true })

    expect(registry.actionFor('today', 'add_chip')?.tool).toBe('add_meal')
    expect(registry.actionFor('today', 'title')).toBeUndefined()
  })

  it('indexes the variant even when it is registered before the default', () => {
    const registry = new FaceRegistry()
    const { compact, expanded } = variants()
    registerFaces(registry, [expanded, compact], { skipValidation: true })

    expect(registry.actionFor('today', 'add_chip')?.tool).toBe('add_meal')
  })

  it('resolves a TopBar back button, which names its Action `navigation_action`', () => {
    // Every other component calls the field `action`. Indexing only that name
    // left a TopBar unresolvable by component id, which stayed hidden while
    // `resolve()` could still fall back to reading the tap's `action_id` as a
    // tool name — so the PWA's back button was already failing and Android's
    // started to the moment it stopped sending tool names.
    const registry = new FaceRegistry()
    const face = defineFace({
      id: 'detail',
      label: 'Detail',
      position: 0,
      viewToolDescription: 'One entry.',
      components: [
        scaffold('root', { top_bar: 'bar', body: 'content' }),
        topBar('bar', 'Detail', { navigation_action: invokeTool('go_home') }),
        column('content', ['title']),
        text('title', 'Detail'),
      ],
      resolve,
    })
    registerFaces(registry, [face], { skipValidation: true })

    expect(registry.actionFor('detail', 'bar')?.tool).toBe('go_home')
  })

  it('still indexes an ordinary component by its `action` field', () => {
    // The companion to the TopBar case: the common path must not regress.
    const registry = new FaceRegistry()
    const { compact, expanded } = variants()
    registerFaces(registry, [compact, expanded], { skipValidation: true })

    expect(registry.actionFor('today', 'add_chip')?.tool).toBe('add_meal')
  })

  it('lets the default win when two layouts reuse one component id', () => {
    const registry = new FaceRegistry()
    const { expanded } = variants()
    const compactWithChip = defineFace({
      id: 'today',
      label: 'Today',
      position: 0,
      kind: 'compact',
      viewToolDescription: 'Today, small screens.',
      components: [
        scaffold('root', { body: 'content' }),
        column('content', ['add_chip']),
        chip('add_chip', 'Add', { action: invokeTool('add_meal_quick') }),
      ],
      resolve,
    })
    registerFaces(registry, [compactWithChip, expanded], { skipValidation: true })

    // `compact` is the default variant, so its action is the one a tap resolves to.
    expect(registry.actionFor('today', 'add_chip')?.tool).toBe('add_meal_quick')
  })
})
