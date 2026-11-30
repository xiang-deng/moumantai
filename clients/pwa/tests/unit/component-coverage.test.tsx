import { describe, it, expect, beforeEach } from 'vitest'
import { render } from '@testing-library/react'
import { create } from '@bufbuild/protobuf'
import {
  ComponentDefSchema,
  type AppInfo,
  type ComponentDef,
  type FaceInfo,
} from '@moumantai/protocol/generated/moumantai/v1'
import { RenderNode, variantCaseToKind } from '../../src/renderer/RenderNode'
import { useAppStore } from '../../src/renderer/stores/app-store'

/**
 * Component-coverage acceptance gate.
 *
 * The list of variants is read off the GENERATED `ComponentDef.component`
 * oneof — `ComponentDefSchema.oneofs` — not off a hand-kept table. A table is
 * what let this test claim 25/25 while `variantCaseToKind` had no row for
 * `fab`, `progressRing` or `progressBar` (and still had one for a `progress`
 * case that no longer exists): the table agreed with itself.
 *
 * Two things are asserted per variant:
 *
 *   1. `variantCaseToKind` maps it to a real catalog kind, i.e. not back to the
 *      camelCase oneof name. Falling through means the layout resolver looks
 *      the child up under a kind the catalog never declared and silently uses
 *      the fallback sizing policy.
 *   2. `RenderNode` renders something for it. A missing dispatch branch returns
 *      `null`, which on a real face looks like a component the app author
 *      wrote and the client dropped.
 */

/** Every PascalCase kind the design-system catalog declares a layout row for. */
const CATALOG_KINDS = new Set([
  'Box',
  'Button',
  'Card',
  'CheckBox',
  'Chip',
  'Column',
  'DateTimeInput',
  'Divider',
  'Fab',
  'Icon',
  'Image',
  'List',
  'ListItem',
  'Modal',
  'ProgressBar',
  'ProgressRing',
  'Row',
  'Scaffold',
  'Select',
  'Slider',
  'Switch',
  'Tabs',
  'Text',
  'TextField',
  'TopBar',
])

/** Read the live oneof case names straight out of the generated descriptor. */
function oneofCases(): string[] {
  const oneof = ComponentDefSchema.oneofs.find((o) => o.name === 'component')
  if (!oneof) throw new Error('ComponentDef has no `component` oneof')
  return oneof.fields.map((f) => f.localName)
}

/** A `Dynamic*` literal — the wrapper is `{ value: oneof }`. */
const lit = (value: unknown) => ({ value: { case: 'literal', value } })

/**
 * Per-variant seeds, only where a bare variant legitimately renders nothing:
 * Modal gates on `open`, and Icon renders no glyph without a name.
 */
const SEED: Record<string, Record<string, unknown>> = {
  modal: { open: lit(true) },
  icon: { name: lit('home') },
  text: { text: lit('hello') },
  tabs: { tabLabels: ['One'], tabContent: [''] },
}

function mountFace(def: ComponentDef) {
  const store = useAppStore.getState()
  store.reset()
  useAppStore.getState().setAppList([
    {
      $typeName: 'moumantai.v1.AppInfo',
      appId: 'probe',
      label: 'Probe',
      icon: 'apps',
      position: 0,
      themeSeed: '',
    } as AppInfo,
  ])
  useAppStore.getState().setFaceList('probe', [
    {
      $typeName: 'moumantai.v1.FaceInfo',
      faceId: 'face',
      label: 'Face',
      position: 0,
    } as FaceInfo,
  ])
  useAppStore.getState().updateFace('probe', 'face', [def], {})
}

describe('component coverage — every generated ComponentDef variant renders', () => {
  beforeEach(() => useAppStore.getState().reset())

  it('reads 25 variants off the generated oneof', () => {
    // The oneof is locked at 25 (shared/protocol/CLAUDE.md). A change here is a
    // coordinated 4-renderer change, never an accident.
    expect(oneofCases()).toHaveLength(25)
  })

  it.each(oneofCases())('`%s` maps to a catalog kind', (variantCase) => {
    const kind = variantCaseToKind(variantCase)
    expect(kind, `${variantCase} fell through variantCaseToKind`).not.toBe(variantCase)
    expect(CATALOG_KINDS, `${kind} is not a catalog component kind`).toContain(kind)
  })

  it.each(oneofCases())('`%s` renders non-empty output', (variantCase) => {
    const def = create(ComponentDefSchema, {
      id: 'c',
      component: {
        case: variantCase,
        value: SEED[variantCase] ?? {},
      },
    } as never)
    mountFace(def)
    const { container } = render(
      <RenderNode componentId="c" surfaceId="probe:face" dispatch={() => {}} />,
    )
    expect(container.firstElementChild, `${variantCase} rendered nothing`).not.toBeNull()
  })

  it('an unknown case renders the placeholder rather than throwing', () => {
    // A host one version ahead can send a variant this build has no branch for.
    // The contract is the visible placeholder from RenderNode's `default`, not
    // a throw that takes the whole face down with it.
    const def = {
      $typeName: 'moumantai.v1.ComponentDef',
      id: 'c',
      component: { case: 'notAThing', value: {} },
    } as unknown as ComponentDef
    mountFace(def)
    const { container } = render(
      <RenderNode componentId="c" surfaceId="probe:face" dispatch={() => {}} />,
    )
    expect(container.querySelector('.moumantai-placeholder')).not.toBeNull()
  })

  it('a component id with no def renders nothing', () => {
    mountFace(create(ComponentDefSchema, { id: 'c' }))
    const { container } = render(
      <RenderNode componentId="missing" surfaceId="probe:face" dispatch={() => {}} />,
    )
    expect(container.firstElementChild).toBeNull()
  })
})
