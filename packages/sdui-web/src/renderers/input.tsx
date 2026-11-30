import React from 'react'
import type {
  TextFieldComponent,
  CheckBoxComponent,
  SwitchComponent,
  SliderComponent,
  TabsComponent,
  SelectComponent,
  SelectOption,
  DateTimeInputComponent,
} from '@moumantai/protocol/generated/moumantai/v1'
import type { RendererProps } from '../RenderNode.js'
import { resolveDynamic, dynamicPath, RenderNode } from '../RenderNode.js'
import type { RenderParent } from '../parent-utils.js'
import { buildDispatchArgs, useSduiSurface, writeSurfacePath } from '../surface-context.js'
import { resolvePointer } from '../data-model.js'

function fullPathFromDynamic(
  pathPart: string | undefined,
  itemScope: string | undefined,
): string | undefined {
  if (!pathPart) return undefined
  return pathPart.startsWith('/') ? pathPart : `${itemScope}/${pathPart}`
}

export function TextFieldRenderer({
  def,
  data,
  form,
  itemScope,
  modifierStyle,
}: RendererProps<TextFieldComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const label = def.label ?? ''
  const value = (resolveDynamic(def.value, data, itemScope, form) as string) ?? ''
  const hint = def.placeholder ?? ''
  const valuePath = fullPathFromDynamic(dynamicPath(def.value), itemScope)
  const multiline = def.multiline === true

  const typeMap: Record<string, string> = {
    text: 'text',
    number: 'number',
    email: 'email',
    phone: 'tel',
    decimal: 'number',
  }
  const inputType = def.keyboardType ? (typeMap[def.keyboardType] ?? 'text') : 'text'

  const onInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (valuePath) writeSurfacePath(adapter, valuePath, e.target.value)
  }

  return (
    <div className="moumantai-textfield" style={modifierStyle}>
      {multiline ? (
        <textarea value={value} placeholder=" " rows={3} onChange={onInputChange} />
      ) : (
        <input
          type={inputType}
          value={value}
          placeholder=" "
          onChange={onInputChange}
          step={def.keyboardType === 'decimal' ? '0.01' : undefined}
        />
      )}
      <label>{label}</label>
      {hint && <span className="moumantai-textfield-hint">{hint}</span>}
    </div>
  )
}

export function CheckBoxRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<CheckBoxComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const label = resolveDynamic(def.label, data, itemScope, form) as string | undefined
  const checked = (resolveDynamic(def.checked, data, itemScope, form) as boolean) ?? false
  const checkedPath = fullPathFromDynamic(dynamicPath(def.checked), itemScope)
  const action = def.action

  const onChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (checkedPath) writeSurfacePath(adapter, checkedPath, e.target.checked)
    if (action) {
      const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
      dispatch(action, surface, componentId, itemScopeData)
    }
  }

  return (
    <label className="moumantai-checkbox" style={modifierStyle}>
      <input type="checkbox" checked={checked} onChange={onChange} />
      {label && <span className="moumantai-checkbox-label">{label}</span>}
    </label>
  )
}

export function SwitchRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<SwitchComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const label = resolveDynamic(def.label, data, itemScope, form) as string | undefined
  const checked = (resolveDynamic(def.checked, data, itemScope, form) as boolean) ?? false
  const checkedPath = fullPathFromDynamic(dynamicPath(def.checked), itemScope)
  const action = def.action

  const onClick = () => {
    if (checkedPath) writeSurfacePath(adapter, checkedPath, !checked)
    if (action) {
      const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
      dispatch(action, surface, componentId, itemScopeData)
    }
  }

  return (
    <div
      className={`moumantai-switch ${checked ? 'checked' : ''}`}
      style={modifierStyle}
      onClick={onClick}
    >
      {label && <span className="moumantai-switch-label">{label}</span>}
      <div className="moumantai-switch-track">
        <div className="moumantai-switch-thumb" />
      </div>
    </div>
  )
}

export function SliderRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<SliderComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const value = (resolveDynamic(def.value, data, itemScope, form) as number) ?? 0
  const min = def.min ?? 0
  const max = def.max ?? 100
  const step = def.step ?? 1
  const label = def.label
  const valuePath = fullPathFromDynamic(dynamicPath(def.value), itemScope)
  const action = def.action

  const onInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (valuePath) writeSurfacePath(adapter, valuePath, parseFloat(e.target.value))
  }

  const onCommit = () => {
    if (!action) return
    const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
    dispatch(action, surface, componentId, itemScopeData)
  }

  return (
    <div className="moumantai-slider" style={modifierStyle}>
      {label && (
        <span
          className="md-typescale-label-medium"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {label}
        </span>
      )}
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={onInput}
        onPointerUp={onCommit}
        onKeyUp={onCommit}
      />
    </div>
  )
}

export function TabsRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<TabsComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const selected = (resolveDynamic(def.selected, data, itemScope, form) as number) ?? 0
  const selectedPath = fullPathFromDynamic(dynamicPath(def.selected), itemScope)
  const action = def.action

  const onTabClick = (index: number) => {
    if (selectedPath) writeSurfacePath(adapter, selectedPath, index)
    if (action) {
      const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
      dispatch(action, surface, componentId, itemScopeData)
    }
  }

  const activeContentId = def.tabContent[selected]

  return (
    <div className="moumantai-tabs" style={modifierStyle}>
      <div className="moumantai-tabs-bar">
        {def.tabLabels.map((label, i) => (
          <button
            key={i}
            type="button"
            className={`moumantai-tab ${i === selected ? 'active' : ''}`}
            onClick={() => onTabClick(i)}
          >
            {label ?? `Tab ${i + 1}`}
          </button>
        ))}
      </div>
      <div className="moumantai-tabs-content">
        {activeContentId && (
          <RenderNode
            componentId={activeContentId}
            surfaceId={surfaceId}
            itemScope={itemScope}
            dispatch={dispatch}
            parent={{ kind: 'Tabs', slotIndex: 0, slotName: null } satisfies RenderParent}
          />
        )}
      </div>
    </div>
  )
}

function resolveSelectOptions(
  opts: SelectComponent['options'] | undefined,
  data: Record<string, unknown>,
  itemScope?: string,
): SelectOption[] | Array<{ label: string; value: string }> {
  if (!opts) return []
  const v = opts.value
  if (v.case === 'literal') return v.value.options
  if (v.case === 'path') {
    const resolved =
      (resolvePointer(
        data,
        v.value.startsWith('/') ? v.value : itemScope ? `${itemScope}/${v.value}` : `/${v.value}`,
      ) as Array<{ label: string; value: string }>) ?? []
    return resolved
  }
  return []
}

export function SelectRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<SelectComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const value = (resolveDynamic(def.value, data, itemScope, form) as string) ?? ''
  const label = def.label ?? ''
  const options = resolveSelectOptions(def.options, data, itemScope)
  const valuePath = fullPathFromDynamic(dynamicPath(def.value), itemScope)
  const action = def.action

  const onChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    if (valuePath) writeSurfacePath(adapter, valuePath, e.target.value)
    if (action) {
      const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
      dispatch(action, surface, componentId, itemScopeData)
    }
  }

  return (
    <div className="moumantai-select" style={modifierStyle}>
      {label && <label className="moumantai-select-label">{label}</label>}
      <select value={value} onChange={onChange}>
        <option value="" disabled>
          Select...
        </option>
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </div>
  )
}

export function DateTimeInputRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<DateTimeInputComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const value = (resolveDynamic(def.value, data, itemScope, form) as string) ?? ''
  const label = def.label ?? ''
  const mode = def.mode ?? 'date'
  const valuePath = fullPathFromDynamic(dynamicPath(def.value), itemScope)
  const action = def.action

  const typeMap: Record<string, string> = {
    date: 'date',
    time: 'time',
    datetime: 'datetime-local',
  }
  const inputType = typeMap[mode] ?? 'date'

  const onChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (valuePath) writeSurfacePath(adapter, valuePath, e.target.value)
    if (action) {
      const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
      dispatch(action, surface, componentId, itemScopeData)
    }
  }

  return (
    <div className="moumantai-datetime-input" style={modifierStyle}>
      {label && <label className="moumantai-datetime-label">{label}</label>}
      <input type={inputType} value={value} onChange={onChange} />
    </div>
  )
}
