/**
 * The eight v1 SDK patterns.
 *
 * A pattern is a static expansion into primitives — no branching on
 * form-factor, no renderer knowledge. Its contract is therefore entirely the
 * tree it emits: which components, which ids, which props. Face authors wire
 * the pattern's outer id into a parent's `children`, so the *first* emitted
 * def carrying `id` is load-bearing, and the `<id>__part` child ids are what
 * `face-validation` resolves refs against. This suite pins that shape for each
 * pattern — structure, not a snapshot blob.
 */
import { describe, expect, it } from 'vitest'
import {
  actionRow,
  detailHeader,
  emptyState,
  hero,
  invokeTool,
  kpi,
  loadMore,
  pathRef,
  progressRing,
  sectionHeader,
  statusBadge,
  text,
} from '../src/ui/index.ts'
import * as patterns from '../src/ui/patterns/index.ts'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'

// ---------------------------------------------------------------------------
// Readers — one place that knows the wire shape.
// ---------------------------------------------------------------------------

type Dyn = { value?: { case?: string; value?: unknown } } | undefined

const caseOf = (d: ComponentDef | undefined): string | undefined => d?.component?.case
const propsOf = <T = Record<string, unknown>>(d: ComponentDef | undefined): T =>
  d?.component?.value as T
const literal = (dyn: Dyn): unknown =>
  dyn?.value?.case === 'literal' ? dyn.value.value : undefined
const refPath = (dyn: Dyn): unknown => (dyn?.value?.case === 'path' ? dyn.value.value : undefined)
const byId = (defs: ComponentDef[], id: string): ComponentDef | undefined =>
  defs.find((d) => d.id === id)

const ADD = invokeTool('add_thing')
const EDIT = invokeTool('edit_thing')

// ---------------------------------------------------------------------------
// index barrel
// ---------------------------------------------------------------------------

describe('patterns barrel', () => {
  it('exports exactly the eight v1 patterns as functions', () => {
    expect(Object.keys(patterns).sort()).toEqual([
      'actionRow',
      'detailHeader',
      'emptyState',
      'hero',
      'kpi',
      'loadMore',
      'sectionHeader',
      'statusBadge',
    ])
    for (const fn of Object.values(patterns)) expect(typeof fn).toBe('function')
  })
})

// ---------------------------------------------------------------------------
// hero
// ---------------------------------------------------------------------------

describe('hero', () => {
  it('wraps the child in a centered Box that references it by id', () => {
    const ring = progressRing('ring', pathRef('/percent'), 100, { size: 80 })
    const defs = hero('hero_box', ring)

    expect(defs).toHaveLength(2)
    expect(defs.map((d) => d.id)).toEqual(['hero_box', 'ring'])
    expect(caseOf(defs[0])).toBe('box')
    const box = propsOf<{ children: string[]; contentAlignment: string }>(defs[0])
    expect(box.children).toEqual(['ring'])
    expect(box.contentAlignment).toBe('center')
  })

  it('emits the child def itself, so the face does not have to repeat it', () => {
    const child = text('headline', 'Today')
    const defs = hero('hero_box', child)
    expect(defs[1]).toBe(child)
  })

  it('threads whatever id the child carries, including an empty one', () => {
    const defs = hero('hero_box', text('', 'x'))
    expect(propsOf<{ children: string[] }>(defs[0]).children).toEqual([''])
  })
})

// ---------------------------------------------------------------------------
// kpi
// ---------------------------------------------------------------------------

describe('kpi', () => {
  it('stacks value over label in a centered Column with __value / __label ids', () => {
    const defs = kpi('total', pathRef('/total_display'), 'spent this month')

    expect(defs.map((d) => d.id)).toEqual(['total', 'total__value', 'total__label'])
    expect(defs.map(caseOf)).toEqual(['column', 'text', 'text'])

    const col = propsOf<{ children: string[]; spacing: number; horizontalAlignment: string }>(
      defs[0],
    )
    expect(col.children).toEqual(['total__value', 'total__label'])
    expect(col.spacing).toBe(2)
    expect(col.horizontalAlignment).toBe('center')
  })

  it('binds the value to its path and the label to its literal', () => {
    const defs = kpi('total', pathRef('/total_display'), 'spent this month')
    expect(refPath(propsOf<{ text: Dyn }>(defs[1]).text)).toBe('/total_display')
    expect(literal(propsOf<{ text: Dyn }>(defs[2]).text)).toBe('spent this month')
  })

  it('defaults typography to displayMedium / labelMedium', () => {
    const defs = kpi('total', '12', 'items')
    expect(propsOf<{ typography: string }>(defs[1]).typography).toBe('displayMedium')
    expect(propsOf<{ typography: string }>(defs[2]).typography).toBe('labelMedium')
  })

  it('lets options override either typography role independently', () => {
    const defs = kpi('total', '12', 'items', { valueTypography: 'headlineSmall' })
    expect(propsOf<{ typography: string }>(defs[1]).typography).toBe('headlineSmall')
    expect(propsOf<{ typography: string }>(defs[2]).typography).toBe('labelMedium')

    const both = kpi('total', '12', 'items', {
      valueTypography: 'headlineSmall',
      labelTypography: 'bodySmall',
    })
    expect(propsOf<{ typography: string }>(both[2]).typography).toBe('bodySmall')
  })
})

// ---------------------------------------------------------------------------
// emptyState
// ---------------------------------------------------------------------------

describe('emptyState', () => {
  it('emits a centered Column over a single message Text when there is no CTA', () => {
    const defs = emptyState('empty_msg', 'No tasks yet')

    expect(defs.map((d) => d.id)).toEqual(['empty_msg', 'empty_msg__message'])
    expect(defs.map(caseOf)).toEqual(['column', 'text'])

    const col = propsOf<{ children: string[]; spacing: number; horizontalAlignment: string }>(
      defs[0],
    )
    expect(col.children).toEqual(['empty_msg__message'])
    expect(col.spacing).toBe(12)
    expect(col.horizontalAlignment).toBe('center')

    const msg = propsOf<{ text: Dyn; typography: string; textAlign: string }>(defs[1])
    expect(literal(msg.text)).toBe('No tasks yet')
    expect(msg.typography).toBe('bodyMedium')
    expect(msg.textAlign).toBe('center')
  })

  it('appends a __primary Button when a CTA is given', () => {
    const defs = emptyState('empty_msg', 'No tasks yet', {
      action: { label: 'Add task', action: ADD },
    })

    expect(defs.map((d) => d.id)).toEqual(['empty_msg', 'empty_msg__message', 'empty_msg__primary'])
    expect(propsOf<{ children: string[] }>(defs[0]).children).toEqual([
      'empty_msg__message',
      'empty_msg__primary',
    ])

    const btn = propsOf<{ text: Dyn; action: { tool: string } }>(byId(defs, 'empty_msg__primary'))
    expect(caseOf(byId(defs, 'empty_msg__primary'))).toBe('button')
    expect(literal(btn.text)).toBe('Add task')
    expect(btn.action.tool).toBe('add_thing')
  })

  it('puts the remaining options on the outer Column as a modifier, not on the CTA', () => {
    const defs = emptyState('empty_msg', 'No tasks yet', {
      visible: pathRef('/empty'),
      padding: 16,
      action: { label: 'Add task', action: ADD },
    })
    const mod = propsOf<{ modifier?: { visible?: Dyn; padding?: unknown } }>(defs[0]).modifier
    expect(refPath(mod?.visible)).toBe('/empty')
    expect(mod?.padding).toBeDefined()
    // `action` was destructured out — it never reaches the modifier builder.
    expect(
      propsOf<{ modifier?: unknown }>(byId(defs, 'empty_msg__primary')).modifier,
    ).toBeUndefined()
  })

  it('accepts a path-bound message', () => {
    const defs = emptyState('empty_msg', pathRef('/empty_text'))
    expect(refPath(propsOf<{ text: Dyn }>(defs[1]).text)).toBe('/empty_text')
  })
})

// ---------------------------------------------------------------------------
// actionRow
// ---------------------------------------------------------------------------

describe('actionRow', () => {
  it('emits an end-aligned Row over one Fab when there is no secondary', () => {
    const defs = actionRow('actions', { label: 'Log meal', action: ADD })

    expect(defs.map((d) => d.id)).toEqual(['actions', 'actions__primary'])
    expect(defs.map(caseOf)).toEqual(['row', 'fab'])

    const row = propsOf<{
      children: string[]
      spacing: number
      horizontalArrangement: string
      verticalAlignment: string
    }>(defs[0])
    expect(row.children).toEqual(['actions__primary'])
    expect(row.spacing).toBe(8)
    expect(row.horizontalArrangement).toBe('end')
    expect(row.verticalAlignment).toBe('center')

    const primary = propsOf<{ label: Dyn; icon: Dyn; action: { tool: string } }>(defs[1])
    expect(literal(primary.label)).toBe('Log meal')
    expect(primary.action.tool).toBe('add_thing')
    expect(primary.icon).toBeUndefined()
  })

  it('puts the secondary Button FIRST in the row and spaces the two apart', () => {
    const defs = actionRow(
      'actions',
      { label: 'Log meal', action: ADD },
      { label: 'Edit', action: EDIT, icon: 'edit' },
    )

    const row = propsOf<{ children: string[]; horizontalArrangement: string }>(defs[0])
    // Reading order: secondary on the left, primary Fab on the right.
    expect(row.children).toEqual(['actions__secondary', 'actions__primary'])
    expect(row.horizontalArrangement).toBe('spaceBetween')

    // The Fab is still emitted before the Button, but ids are what bind.
    expect(defs.map((d) => d.id)).toEqual(['actions', 'actions__primary', 'actions__secondary'])
    expect(defs.map(caseOf)).toEqual(['row', 'fab', 'button'])
  })

  it('gives the secondary quiet emphasis and threads its icon + action', () => {
    const defs = actionRow(
      'actions',
      { label: 'Log meal', action: ADD },
      { label: 'Edit', action: EDIT, icon: 'edit' },
    )
    const btn = propsOf<{
      text: Dyn
      icon: Dyn
      emphasis: string
      action: { tool: string }
    }>(byId(defs, 'actions__secondary'))
    expect(btn.emphasis).toBe('quiet')
    expect(literal(btn.text)).toBe('Edit')
    expect(literal(btn.icon)).toBe('edit')
    expect(btn.action.tool).toBe('edit_thing')
  })

  it('threads the primary icon when given — the wire stays Fab on every device', () => {
    const defs = actionRow('actions', { label: 'Log meal', action: ADD, icon: 'add' })
    expect(caseOf(defs[1])).toBe('fab')
    expect(literal(propsOf<{ icon: Dyn }>(defs[1]).icon)).toBe('add')
  })
})

// ---------------------------------------------------------------------------
// detailHeader
// ---------------------------------------------------------------------------

describe('detailHeader', () => {
  it('emits exactly one TopBar carrying the title', () => {
    const defs = detailHeader('header', 'Sports')
    expect(defs).toHaveLength(1)
    expect(defs[0]!.id).toBe('header')
    expect(caseOf(defs[0])).toBe('topBar')
    expect(literal(propsOf<{ title: Dyn }>(defs[0]).title)).toBe('Sports')
  })

  it('threads navigation_action and trailing action ids straight through', () => {
    const back = invokeTool('go_back')
    const defs = detailHeader('header', 'Sports', {
      navigation_action: back,
      actions: ['refresh_icon', 'filter_icon'],
    })
    const bar = propsOf<{ navigationAction: { tool: string }; actions: string[] }>(defs[0])
    expect(bar.navigationAction.tool).toBe('go_back')
    // These are component-id refs; face-validation resolves them.
    expect(bar.actions).toEqual(['refresh_icon', 'filter_icon'])
  })

  it('accepts a path-bound title', () => {
    const defs = detailHeader('header', pathRef('/league_name'))
    expect(refPath(propsOf<{ title: Dyn }>(defs[0]).title)).toBe('/league_name')
  })

  it('defaults to no chrome in the optional slots', () => {
    const bar = propsOf<{ navigationAction?: unknown; actions: string[] }>(
      detailHeader('header', 'Sports')[0],
    )
    expect(bar.navigationAction).toBeUndefined()
    expect(bar.actions).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// sectionHeader
// ---------------------------------------------------------------------------

describe('sectionHeader', () => {
  it('collapses to a single bold labelLarge Text when there is no subtitle', () => {
    const defs = sectionHeader('hdr', 'Today')
    expect(defs).toHaveLength(1)
    expect(defs[0]!.id).toBe('hdr')
    expect(caseOf(defs[0])).toBe('text')
    const t = propsOf<{ text: Dyn; typography: string; fontWeight: string }>(defs[0])
    expect(literal(t.text)).toBe('Today')
    expect(t.typography).toBe('labelLarge')
    expect(t.fontWeight).toBe('bold')
  })

  it('expands into a Column with __title / __supporting when a subtitle is given', () => {
    const defs = sectionHeader('hdr', 'Completed', { supporting: pathRef('/done_count') })

    expect(defs.map((d) => d.id)).toEqual(['hdr', 'hdr__title', 'hdr__supporting'])
    expect(defs.map(caseOf)).toEqual(['column', 'text', 'text'])

    const col = propsOf<{ children: string[]; spacing: number }>(defs[0])
    expect(col.children).toEqual(['hdr__title', 'hdr__supporting'])
    expect(col.spacing).toBe(2)

    const title = propsOf<{ typography: string; fontWeight: string }>(defs[1])
    expect(title.typography).toBe('labelLarge')
    expect(title.fontWeight).toBe('bold')

    const sub = propsOf<{ text: Dyn; typography: string }>(defs[2])
    expect(sub.typography).toBe('labelSmall')
    expect(refPath(sub.text)).toBe('/done_count')
  })

  it('treats an explicitly-undefined supporting as absent', () => {
    // The branch tests `supporting === undefined`, not truthiness.
    expect(sectionHeader('hdr', 'Today', { supporting: undefined })).toHaveLength(1)
  })

  it('does NOT collapse for an empty-string subtitle', () => {
    const defs = sectionHeader('hdr', 'Today', { supporting: '' })
    expect(defs).toHaveLength(3)
    expect(literal(propsOf<{ text: Dyn }>(defs[2]).text)).toBe('')
  })

  it('hangs the visibility gate on the outermost component in both shapes', () => {
    const flat = sectionHeader('hdr', 'Today', { visible: pathRef('/has_today') })
    expect(refPath(propsOf<{ modifier?: { visible?: Dyn } }>(flat[0]).modifier?.visible)).toBe(
      '/has_today',
    )

    const nested = sectionHeader('hdr', 'Today', {
      supporting: '3',
      visible: pathRef('/has_today'),
    })
    expect(refPath(propsOf<{ modifier?: { visible?: Dyn } }>(nested[0]).modifier?.visible)).toBe(
      '/has_today',
    )
    // Children are not independently gated — the Column collapses the section.
    expect(propsOf<{ modifier?: unknown }>(nested[1]).modifier).toBeUndefined()
    expect(propsOf<{ modifier?: unknown }>(nested[2]).modifier).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// statusBadge
// ---------------------------------------------------------------------------

describe('statusBadge', () => {
  it('emits a single Chip carrying the label', () => {
    const defs = statusBadge('live_pill', 'LIVE')
    expect(defs).toHaveLength(1)
    expect(defs[0]!.id).toBe('live_pill')
    expect(caseOf(defs[0])).toBe('chip')
    expect(literal(propsOf<{ label: Dyn }>(defs[0]).label)).toBe('LIVE')
  })

  it('renders as an assist chip — no selected binding — by default', () => {
    const chipProps = propsOf<{ selected?: unknown; icon?: unknown; tone?: string }>(
      statusBadge('live_pill', 'LIVE')[0],
    )
    expect(chipProps.selected).toBeUndefined()
    expect(chipProps.icon).toBeUndefined()
    expect(chipProps.tone).toBeUndefined()
  })

  it('threads selected, icon, and tone', () => {
    const defs = statusBadge('live_pill', 'LIVE', {
      selected: pathRef('$.is_live'),
      icon: 'sensors',
      tone: 'error',
    })
    const chipProps = propsOf<{ selected: Dyn; icon: Dyn; tone: string }>(defs[0])
    // Item-scope path, resolved per list row.
    expect(refPath(chipProps.selected)).toBe('$.is_live')
    expect(literal(chipProps.icon)).toBe('sensors')
    expect(chipProps.tone).toBe('error')
  })

  it('keeps a literal selected flag literal', () => {
    const defs = statusBadge('live_pill', 'LIVE', { selected: true })
    expect(literal(propsOf<{ selected: Dyn }>(defs[0]).selected)).toBe(true)
  })

  it('passes the leftover ModifierProps to the chip modifier', () => {
    const defs = statusBadge('live_pill', 'LIVE', { visible: pathRef('/live'), weight: 1 })
    const mod = propsOf<{ modifier?: { visible?: Dyn; weight?: number } }>(defs[0]).modifier
    expect(refPath(mod?.visible)).toBe('/live')
    expect(mod?.weight).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// loadMore
// ---------------------------------------------------------------------------

describe('loadMore', () => {
  const more = invokeTool('list_more', { offset: pathRef('/next_offset') })

  it('emits a single quiet Button with the default expand_more icon', () => {
    const defs = loadMore('more_btn', 'Load more', more)
    expect(defs).toHaveLength(1)
    expect(defs[0]!.id).toBe('more_btn')
    expect(caseOf(defs[0])).toBe('button')

    const btn = propsOf<{ text: Dyn; icon: Dyn; emphasis: string; action: { tool: string } }>(
      defs[0],
    )
    expect(literal(btn.text)).toBe('Load more')
    expect(btn.emphasis).toBe('quiet')
    expect(literal(btn.icon)).toBe('expand_more')
    expect(btn.action.tool).toBe('list_more')
  })

  it('lets the icon be overridden', () => {
    const defs = loadMore('more_btn', 'Load more', more, { icon: 'more_horiz' })
    expect(literal(propsOf<{ icon: Dyn }>(defs[0]).icon)).toBe('more_horiz')
  })

  it('binds enabled to the has-more flag', () => {
    const defs = loadMore('more_btn', 'Load more', more, { enabled: pathRef('/has_more') })
    expect(refPath(propsOf<{ enabled: Dyn }>(defs[0]).enabled)).toBe('/has_more')
  })

  it('leaves enabled unset when no flag is given', () => {
    expect(
      propsOf<{ enabled?: unknown }>(loadMore('more_btn', 'More', more)[0]).enabled,
    ).toBeUndefined()
  })

  it('routes the leftover ModifierProps to the modifier, not to button props', () => {
    const defs = loadMore('more_btn', 'Load more', more, {
      enabled: pathRef('/has_more'),
      width: 'grow',
    })
    // `width: 'grow'` normalizes to weight 1 in buildModifier.
    const mod = propsOf<{ modifier?: { weight?: number; width?: unknown } }>(defs[0]).modifier
    expect(mod?.weight).toBe(1)
    expect(mod?.width).toBeUndefined()
  })

  it('keeps the action args, including path placeholders', () => {
    const defs = loadMore('more_btn', 'Load more', more)
    const action = propsOf<{ action: { args?: Record<string, unknown> } }>(defs[0]).action
    expect(action.args).toEqual({ offset: { path: '/next_offset' } })
  })
})
