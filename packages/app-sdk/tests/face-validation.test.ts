/**
 * Compact-discipline guards (T6.6 lane O).
 *
 * A compact face is what a watch or a small panel gets, and its failure mode is
 * silent: the renderer draws what it was given, off the bottom of a 192dp round
 * screen, and reports nothing. v1 caught the three common mistakes at
 * `defineFace` time and warned; the v2 port dropped them. These are WARNINGS on
 * purpose — the numbers are guidance, and a face that knowingly exceeds one
 * still has to load, so the suite pins both halves: the warning appears, and
 * nothing throws.
 */
import { describe, expect, it } from 'vitest'
import { defineFace } from '../src/define-face.ts'
import { enforceFaceValidation, validateFaceComponents } from '../src/face-validation.ts'
import type { FaceDefinition } from '../src/types.ts'
import { chip, column, progressRing, row, scaffold, text } from '../src/ui/index.ts'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'

/** A face over a body Column, in either size class. */
function faceOver(body: ComponentDef[], kind?: 'compact' | 'expanded'): FaceDefinition {
  const bodyChildren = body.map((c) => c.id)
  return defineFace({
    id: 'glance',
    label: 'Glance',
    position: 0,
    ...(kind === undefined ? {} : { kind }),
    viewToolDescription: 'Show the glance face.',
    components: [scaffold('root', { body: 'body' }), column('body', bodyChildren), ...body],
    resolve: () => ({}),
  })
}

const compactIssues = (body: ComponentDef[]) =>
  validateFaceComponents(faceOver(body, 'compact')).filter(
    (issue) => issue.code === 'compact-discipline',
  )

describe('compact discipline', () => {
  it('flags a body Column that is longer than a glance', () => {
    const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => text(id, id))
    const issues = compactIssues(seven)

    expect(issues).toHaveLength(1)
    expect(issues[0]!.level).toBe('warning')
    expect(issues[0]!.message).toContain('7 children')
    expect(issues[0]!.componentId).toBe('body')

    // Six is the limit, not a suggestion one under it.
    expect(compactIssues(seven.slice(0, 6))).toEqual([])
  })

  it('flags a horizontal row of selectable chips, which overflows a round screen', () => {
    const chips = ['all', 'food', 'rent'].map((id) => chip(id, id, { selected: true }))
    const issues = compactIssues([
      row(
        'filters',
        chips.map((c) => c.id),
      ),
      ...chips,
    ])

    expect(issues).toHaveLength(1)
    expect(issues[0]!.message).toContain('3 selectable chips')
    expect(issues[0]!.componentId).toBe('filters')

    // A chip with no `selected` binding is a button, not a filter dimension.
    const plain = ['all', 'food', 'rent'].map((id) => chip(id, id))
    expect(
      compactIssues([
        row(
          'filters',
          plain.map((c) => c.id),
        ),
        ...plain,
      ]),
    ).toEqual([])
  })

  it('flags a ring that leaves no room for the rest of the face', () => {
    const issues = compactIssues([progressRing('ring', 50, 100, { size: 180 })])

    expect(issues).toHaveLength(1)
    expect(issues[0]!.message).toContain('180dp')
    expect(compactIssues([progressRing('ring', 50, 100, { size: 88 })])).toEqual([])
  })

  it('says nothing about a face that is not compact', () => {
    // The limits describe a 192dp round screen. The identical graph on a phone
    // is fine, and warning about it would train authors to ignore the channel.
    const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => text(id, id))
    const body = [...seven, progressRing('ring', 50, 100, { size: 180 })]
    for (const kind of [undefined, 'expanded'] as const) {
      const issues = validateFaceComponents(faceOver(body, kind)).filter(
        (i) => i.code === 'compact-discipline',
      )
      expect(issues, `kind=${String(kind)}`).toEqual([])
    }
  })

  it('never refuses the face — guidance, not policy', () => {
    const body = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => text(id, id))
    // `defineFace` accepted it above; `enforceFaceValidation` is the choke point
    // that throws on errors, and a warning must pass straight through it.
    expect(() => enforceFaceValidation(faceOver(body, 'compact'), 'test')).not.toThrow()
  })

  it('still refuses the errors it always refused', () => {
    // The old behaviour: a dangling id reference is fatal whatever the size class.
    const broken = defineFace({
      id: 'glance',
      label: 'Glance',
      position: 0,
      kind: 'compact',
      viewToolDescription: 'Show the glance face.',
      components: [scaffold('root', { body: 'body' }), column('body', ['missing'])],
      resolve: () => ({}),
    })
    expect(() => enforceFaceValidation(broken, 'test')).toThrow(/unknown-ref/)
  })
})
