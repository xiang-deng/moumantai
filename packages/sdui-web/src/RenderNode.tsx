import React from 'react'
import type {
  ComponentDef,
  Modifier,
  Dimension,
  DynamicString,
  DynamicBool,
  DynamicInt32,
  DynamicDouble,
} from '@moumantai/protocol/generated/moumantai/v1'
import {
  resolveChildWidth,
  resolveChildHeight,
  type LayoutSizeResult,
} from '@moumantai/protocol/design-system'
import { resolvePointer } from './data-model.js'
import { resolveColor } from './theme.js'
import { ROOT_PARENT, type RenderParent } from './parent-utils.js'
import { useSduiSurface, type SduiDispatchFn } from './surface-context.js'
import { TextRenderer, IconRenderer, ImageRenderer, DividerRenderer } from './renderers/atoms.js'
import { ColumnRenderer, RowRenderer, CardRenderer, BoxRenderer } from './renderers/layout.js'
import { ScaffoldRenderer, TopBarRenderer } from './renderers/chrome.js'
import { ButtonRenderer, ChipRenderer, FabRenderer } from './renderers/actions.js'
import {
  TextFieldRenderer,
  CheckBoxRenderer,
  SwitchRenderer,
  SliderRenderer,
  TabsRenderer,
  SelectRenderer,
  DateTimeInputRenderer,
} from './renderers/input.js'
import { ListRenderer, ListItemRenderer } from './renderers/data.js'
import { ProgressRingRenderer, ProgressBarRenderer, ModalRenderer } from './renderers/feedback.js'

export { ROOT_PARENT, type RenderParent } from './parent-utils.js'

type AnyDynamic = DynamicString | DynamicBool | DynamicInt32 | DynamicDouble

const FORM_PREFIX = '/$form/'

function resolveByPath(
  path: string,
  data: Record<string, unknown>,
  itemScope?: string,
  form?: Record<string, unknown>,
): unknown {
  if (path.startsWith(FORM_PREFIX)) {
    return form?.[path.slice(FORM_PREFIX.length)]
  }
  if (path.startsWith('/')) return resolvePointer(data, path)
  const relativePath = path.startsWith('$.') ? path.slice(2) : path
  const fullPath = itemScope ? `${itemScope}/${relativePath}` : `/${relativePath}`
  return resolvePointer(data, fullPath)
}

export function resolveDynamic(
  v: AnyDynamic | undefined,
  data: Record<string, unknown>,
  itemScope?: string,
  form?: Record<string, unknown>,
): unknown {
  if (v == null) return undefined
  const variant = v.value
  if (variant.case === 'literal') return variant.value
  if (variant.case === 'path') return resolveByPath(variant.value, data, itemScope, form)
  return undefined
}

export function dynamicPath(v: AnyDynamic | undefined): string | undefined {
  if (v == null) return undefined
  return v.value.case === 'path' ? v.value.value : undefined
}

export interface RendererProps<T = unknown> {
  def: T
  componentId: string
  surfaceId: string
  data: Record<string, unknown>
  form: Record<string, unknown>
  itemScope?: string
  dispatch: SduiDispatchFn
  modifierStyle: React.CSSProperties
  parent: RenderParent
}

function dimensionToCssPadding(dim: Dimension | undefined): string | undefined {
  if (!dim) return undefined
  const k = dim.kind
  if (k.case === 'dp') return `${k.value}px`
  if (k.case === 'edges') {
    const e = k.value
    const t = e.top ?? e.vertical ?? 0
    const r = e.end ?? e.horizontal ?? 0
    const b = e.bottom ?? e.vertical ?? 0
    const l = e.start ?? e.horizontal ?? 0
    return `${t}px ${r}px ${b}px ${l}px`
  }
  return undefined
}

function applyResolvedSize(
  style: React.CSSProperties,
  parent: RenderParent,
  childKind: string,
  childVariant: string | null,
  explicitDp: number | undefined,
  ownKeyword: string | undefined,
  isWidth: boolean,
): void {
  if (explicitDp != null) {
    if (isWidth) style.width = `${explicitDp}px`
    else style.height = `${explicitDp}px`
    return
  }
  const result: LayoutSizeResult = isWidth
    ? resolveChildWidth(
        parent.kind,
        parent.slotIndex,
        parent.slotName,
        childKind,
        childVariant,
        ownKeyword ?? null,
      )
    : resolveChildHeight(
        parent.kind,
        parent.slotIndex,
        parent.slotName,
        childKind,
        childVariant,
        ownKeyword ?? null,
      )
  switch (result) {
    case 'fill':
      if (isWidth) {
        style.width = '100%'
        style.alignSelf = 'stretch'
      } else {
        style.height = '100%'
        style.alignSelf = 'stretch'
      }
      break
    case 'wrap':
      break
    case 'fixed':
      break
    case 'grow':
      style.flex = 1
      break
  }
}

export function resolveModifierStyle(
  modifier: Modifier | undefined,
  data: Record<string, unknown>,
  itemScope: string | undefined,
  parent: RenderParent,
  childKind: string,
  childVariant: string | null,
  form?: Record<string, unknown>,
): React.CSSProperties {
  const style: React.CSSProperties = {}
  if (!modifier) {
    applyResolvedSize(style, parent, childKind, childVariant, undefined, undefined, true)
    applyResolvedSize(style, parent, childKind, childVariant, undefined, undefined, false)
    return style
  }
  if (modifier.padding) style.padding = dimensionToCssPadding(modifier.padding)
  if (modifier.weight != null) style.flex = modifier.weight
  if (modifier.background) {
    const bg = resolveDynamic(modifier.background, data, itemScope, form) as string
    style.backgroundColor = resolveColor(bg)
  }
  const wDim = modifier.width?.kind
  const hDim = modifier.height?.kind
  const wDp = wDim?.case === 'dp' ? wDim.value : undefined
  const wKeyword = wDim?.case === 'keyword' ? wDim.value : undefined
  const hDp = hDim?.case === 'dp' ? hDim.value : undefined
  const hKeyword = hDim?.case === 'keyword' ? hDim.value : undefined
  applyResolvedSize(style, parent, childKind, childVariant, wDp, wKeyword, true)
  applyResolvedSize(style, parent, childKind, childVariant, hDp, hKeyword, false)
  return style
}

export function isVisible(
  modifier: Modifier | undefined,
  data: Record<string, unknown>,
  itemScope?: string,
  form?: Record<string, unknown>,
): boolean {
  if (!modifier?.visible) return true
  return resolveDynamic(modifier.visible, data, itemScope, form) !== false
}

export function parseSurfaceId(surfaceId: string): { appId: string; faceId: string } {
  const idx = surfaceId.indexOf(':')
  if (idx === -1) {
    throw new Error(`parseSurfaceId: invalid surfaceId "${surfaceId}" — expected "appId:faceId"`)
  }
  return { appId: surfaceId.slice(0, idx), faceId: surfaceId.slice(idx + 1) }
}

function variantOf<T>(def: ComponentDef): T {
  return (def.component as unknown as { value: T }).value
}

export function variantCaseToKind(variantCase: string): string {
  switch (variantCase) {
    case 'text':
      return 'Text'
    case 'icon':
      return 'Icon'
    case 'image':
      return 'Image'
    case 'divider':
      return 'Divider'
    case 'column':
      return 'Column'
    case 'row':
      return 'Row'
    case 'card':
      return 'Card'
    case 'box':
      return 'Box'
    case 'scaffold':
      return 'Scaffold'
    case 'topBar':
      return 'TopBar'
    case 'button':
      return 'Button'
    case 'chip':
      return 'Chip'
    case 'fab':
      return 'Fab'
    case 'textField':
      return 'TextField'
    case 'checkBox':
      return 'CheckBox'
    case 'switchToggle':
      return 'Switch'
    case 'slider':
      return 'Slider'
    case 'tabs':
      return 'Tabs'
    case 'select':
      return 'Select'
    case 'dateTimeInput':
      return 'DateTimeInput'
    case 'list':
      return 'List'
    case 'listItem':
      return 'ListItem'
    case 'progressRing':
      return 'ProgressRing'
    case 'progressBar':
      return 'ProgressBar'
    case 'modal':
      return 'Modal'
    default:
      return variantCase
  }
}

export interface RenderNodeProps {
  componentId: string
  surfaceId: string
  itemScope?: string
  dispatch: SduiDispatchFn
  parent?: RenderParent
}

export function RenderNode({
  componentId,
  surfaceId,
  itemScope,
  dispatch,
  parent = ROOT_PARENT,
}: RenderNodeProps): React.ReactElement | null {
  const adapter = useSduiSurface()
  const def = adapter.getComponent(componentId)
  const data = adapter.data
  const form = adapter.form

  if (!def) return null

  const variantCase = def.component.case
  if (variantCase === undefined) return null

  const variantMsg = (def.component as { value: { modifier?: Modifier; variant?: string } }).value
  const modifier = variantMsg.modifier
  const childVariant = variantMsg.variant ?? null

  if (!isVisible(modifier, data, itemScope, form)) return null

  const childKind = variantCaseToKind(variantCase)
  const modifierStyle = resolveModifierStyle(
    modifier,
    data,
    itemScope,
    parent,
    childKind,
    childVariant,
    form,
  )
  const props = {
    componentId: def.id,
    surfaceId,
    data,
    form,
    itemScope,
    dispatch,
    modifierStyle,
    parent,
  }

  switch (variantCase) {
    case 'text':
      return <TextRenderer def={variantOf(def)} {...props} />
    case 'icon':
      return <IconRenderer def={variantOf(def)} {...props} />
    case 'image':
      return <ImageRenderer def={variantOf(def)} {...props} />
    case 'divider':
      return <DividerRenderer def={variantOf(def)} {...props} />
    case 'column':
      return <ColumnRenderer def={variantOf(def)} {...props} />
    case 'row':
      return <RowRenderer def={variantOf(def)} {...props} />
    case 'card':
      return <CardRenderer def={variantOf(def)} {...props} />
    case 'box':
      return <BoxRenderer def={variantOf(def)} {...props} />
    case 'scaffold':
      return <ScaffoldRenderer def={variantOf(def)} {...props} />
    case 'topBar':
      return <TopBarRenderer def={variantOf(def)} {...props} />
    case 'button':
      return <ButtonRenderer def={variantOf(def)} {...props} />
    case 'chip':
      return <ChipRenderer def={variantOf(def)} {...props} />
    case 'fab':
      return <FabRenderer def={variantOf(def)} {...props} />
    case 'textField':
      return <TextFieldRenderer def={variantOf(def)} {...props} />
    case 'checkBox':
      return <CheckBoxRenderer def={variantOf(def)} {...props} />
    case 'switchToggle':
      return <SwitchRenderer def={variantOf(def)} {...props} />
    case 'slider':
      return <SliderRenderer def={variantOf(def)} {...props} />
    case 'tabs':
      return <TabsRenderer def={variantOf(def)} {...props} />
    case 'select':
      return <SelectRenderer def={variantOf(def)} {...props} />
    case 'dateTimeInput':
      return <DateTimeInputRenderer def={variantOf(def)} {...props} />
    case 'list':
      return <ListRenderer def={variantOf(def)} {...props} />
    case 'listItem':
      return <ListItemRenderer def={variantOf(def)} {...props} />
    case 'progressRing':
      return <ProgressRingRenderer def={variantOf(def)} {...props} />
    case 'progressBar':
      return <ProgressBarRenderer def={variantOf(def)} {...props} />
    case 'modal':
      return <ModalRenderer def={variantOf(def)} {...props} />
    default: {
      const _exhaustive: never = variantCase
      void _exhaustive
      return (
        <div className="moumantai-placeholder" style={modifierStyle}>
          Unknown component variant
        </div>
      )
    }
  }
}
