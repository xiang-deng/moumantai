/**
 * Every `FaceValidationIssue.code` the validator can produce.
 *
 * `face-validation.test.ts` next door covers `compact-discipline` (and, via
 * `enforceFaceValidation`, `unknown-ref`). This file pins the remaining codes,
 * because a face that fails validation silently renders blank on the device and
 * a code that stops firing is invisible until an app ships broken. Assertions
 * are on `code` + `componentId` — the stable surface — not on message prose.
 *
 * Fixtures build `FaceDefinition` literals rather than calling `defineFace`:
 * some codes (`missing-view-tool-description`) exist precisely for faces that
 * bypass `defineFace`, so the validator must be reachable without it.
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { ComponentDefSchema, type ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import {
  enforceFaceValidation,
  validateFaceComponents,
  type FaceValidationIssue,
} from '../src/face-validation.ts'
import type { FaceDefinition } from '../src/types.ts'
import {
  card,
  checkBox,
  column,
  dateTimeInput,
  divider,
  image,
  invokeTool,
  list,
  listItem,
  scaffold,
  select,
  slider,
  switchToggle,
  text,
  textField,
} from '../src/ui/index.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

/** A FaceDefinition literal with sane defaults; `over` replaces any field. */
function face(over: Partial<FaceDefinition> & { components: ComponentDef[] }): FaceDefinition {
  return {
    id: 'notes',
    label: 'Notes',
    position: 0,
    viewToolDescription: 'Show notes.',
    resolve: () => ({}),
    ...over,
  }
}

const issuesFor = (f: FaceDefinition): FaceValidationIssue[] => validateFaceComponents(f)
const codesFor = (f: FaceDefinition): string[] => issuesFor(f).map((i) => i.code)
const withCode = (f: FaceDefinition, code: string): FaceValidationIssue[] =>
  issuesFor(f).filter((i) => i.code === code)

/** A minimal well-formed face body: Scaffold root → Column body → children. */
function bodyFace(children: ComponentDef[], over: Partial<FaceDefinition> = {}): FaceDefinition {
  return face({
    components: [
      scaffold('root', { body: 'body' }),
      column(
        'body',
        children.map((c) => c.id),
      ),
      ...children,
    ],
    ...over,
  })
}

// ---------------------------------------------------------------------------
// missing-root
// ---------------------------------------------------------------------------

describe('missing-root', () => {
  it('fires when no component is named root', () => {
    const f = face({ components: [column('body', ['t']), text('t', 'x')] })
    const found = withCode(f, 'missing-root')
    expect(found).toHaveLength(1)
    expect(found[0]!.level).toBe('error')
    // No component to blame — the face as a whole is at fault.
    expect(found[0]!.componentId).toBeUndefined()
    expect(found[0]!.message).toContain('id="root"')
  })

  it('fires when root is neither Scaffold nor Column, blaming root', () => {
    const f = face({ components: [card('root', ['t']), text('t', 'x')] })
    const found = withCode(f, 'missing-root')
    expect(found).toHaveLength(1)
    expect(found[0]!.level).toBe('error')
    expect(found[0]!.componentId).toBe('root')
    expect(found[0]!.message).toContain('Scaffold or Column')
  })

  it.each([
    ['Divider', divider('root')],
    ['List', list('root', '/items', 'row')],
    ['ListItem', listItem('root', 'x')],
  ])('rejects a %s root', (_label, root) => {
    const f = face({ components: [root, listItem('row', 'x')] })
    expect(codesFor(f)).toContain('missing-root')
  })

  it('reports an unset variant as such rather than crashing', () => {
    // A wrapper with no oneof set — reachable via a hand-rolled ComponentDef.
    const bare = create(ComponentDefSchema, { id: 'root' })
    const found = withCode(face({ components: [bare] }), 'missing-root')
    expect(found).toHaveLength(1)
    expect(found[0]!.message).toContain('unset')
  })

  it.each([
    ['Scaffold', scaffold('root', { body: 'body' })],
    ['Column', column('root', ['body'])],
  ])('accepts a %s root', (_label, root) => {
    const f = face({ components: [root, column('body', [])] })
    expect(codesFor(f)).not.toContain('missing-root')
  })

  it('says nothing at all about a face with no components', () => {
    // A resolve-only / placeholder face — flagging missing-root here would be
    // a false positive.
    expect(issuesFor(face({ components: [] }))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// duplicate-id
// ---------------------------------------------------------------------------

describe('duplicate-id', () => {
  it('fires once for a repeated id, naming it', () => {
    const f = bodyFace([text('dup', 'a'), text('dup', 'b')])
    const found = withCode(f, 'duplicate-id')
    expect(found).toHaveLength(1)
    expect(found[0]!.level).toBe('error')
    expect(found[0]!.componentId).toBe('dup')
  })

  it('fires once per extra copy', () => {
    const f = face({
      components: [
        scaffold('root', { body: 'body' }),
        column('body', ['dup']),
        text('dup', 'a'),
        text('dup', 'b'),
        text('dup', 'c'),
      ],
    })
    expect(withCode(f, 'duplicate-id')).toHaveLength(2)
  })

  it('does not treat a duplicated id as a dangling reference', () => {
    // The id IS known — it is known twice. `unknown-ref` must stay silent.
    const f = bodyFace([text('dup', 'a'), text('dup', 'b')])
    expect(codesFor(f)).not.toContain('unknown-ref')
  })

  it('ignores empty-id wrappers, which are not the face author’s problem', () => {
    const f = face({
      components: [
        scaffold('root', { body: 'body' }),
        column('body', []),
        create(ComponentDefSchema, {}),
        create(ComponentDefSchema, {}),
      ],
    })
    expect(codesFor(f)).not.toContain('duplicate-id')
  })
})

// ---------------------------------------------------------------------------
// unknown-variant (Image fit — the one closed-set string left at runtime)
// ---------------------------------------------------------------------------

describe('unknown-variant', () => {
  it('warns about an unknown Image fit, naming the component', () => {
    const f = bodyFace([image('pic', '/url', { fit: 'coverr' as never })])
    const found = withCode(f, 'unknown-variant')
    expect(found).toHaveLength(1)
    // A typo collapses to `contain` on the device — worth a warning, not an error.
    expect(found[0]!.level).toBe('warning')
    expect(found[0]!.componentId).toBe('pic')
    expect(found[0]!.message).toContain('coverr')
  })

  it.each(['contain', 'crop', 'fill', 'fillHeight', 'fillWidth', 'none'])(
    'accepts the catalog fit mode %s',
    (fit) => {
      const f = bodyFace([image('pic', '/url', { fit: fit as never })])
      expect(codesFor(f)).not.toContain('unknown-variant')
    },
  )

  it.each(['cover', 'fillBounds', 'fit', 'inside'])('accepts the fit alias %s', (fit) => {
    const f = bodyFace([image('pic', '/url', { fit: fit as never })])
    expect(codesFor(f)).not.toContain('unknown-variant')
  })

  it('says nothing when fit is unset', () => {
    expect(codesFor(bodyFace([image('pic', '/url')]))).not.toContain('unknown-variant')
  })

  it('does not look for fit on non-Image components', () => {
    const f = bodyFace([text('t', 'x'), card('c', [])])
    expect(codesFor(f)).not.toContain('unknown-variant')
  })
})

// ---------------------------------------------------------------------------
// list-template-input
// ---------------------------------------------------------------------------

/** A face whose list template is a Column over `inputs`. */
function listFace(inputs: ComponentDef[]): FaceDefinition {
  return face({
    components: [
      scaffold('root', { body: 'body' }),
      column('body', ['rows']),
      list('rows', '/items', 'row'),
      column(
        'row',
        inputs.map((c) => c.id),
      ),
      ...inputs,
    ],
  })
}

describe('list-template-input', () => {
  it('rejects a TextField in a list template — it always writes to $form', () => {
    const found = withCode(listFace([textField('note', '', 'Note')]), 'list-template-input')
    expect(found).toHaveLength(1)
    expect(found[0]!.level).toBe('error')
    expect(found[0]!.componentId).toBe('note')
    expect(found[0]!.message).toContain('TextField')
  })

  it('rejects a TextField unconditionally — an action is no escape hatch', () => {
    // There is no fire-on-keystroke mode, so `TextFieldOptions` carries no
    // `action` at all; forcing one past the types changes nothing, because the
    // validator dispatches on the component case before it ever looks.
    const forced = textField('note', '', 'Note', { action: invokeTool('save_note') } as never)
    expect(withCode(listFace([forced]), 'list-template-input')).toHaveLength(1)
  })

  it.each([
    ['switchToggle', switchToggle('flag')],
    ['checkBox', checkBox('done', 'Done')],
    ['select', select('pick', '', 'Pick')],
    ['slider', slider('amount')],
    ['dateTimeInput', dateTimeInput('when', '', 'When')],
  ])('rejects a %s without an action', (_label, input) => {
    const found = withCode(listFace([input]), 'list-template-input')
    expect(found).toHaveLength(1)
    expect(found[0]!.componentId).toBe(input.id)
    expect(found[0]!.message).toContain('without an action')
  })

  it.each([
    ['switchToggle', switchToggle('flag', undefined, { action: invokeTool('toggle') })],
    ['checkBox', checkBox('done', 'Done', undefined, { action: invokeTool('toggle') })],
    ['select', select('pick', '', 'Pick', { action: invokeTool('set') })],
    ['slider', slider('amount', undefined, { action: invokeTool('set') })],
    ['dateTimeInput', dateTimeInput('when', '', 'When', { action: invokeTool('set') })],
  ])('accepts a %s WITH an action — it fires on change, no $form write', (_label, input) => {
    expect(codesFor(listFace([input]))).not.toContain('list-template-input')
  })

  it('reports one issue per offending input', () => {
    const found = withCode(
      listFace([switchToggle('a'), slider('b'), text('c', 'x')]),
      'list-template-input',
    )
    expect(found.map((i) => i.componentId)).toEqual(['a', 'b'])
  })

  it('finds an input nested several levels below the template root', () => {
    const f = face({
      components: [
        scaffold('root', { body: 'body' }),
        column('body', ['rows']),
        list('rows', '/items', 'row'),
        column('row', ['inner']),
        card('inner', ['deep']),
        switchToggle('deep'),
      ],
    })
    const found = withCode(f, 'list-template-input')
    expect(found).toHaveLength(1)
    expect(found[0]!.componentId).toBe('deep')
    // The message names the TEMPLATE and the offender separately. It used to
    // interpolate the offender into the phrase `list template "…"`, sending the
    // author to look at a component that is not the template at all.
    expect(found[0]!.message).toContain('list template "row"')
    expect(found[0]!.message).toContain('("deep")')
  })

  it('is the template itself when the template IS the input', () => {
    const f = face({
      components: [
        scaffold('root', { body: 'body' }),
        column('body', ['rows']),
        list('rows', '/items', 'row'),
        switchToggle('row'),
      ],
    })
    expect(withCode(f, 'list-template-input')[0]!.componentId).toBe('row')
  })

  it('leaves an identical input alone when it is NOT inside a list', () => {
    expect(codesFor(bodyFace([switchToggle('flag'), textField('note', '', 'Note')]))).not.toContain(
      'list-template-input',
    )
  })

  it('short-circuits when the face declares no list at all', () => {
    // The guard returns before walking anything — nothing to report.
    expect(codesFor(bodyFace([text('t', 'x')]))).toEqual([])
  })

  it('walks a template that references itself without hanging', () => {
    const f = face({
      components: [
        scaffold('root', { body: 'body' }),
        column('body', ['rows']),
        list('rows', '/items', 'row'),
        column('row', ['row']),
      ],
    })
    expect(codesFor(f)).not.toContain('list-template-input')
  })

  it('tolerates a template id that resolves to nothing (unknown-ref covers it)', () => {
    const f = face({
      components: [
        scaffold('root', { body: 'body' }),
        column('body', ['rows']),
        list('rows', '/items', 'ghost'),
      ],
    })
    const codes = codesFor(f)
    expect(codes).toContain('unknown-ref')
    expect(codes).not.toContain('list-template-input')
  })
})

// ---------------------------------------------------------------------------
// Params codes: missing-view-tool-description / required-face-param /
//               reserved-face-id-prefix
// ---------------------------------------------------------------------------

const PARAMS = { range: { type: 'string' as const } }

describe('missing-view-tool-description', () => {
  it('fires when a face declares params but no viewToolDescription', () => {
    const f = bodyFace([text('t', 'x')], { params: PARAMS, viewToolDescription: '' })
    const found = withCode(f, 'missing-view-tool-description')
    expect(found).toHaveLength(1)
    expect(found[0]!.level).toBe('error')
  })

  it('fires when viewToolDescription is not a string', () => {
    const f = bodyFace([text('t', 'x')], {
      params: PARAMS,
      viewToolDescription: 42 as unknown as string,
    })
    expect(codesFor(f)).toContain('missing-view-tool-description')
  })

  it('stays silent for a params-less face with no description', () => {
    // Only a parameterized face needs one; the framework synthesizes
    // `view_<faceId>` for every face regardless.
    const f = bodyFace([text('t', 'x')], { viewToolDescription: '' })
    expect(codesFor(f)).not.toContain('missing-view-tool-description')
  })

  it('stays silent when the description is present', () => {
    expect(codesFor(bodyFace([text('t', 'x')], { params: PARAMS }))).toEqual([])
  })
})

describe('required-face-param', () => {
  it('fires for a param marked required', () => {
    const f = bodyFace([text('t', 'x')], {
      params: { range: { type: 'string', required: true } },
    })
    const found = withCode(f, 'required-face-param')
    expect(found).toHaveLength(1)
    expect(found[0]!.level).toBe('error')
    // Named in the message; there is no component to blame.
    expect(found[0]!.message).toContain('"range"')
    expect(found[0]!.componentId).toBeUndefined()
  })

  it('fires once per required param', () => {
    const f = bodyFace([text('t', 'x')], {
      params: {
        range: { type: 'string', required: true },
        team: { type: 'string' },
        day: { type: 'number', required: true },
      },
    })
    expect(withCode(f, 'required-face-param')).toHaveLength(2)
  })

  it.each([
    ['omitted', { type: 'string' as const }],
    ['false', { type: 'string' as const, required: false }],
  ])('accepts required: %s', (_label, spec) => {
    expect(codesFor(bodyFace([text('t', 'x')], { params: { range: spec } }))).toEqual([])
  })

  it('checks the flag identically, not for truthiness', () => {
    // The source tests `=== true`, so a truthy non-boolean does not fire.
    const f = bodyFace([text('t', 'x')], {
      params: { range: { type: 'string', required: 'yes' as unknown as boolean } },
    })
    expect(codesFor(f)).not.toContain('required-face-param')
  })
})

describe('reserved-face-id-prefix', () => {
  it('fires for a parameterized face whose id starts with view_', () => {
    const f = bodyFace([text('t', 'x')], { id: 'view_notes', params: PARAMS })
    const found = withCode(f, 'reserved-face-id-prefix')
    expect(found).toHaveLength(1)
    expect(found[0]!.level).toBe('error')
    // The synthesized tool would be `view_view_notes`.
    expect(found[0]!.message).toContain('view_view_notes')
  })

  it('does NOT fire for a params-less face with the same id', () => {
    const f = bodyFace([text('t', 'x')], { id: 'view_notes' })
    expect(codesFor(f)).toEqual([])
  })

  it('does not fire for an id that merely contains view_', () => {
    const f = bodyFace([text('t', 'x')], { id: 'preview_notes', params: PARAMS })
    expect(codesFor(f)).toEqual([])
  })

  it('stacks with the other params codes', () => {
    const f = bodyFace([text('t', 'x')], {
      id: 'view_notes',
      viewToolDescription: '',
      params: { range: { type: 'string', required: true } },
    })
    expect(codesFor(f).sort()).toEqual([
      'missing-view-tool-description',
      'required-face-param',
      'reserved-face-id-prefix',
    ])
  })
})

// ---------------------------------------------------------------------------
// Policy: enforceFaceValidation
// ---------------------------------------------------------------------------

describe('enforceFaceValidation policy', () => {
  it('throws listing every error code, prefixed with the source label', () => {
    const f = face({ components: [card('root', ['ghost'])] })
    let message = ''
    try {
      enforceFaceValidation(f, 'notes/faces/main.ts')
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).toContain('[notes/faces/main.ts]')
    expect(message).toContain('missing-root')
    expect(message).toContain('unknown-ref')
  })

  it('logs a warning-only face and lets it load', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const f = bodyFace([image('pic', '/url', { fit: 'coverr' as never })])
    expect(() => enforceFaceValidation(f, 'test')).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('unknown-variant')
  })

  it('is silent and throws nothing for a clean face', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => enforceFaceValidation(bodyFace([text('t', 'x')]), 'test')).not.toThrow()
    expect(warn).not.toHaveBeenCalled()
  })

  it('refuses a component that passes the graph but will not serialize', () => {
    // The encode probe: a bad enum literal survives graph validation and then
    // crashes at preview, so it is caught here instead.
    const bad = scaffold('root', { body: 'body', body_kind: 'canvas' as never })
    const f = face({ components: [bad, column('body', [])] })
    expect(() => enforceFaceValidation(f, 'test')).toThrowError(/will not serialize/)
  })
})
