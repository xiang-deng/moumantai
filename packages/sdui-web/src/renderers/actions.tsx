import React from 'react'
import type {
  ButtonComponent,
  ChipComponent,
  FabComponent,
} from '@moumantai/protocol/generated/moumantai/v1'
import {
  resolveButtonTreatment,
  resolveChipTreatment,
  CHIP_SELECTED_TREATMENT,
} from '@moumantai/protocol/design-system'
import type { RendererProps } from '../RenderNode.js'
import { resolveDynamic } from '../RenderNode.js'
import { buildDispatchArgs, useSduiSurface } from '../surface-context.js'
import { treatmentClass } from '../variants.js'
import { IconGlyph } from './icon-glyph.js'

export function ButtonRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<ButtonComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const text = resolveDynamic(def.text, data, itemScope, form) as string | undefined
  const enabled =
    def.enabled != null ? (resolveDynamic(def.enabled, data, itemScope, form) as boolean) : true
  const treatment = resolveButtonTreatment(def.emphasis, def.tone)
  const iconName = def.icon ? (resolveDynamic(def.icon, data, itemScope, form) as string) : null
  const action = def.action

  const onClick = action
    ? (e: React.MouseEvent) => {
        e.stopPropagation()
        const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
        dispatch(action, surface, componentId, itemScopeData)
      }
    : undefined

  return (
    <button
      type="button"
      className={`moumantai-button moumantai-button--${treatmentClass(treatment)}`}
      style={modifierStyle}
      disabled={!enabled}
      onClick={onClick}
    >
      <IconGlyph name={iconName} style={{ fontSize: 'var(--moumantai-icon-size-small)' }} />
      {text ?? ''}
    </button>
  )
}

export function FabRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
}: RendererProps<FabComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const label = def.label ? (resolveDynamic(def.label, data, itemScope, form) as string) : undefined
  const iconName = def.icon ? (resolveDynamic(def.icon, data, itemScope, form) as string) : null
  const action = def.action
  const declaredSize = def.size && def.size.length > 0 ? def.size : 'regular'
  const size = label ? 'extended' : declaredSize

  const onClick = action
    ? (e: React.MouseEvent) => {
        e.stopPropagation()
        const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
        dispatch(action, surface, componentId, itemScopeData)
      }
    : undefined

  return (
    <button
      type="button"
      className={`moumantai-fab moumantai-fab--${size}`}
      onClick={onClick}
      aria-label={label ?? 'Action'}
    >
      <IconGlyph name={iconName} style={{ fontSize: 'var(--moumantai-icon-size)' }} />
      {label ?? ''}
    </button>
  )
}

export function ChipRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<ChipComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const label = (resolveDynamic(def.label, data, itemScope, form) as string) ?? ''
  const iconName = resolveDynamic(def.icon, data, itemScope, form) as string | undefined
  const hasSelectedBinding = def.selected !== undefined
  const isSelected = hasSelectedBinding
    ? ((resolveDynamic(def.selected, data, itemScope, form) as boolean) ?? false)
    : false
  const baseTreatment = resolveChipTreatment(def.tone)
  const effectiveTreatment = isSelected ? CHIP_SELECTED_TREATMENT : baseTreatment
  const action = def.action

  const onClick = action
    ? (e: React.MouseEvent) => {
        e.stopPropagation()
        const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
        dispatch(action, surface, componentId, itemScopeData)
      }
    : undefined

  return (
    <button
      type="button"
      className={`moumantai-chip moumantai-chip--${treatmentClass(effectiveTreatment)} ${isSelected ? 'selected' : ''}`}
      style={modifierStyle}
      onClick={onClick}
    >
      <IconGlyph name={iconName} />
      {label}
    </button>
  )
}
