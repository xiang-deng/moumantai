import React from 'react'
import type {
  ColumnComponent,
  RowComponent,
  CardComponent,
  BoxComponent,
} from '@moumantai/protocol/generated/moumantai/v1'
import { ALIGNMENTS, resolveCardTreatment } from '@moumantai/protocol/design-system'
import type { RendererProps } from '../RenderNode.js'
import { RenderNode } from '../RenderNode.js'
import { buildDispatchArgs, useSduiSurface } from '../surface-context.js'
import { treatmentClass } from '../variants.js'
import { isBodyTopColumn, type RenderParent } from '../parent-utils.js'

export function ColumnRenderer({
  def,
  surfaceId,
  itemScope,
  dispatch,
  modifierStyle,
  parent,
}: RendererProps<ColumnComponent>): React.ReactElement {
  const arrangementMap: Record<string, string> = {
    top: 'flex-start',
    center: 'center',
    bottom: 'flex-end',
    spaceBetween: 'space-between',
    spaceAround: 'space-around',
    spaceEvenly: 'space-evenly',
  }
  const alignMap: Record<string, string> = {
    start: 'flex-start',
    center: 'center',
    end: 'flex-end',
  }

  const style: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    ...modifierStyle,
  }
  if (def.verticalArrangement) {
    style.justifyContent = arrangementMap[def.verticalArrangement] ?? def.verticalArrangement
  }
  if (def.horizontalAlignment) {
    style.alignItems = alignMap[def.horizontalAlignment] ?? def.horizontalAlignment
  } else if (isBodyTopColumn(parent)) {
    style.alignItems = 'center'
  } else {
    style.alignItems = 'stretch'
  }
  if (def.spacing) style.gap = `${def.spacing}px`

  return (
    <div style={style}>
      {def.children.map((childId, i) => (
        <RenderNode
          key={childId}
          componentId={childId}
          surfaceId={surfaceId}
          itemScope={itemScope}
          dispatch={dispatch}
          parent={{ kind: 'Column', slotIndex: i, slotName: null } satisfies RenderParent}
        />
      ))}
    </div>
  )
}

export function RowRenderer({
  def,
  surfaceId,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<RowComponent>): React.ReactElement {
  const arrangementMap: Record<string, string> = {
    start: 'flex-start',
    center: 'center',
    end: 'flex-end',
    spaceBetween: 'space-between',
    spaceAround: 'space-around',
    spaceEvenly: 'space-evenly',
  }
  const alignMap: Record<string, string> = {
    top: 'flex-start',
    center: 'center',
    bottom: 'flex-end',
  }

  const style: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'row',
    ...modifierStyle,
  }
  if (def.horizontalArrangement) {
    style.justifyContent = arrangementMap[def.horizontalArrangement] ?? def.horizontalArrangement
  }
  if (def.verticalAlignment) {
    style.alignItems = alignMap[def.verticalAlignment] ?? def.verticalAlignment
  }
  if (def.spacing) style.gap = `${def.spacing}px`

  return (
    <div style={style}>
      {def.children.map((childId, i) => (
        <RenderNode
          key={childId}
          componentId={childId}
          surfaceId={surfaceId}
          itemScope={itemScope}
          dispatch={dispatch}
          parent={{ kind: 'Row', slotIndex: i, slotName: null } satisfies RenderParent}
        />
      ))}
    </div>
  )
}

export function CardRenderer({
  def,
  componentId,
  surfaceId,
  data,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<CardComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const treatment = resolveCardTreatment(def.emphasis, def.tone)
  const action = def.action

  const onClick = action
    ? (e: React.MouseEvent) => {
        e.stopPropagation()
        const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
        dispatch(action, surface, componentId, itemScopeData)
      }
    : undefined

  return (
    <div
      className={`moumantai-card moumantai-card--${treatmentClass(treatment)}`}
      style={modifierStyle}
      data-clickable={!!action}
      onClick={onClick}
    >
      {def.children.map((childId, i) => (
        <RenderNode
          key={childId}
          componentId={childId}
          surfaceId={surfaceId}
          itemScope={itemScope}
          dispatch={dispatch}
          parent={{ kind: 'Card', slotIndex: i, slotName: null } satisfies RenderParent}
        />
      ))}
    </div>
  )
}

interface FlexAlign {
  readonly alignItems: string
  readonly justifyContent: string
}

const FLEX_ALIGN: Readonly<Record<string, FlexAlign>> = {
  topStart: { alignItems: 'flex-start', justifyContent: 'flex-start' },
  topCenter: { alignItems: 'flex-start', justifyContent: 'center' },
  topEnd: { alignItems: 'flex-start', justifyContent: 'flex-end' },
  centerStart: { alignItems: 'center', justifyContent: 'flex-start' },
  center: { alignItems: 'center', justifyContent: 'center' },
  centerEnd: { alignItems: 'center', justifyContent: 'flex-end' },
  bottomStart: { alignItems: 'flex-end', justifyContent: 'flex-start' },
  bottomCenter: { alignItems: 'flex-end', justifyContent: 'center' },
  bottomEnd: { alignItems: 'flex-end', justifyContent: 'flex-end' },
}

export function boxChildFlexAlign(alignment: string | undefined): FlexAlign {
  const key = alignment && alignment in FLEX_ALIGN ? alignment : ALIGNMENTS.default
  return FLEX_ALIGN[key] ?? FLEX_ALIGN[ALIGNMENTS.default]!
}

export function BoxRenderer({
  def,
  surfaceId,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<BoxComponent>): React.ReactElement {
  const fallbackAlign = def.contentAlignment

  return (
    <div className="moumantai-box" style={modifierStyle}>
      {def.children.map((childId, i) => {
        const perChild = def.childAlignment[i]
        const align = perChild && perChild.length > 0 ? perChild : fallbackAlign
        const flex = boxChildFlexAlign(align)
        return (
          <div
            key={childId}
            className="moumantai-box__child"
            style={{ alignItems: flex.alignItems, justifyContent: flex.justifyContent }}
          >
            <RenderNode
              componentId={childId}
              surfaceId={surfaceId}
              itemScope={itemScope}
              dispatch={dispatch}
              parent={{ kind: 'Box', slotIndex: i, slotName: null } satisfies RenderParent}
            />
          </div>
        )
      })}
    </div>
  )
}
