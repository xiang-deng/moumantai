import React from 'react'
import type {
  TextComponent,
  IconComponent,
  ImageComponent,
  DividerComponent,
} from '@moumantai/protocol/generated/moumantai/v1'
import { resolveImageFit } from '@moumantai/protocol/design-system'
import type { RendererProps } from '../RenderNode.js'
import { resolveDynamic } from '../RenderNode.js'
import { resolveColor, resolveTypographyClass } from '../theme.js'
import { buildDispatchArgs, useSduiSurface } from '../surface-context.js'
import { fitKindToObjectFit } from '../variants.js'
import { IconGlyph } from './icon-glyph.js'

export function TextRenderer({
  def,
  data,
  form,
  itemScope,
  modifierStyle,
}: RendererProps<TextComponent>): React.ReactElement {
  const text = resolveDynamic(def.text, data, itemScope, form) as string | undefined
  const typClass = resolveTypographyClass(def.typography)
  const color = def.color ? resolveColor(def.color) : undefined

  const style: React.CSSProperties = {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    ...modifierStyle,
  }
  if (color) style.color = color
  if (def.fontWeight) style.fontWeight = def.fontWeight
  if (def.textAlign) style.textAlign = def.textAlign as React.CSSProperties['textAlign']

  return (
    <div className={typClass} style={style}>
      {text ?? ''}
    </div>
  )
}

export function IconRenderer({
  def,
  componentId,
  surfaceId,
  data,
  form,
  itemScope,
  dispatch,
  modifierStyle,
}: RendererProps<IconComponent>): React.ReactElement | null {
  const adapter = useSduiSurface()
  const name = resolveDynamic(def.name, data, itemScope, form) as string | undefined
  const size = def.size
  const color = def.color
    ? resolveColor(resolveDynamic(def.color, data, itemScope, form) as string)
    : undefined

  const style: React.CSSProperties = {
    ...modifierStyle,
    fontSize: size ? `${size}px` : 'var(--moumantai-icon-size)',
  }
  if (color) style.color = color
  if (def.action) style.cursor = 'pointer'

  const action = def.action
  const onClick = action
    ? (e: React.MouseEvent) => {
        e.stopPropagation()
        const { surface, itemScopeData } = buildDispatchArgs(adapter, surfaceId, data, itemScope)
        dispatch(action, surface, componentId, itemScopeData)
      }
    : undefined

  return (
    <IconGlyph name={name} style={style} onClick={onClick} role={onClick ? 'button' : undefined} />
  )
}

export function ImageRenderer({
  def,
  data,
  form,
  itemScope,
  modifierStyle,
}: RendererProps<ImageComponent>): React.ReactElement {
  const adapter = useSduiSurface()
  const src = resolveDynamic(def.src, data, itemScope, form) as string | undefined
  const alt = def.alt ?? ''
  const fitKind = resolveImageFit(def.fit)

  const style: React.CSSProperties = {
    ...modifierStyle,
    objectFit: fitKindToObjectFit(fitKind),
    display: 'block',
  }

  const resolvedSrc = adapter.resolveAssetUrl ? adapter.resolveAssetUrl(src) : src
  return <img src={resolvedSrc} style={style} alt={alt} loading="lazy" />
}

export function DividerRenderer({
  def,
  modifierStyle,
}: RendererProps<DividerComponent>): React.ReactElement {
  const color = def.color ? resolveColor(def.color) : undefined
  const thickness = def.thickness ?? 1
  const style: React.CSSProperties = {
    ...modifierStyle,
    height: `${thickness}px`,
    background: color ?? 'var(--md-sys-color-outline-variant)',
    border: 'none',
  }
  return <hr className="moumantai-divider" style={style} />
}
