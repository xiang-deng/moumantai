import React from 'react'
import type { ScaffoldComponent, TopBarComponent } from '@moumantai/protocol/generated/moumantai/v1'
import type { RendererProps } from '../RenderNode.js'
import { resolveDynamic, RenderNode } from '../RenderNode.js'
import type { RenderParent } from '../parent-utils.js'
import { buildDispatchArgs, useSduiSurface } from '../surface-context.js'
import { scaffoldBodyClass } from '../variants.js'

const SCAFFOLD_TOP_BAR_PARENT: RenderParent = {
  kind: 'Scaffold',
  slotIndex: 0,
  slotName: 'top_bar',
}
const SCAFFOLD_BODY_PARENT: RenderParent = { kind: 'Scaffold', slotIndex: 0, slotName: 'body' }
const SCAFFOLD_FAB_PARENT: RenderParent = { kind: 'Scaffold', slotIndex: 0, slotName: 'fab' }

export function ScaffoldRenderer({
  def,
  surfaceId,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<ScaffoldComponent>): React.ReactElement {
  const bodyClass = scaffoldBodyClass(def.bodyKind)
  return (
    <div className="moumantai-scaffold" style={modifierStyle}>
      {def.topBar && (
        <RenderNode
          componentId={def.topBar}
          surfaceId={surfaceId}
          itemScope={itemScope}
          dispatch={dispatch}
          parent={SCAFFOLD_TOP_BAR_PARENT}
        />
      )}
      {def.body && (
        <div className={bodyClass}>
          <RenderNode
            componentId={def.body}
            surfaceId={surfaceId}
            itemScope={itemScope}
            dispatch={dispatch}
            parent={SCAFFOLD_BODY_PARENT}
          />
        </div>
      )}
      {def.fab && (
        <RenderNode
          componentId={def.fab}
          surfaceId={surfaceId}
          itemScope={itemScope}
          dispatch={dispatch}
          parent={SCAFFOLD_FAB_PARENT}
        />
      )}
    </div>
  )
}

export function TopBarRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<TopBarComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const title = (resolveDynamic(def.title, data, itemScope, form) as string) ?? ''
  const navAction = def.navigationAction

  const onBack = navAction
    ? () => {
        const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
        dispatch(navAction, surface, componentId, itemScopeData)
      }
    : undefined

  return (
    <div className="moumantai-topbar" style={modifierStyle}>
      {navAction && (
        <button type="button" className="moumantai-topbar-nav" onClick={onBack}>
          <span
            className="material-symbols-rounded"
            style={{ fontSize: 'var(--moumantai-icon-size)' }}
          >
            arrow_back
          </span>
        </button>
      )}
      <span className="moumantai-topbar-title">{title}</span>
      <div className="moumantai-topbar-actions">
        {def.actions.map((actionId, i) => (
          <RenderNode
            key={actionId}
            componentId={actionId}
            surfaceId={surfaceId}
            itemScope={itemScope}
            dispatch={dispatch}
            parent={{ kind: 'TopBar', slotIndex: i, slotName: null } satisfies RenderParent}
          />
        ))}
      </div>
    </div>
  )
}
