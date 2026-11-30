import React from 'react'
import type {
  ProgressRingComponent,
  ProgressBarComponent,
  ModalComponent,
} from '@moumantai/protocol/generated/moumantai/v1'
import type { RendererProps } from '../RenderNode.js'
import { resolveDynamic, dynamicPath, RenderNode } from '../RenderNode.js'
import type { RenderParent } from '../parent-utils.js'
import { resolveColor } from '../theme.js'
import { useSduiSurface, writeSurfacePath } from '../surface-context.js'

export function ProgressRingRenderer({
  def,
  data,
  form,
  itemScope,
  modifierStyle,
}: RendererProps<ProgressRingComponent>): React.ReactElement {
  const value = (resolveDynamic(def.value, data, itemScope, form) as number) ?? 0
  const max = def.max ?? 100
  const label = resolveDynamic(def.label, data, itemScope, form) as string | undefined
  const sublabel = resolveDynamic(def.sublabel, data, itemScope, form) as string | undefined
  const color = def.color ? resolveColor(def.color) : 'var(--md-sys-color-primary)'

  const progress = Math.min(value / max, 1)
  const size = def.size && def.size > 0 ? def.size : 120
  const radius = (size - 12) / 2
  const circumference = 2 * Math.PI * radius
  const offset = circumference * (1 - progress)

  return (
    <div
      className="moumantai-progress-ring"
      style={{ ...modifierStyle, width: `${size}px`, height: `${size}px` }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle
          className="moumantai-progress-ring-track"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          strokeWidth="8"
        />
        <circle
          className="moumantai-progress-ring-fill"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          strokeWidth="8"
          stroke={color}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
        />
      </svg>
      <div className="moumantai-progress-ring-center">
        {label != null && (
          <span className="md-typescale-title-large" style={{ color }}>
            {label}
          </span>
        )}
        {sublabel && (
          <span
            className="md-typescale-body-small"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {sublabel}
          </span>
        )}
      </div>
    </div>
  )
}

export function ProgressBarRenderer({
  def,
  data,
  form,
  itemScope,
  modifierStyle,
}: RendererProps<ProgressBarComponent>): React.ReactElement {
  const value = (resolveDynamic(def.value, data, itemScope, form) as number) ?? 0
  const max = def.max ?? 100
  const label = resolveDynamic(def.label, data, itemScope, form) as string | undefined
  const color = def.color ? resolveColor(def.color) : 'var(--md-sys-color-primary)'

  const progress = Math.min(value / max, 1)
  const linearStyle: React.CSSProperties = { ...modifierStyle, width: '100%' }

  return (
    <div className="moumantai-progress-linear" style={linearStyle}>
      {label && (
        <span
          className="md-typescale-label-medium"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {label}
        </span>
      )}
      <div className="moumantai-progress-linear-track">
        <div
          className="moumantai-progress-linear-fill"
          style={{ width: `${progress * 100}%`, backgroundColor: color }}
        />
      </div>
    </div>
  )
}

export function ModalRenderer({
  def,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
}: RendererProps<ModalComponent>): React.ReactElement | null {
  const adapter = useSduiSurface()
  const open = resolveDynamic(def.open, data, itemScope, form) as boolean | undefined
  if (!open) return null

  const openPath = dynamicPath(def.open)
  const onBackdropClick = () => {
    if (!openPath) return
    const fullPath = openPath.startsWith('/') ? openPath : `${itemScope}/${openPath}`
    writeSurfacePath(adapter, fullPath, false)
  }

  return (
    <div className="moumantai-modal-backdrop" onClick={onBackdropClick}>
      <div
        className="moumantai-modal-card moumantai-modal-card--fullscreen"
        onClick={(e) => e.stopPropagation()}
      >
        {def.children.map((childId, i) => (
          <RenderNode
            key={childId}
            componentId={childId}
            surfaceId={surfaceId}
            itemScope={itemScope}
            dispatch={dispatch}
            parent={{ kind: 'Modal', slotIndex: i, slotName: null } satisfies RenderParent}
          />
        ))}
      </div>
    </div>
  )
}
