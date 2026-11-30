/**
 * `defineWidget` guards.
 *
 * A widget is a reusable expansion of primitives that gets namespaced under an
 * instance id. Wear-OS tiles — its only planned consumer — are post-cut scope,
 * but the module ships, so its four throws and its namespacing contract are
 * pinned here: the whole point of the id prefix is that two instances of the
 * same widget on one face cannot collide, and the whole point of the ref scan
 * is that a widget cannot reach outside its own namespace.
 */
import { describe, expect, it } from 'vitest'
import { defineWidget, type WidgetSpec } from '../src/define-widget.ts'
import { column, text, scaffold } from '../src/ui/index.ts'
import { SizeClass, type ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'

/** A well-formed widget: a Column over one Text, both namespaced. */
function counterSpec(): WidgetSpec<{ label: string }> {
  return {
    id: 'counter',
    build: (scope, params) => [
      column(scope.id('root'), [scope.id('value')], { spacing: 4 }),
      text(scope.id('value'), params.label),
    ],
  }
}

describe('defineWidget — spec guards', () => {
  it('requires an id', () => {
    expect(() => defineWidget({ id: '', build: () => [] })).toThrowError(
      'defineWidget: id is required',
    )
  })

  it('requires a build function', () => {
    expect(() =>
      defineWidget({ id: 'counter', build: undefined as unknown as never }),
    ).toThrowError('defineWidget: build is required')
  })

  it('rejects a non-function build, not just a missing one', () => {
    expect(() => defineWidget({ id: 'counter', build: 'nope' as unknown as never })).toThrowError(
      'defineWidget: build is required',
    )
  })

  it('validates the spec eagerly, before any instance is built', () => {
    // The guards fire at define time — a bad spec never yields a callable.
    expect(() => defineWidget({ id: '', build: () => [] })).toThrow()
  })
})

describe('defineWidget — instanceId guards', () => {
  const widget = defineWidget(counterSpec())

  it.each([
    ['empty', ''],
    ['leading digit', '1counter'],
    ['leading underscore', '_counter'],
    ['hyphen', 'my-counter'],
    ['dot', 'my.counter'],
    ['space', 'my counter'],
  ])('rejects an instanceId with a %s', (_why, instanceId) => {
    expect(() => widget(instanceId, { label: 'x' })).toThrowError(
      `defineWidget: invalid instanceId '${instanceId}'`,
    )
  })

  it("rejects a '__' inside the instanceId even though the charset allows it", () => {
    // `__` is the namespace separator; allowing it in the instance id would
    // make `a__b` + `c` collide with `a` + `b__c`.
    expect(() => widget('my__counter', { label: 'x' })).toThrowError(
      "defineWidget: invalid instanceId 'my__counter'",
    )
  })

  it.each(['c', 'counter', 'Counter', 'counter_1', 'a_b_c'])(
    'accepts the valid instanceId %s',
    (instanceId) => {
      expect(() => widget(instanceId, { label: 'x' })).not.toThrow()
    },
  )
})

describe('defineWidget — expansion ref scan', () => {
  it('refuses an expansion referencing an id the widget did not declare', () => {
    const leaky = defineWidget<Record<string, never>>({
      id: 'leaky',
      // References the face's own `content` column — outside the namespace.
      build: (scope) => [column(scope.id('root'), ['content'])],
    })
    expect(() => leaky('leak', {})).toThrowError(
      "defineWidget: widget 'leaky' references unknown id 'content'",
    )
  })

  it('refuses a reference to a sibling instance of the same widget', () => {
    const widget = defineWidget(counterSpec())
    const cross = defineWidget<Record<string, never>>({
      id: 'cross',
      build: () => [column('cross__root', ['other__value'])],
    })
    // The sibling's component exists on the face, but not in this expansion.
    expect(() => widget('other', { label: 'x' })).not.toThrow()
    expect(() => cross('cross', {})).toThrowError(
      "defineWidget: widget 'cross' references unknown id 'other__value'",
    )
  })

  it('scans every id-bearing field, not only Column children', () => {
    const chrome = defineWidget<Record<string, never>>({
      id: 'chrome',
      build: (scope) => [scaffold(scope.id('root'), { body: 'nope' })],
    })
    expect(() => chrome('chrome', {})).toThrowError(
      "defineWidget: widget 'chrome' references unknown id 'nope'",
    )
  })

  it('accepts an empty expansion', () => {
    const empty = defineWidget<Record<string, never>>({ id: 'empty', build: () => [] })
    expect(empty('empty', {})).toEqual([])
  })
})

describe('defineWidget — happy path', () => {
  it('namespaces every id under the instance and resolves internal refs', () => {
    const widget = defineWidget(counterSpec())
    const defs = widget('steps', { label: 'Steps' })

    expect(defs.map((d) => d.id)).toEqual(['steps__root', 'steps__value'])
    const root = defs[0]!
    expect(root.component?.case).toBe('column')
    expect((root.component!.value as { children: string[] }).children).toEqual(['steps__value'])
    const value = defs[1]!
    expect(value.component?.case).toBe('text')
  })

  it('keeps two instances of the same widget disjoint', () => {
    const widget = defineWidget(counterSpec())
    const a = widget('steps', { label: 'Steps' })
    const b = widget('floors', { label: 'Floors' })
    const ids = [...a, ...b].map((d) => d.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('threads params and sizeClass through to build', () => {
    const seen: Array<{ params: unknown; sizeClass: SizeClass | undefined }> = []
    const spy = defineWidget<{ n: number }>({
      id: 'spy',
      build: (scope, params, sizeClass) => {
        seen.push({ params, sizeClass })
        return [text(scope.id('t'), String(params.n))]
      },
    })

    spy('one', { n: 1 })
    spy('two', { n: 2 }, SizeClass.COMPACT)

    expect(seen).toEqual([
      { params: { n: 1 }, sizeClass: undefined },
      { params: { n: 2 }, sizeClass: SizeClass.COMPACT },
    ])
  })

  it('freezes the expansion so a caller cannot mutate a shared tree', () => {
    const widget = defineWidget(counterSpec())
    const defs = widget('steps', { label: 'Steps' })
    expect(Object.isFrozen(defs)).toBe(true)
    expect(() => {
      ;(defs as ComponentDef[]).push(text('sneaky', 'x'))
    }).toThrow()
  })
})
