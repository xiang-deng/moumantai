import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { Action, ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import { resolveActionArgs } from './args.js'
import { setAtPointer } from './data-model.js'
import { applyPalette, DEFAULT_SEED_HEX } from './dynamic-palette.js'
import { ensureMaterialFonts } from './fonts.js'
import { RenderNode } from './RenderNode.js'
import {
  SduiSurfaceProvider,
  type SduiDispatchFn,
  type SduiSurfaceAdapter,
} from './surface-context.js'

export interface SduiFaceProps {
  /** Surface identifier (`appId:faceId`). */
  readonly surfaceId: string
  /** Typed protobuf ComponentDefs for the active face. */
  readonly components: readonly ComponentDef[]
  /** Server-resolved face data model. */
  readonly data: Record<string, unknown>
  /** Material 3 seed color hex (from app manifest `color`). */
  readonly seedColor?: string
  /** Dark or light Material 3 scheme. */
  readonly isDark?: boolean
  /** Layout density (`expanded` for phone/desktop, `compact` for Wear OS watch). */
  readonly size?: 'expanded' | 'compact'
  /** Optional HTTP origin for server-relative `/assets/...` paths. */
  readonly assetOrigin?: string
  /** Callback when a user taps or commits an interactive component. */
  readonly onAction: (actionId: string, inputs?: Record<string, unknown>) => void
  /** Optional extra CSS class on the scoped M3 surface container. */
  readonly className?: string
  /** Optional inline styles merged onto the scoped M3 surface container. */
  readonly style?: React.CSSProperties
}

/**
 * Find the root component id in a flat ComponentDef list:
 * prefers a Scaffold, else the first component not referenced as a child
 * of any other component, else `components[0]`.
 */
export function findRootComponentId(components: readonly ComponentDef[]): string | undefined {
  if (components.length === 0) return undefined
  const scaffold = components.find((c) => c.component.case === 'scaffold')
  if (scaffold) return scaffold.id

  const referenced = new Set<string>()
  for (const def of components) {
    const c = def.component
    switch (c.case) {
      case 'column':
      case 'row':
      case 'card':
      case 'box':
      case 'modal':
        for (const id of c.value.children) referenced.add(id)
        break
      case 'topBar':
        for (const id of c.value.actions) referenced.add(id)
        break
      case 'tabs':
        for (const id of c.value.tabContent) referenced.add(id)
        break
      case 'list':
        if (c.value.children?.componentId) referenced.add(c.value.children.componentId)
        break
      case 'listItem':
        if (c.value.trailingContent) referenced.add(c.value.trailingContent)
        break
      default:
        break
    }
  }
  const root = components.find((c) => !referenced.has(c.id))
  return root?.id ?? components[0]?.id
}

/**
 * Self-contained Material 3 Expressive SDUI face renderer for embedded hosts
 * (DSH Desktop / Web Mini-Apps Hub & Right Sidebar simulator).
 *
 * Applies a scoped per-app M3 dynamic palette to `.moumantai-m3-surface`
 * without mutating `:root`, manages local `$form` state and optimistic data
 * bindings, and renders all 25 proto components identically to the PWA.
 */
export function SduiFace({
  surfaceId,
  components,
  data,
  seedColor,
  isDark = false,
  size = 'expanded',
  assetOrigin,
  onAction,
  className,
  style,
}: SduiFaceProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement>(null)
  const [form, setForm] = useState<Record<string, unknown>>({})
  const [localData, setLocalData] = useState<Record<string, unknown>>(data)

  // Sync local data whenever the host pushes fresh resolved data.
  useEffect(() => {
    setLocalData(data)
  }, [data])

  // Clear `$form` when switching to a different app/face surface.
  useEffect(() => {
    setForm({})
  }, [surfaceId])

  // Ensure Roboto Flex + Material Symbols stylesheets are loaded once.
  useEffect(() => {
    ensureMaterialFonts()
  }, [])

  // Apply scoped Material 3 dynamic tonal palette onto this surface container.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    applyPalette(seedColor || DEFAULT_SEED_HEX, isDark, el)
  }, [seedColor, isDark])

  const compMap = useMemo(() => {
    const map = new Map<string, ComponentDef>()
    for (const c of components) map.set(c.id, c)
    return map
  }, [components])

  const latestDataRef = useRef(localData)
  latestDataRef.current = localData
  const latestFormRef = useRef(form)
  latestFormRef.current = form

  const adapter = useMemo<SduiSurfaceAdapter>(
    () => ({
      getComponent: (id) => compMap.get(id),
      getComponentsMap: () => compMap,
      data: localData,
      getLatestData: () => latestDataRef.current,
      form,
      setFormValue: (key, value) => {
        setForm((prev) => ({ ...prev, [key]: value }))
      },
      setFaceDataAtPath: (path, value) => {
        setLocalData((prev) => setAtPointer(prev, path, value) as Record<string, unknown>)
      },
      resolveAssetUrl: (src) => {
        if (!src || !src.startsWith('/') || !assetOrigin) return src
        return `${assetOrigin.replace(/\/$/, '')}${src}`
      },
    }),
    [compMap, localData, form, assetOrigin],
  )

  const dispatch = useMemo<SduiDispatchFn>(
    () => (action: Action, surface, sourceComponentId, itemScope) => {
      if (!action) return
      const resolvedArgs = action.args
        ? (resolveActionArgs(action.args, surface.data, latestFormRef.current, itemScope) as Record<
            string,
            unknown
          >)
        : undefined
      onAction(sourceComponentId, resolvedArgs)
    },
    [onAction],
  )

  const rootId = useMemo(() => findRootComponentId(components), [components])

  return (
    <div
      ref={containerRef}
      className={className ? `moumantai-m3-surface ${className}` : 'moumantai-m3-surface'}
      data-theme={isDark ? 'dark' : 'light'}
      data-size={size}
      style={style}
    >
      {rootId ? (
        <SduiSurfaceProvider adapter={adapter}>
          <RenderNode componentId={rootId} surfaceId={surfaceId} dispatch={dispatch} />
        </SduiSurfaceProvider>
      ) : (
        <div
          className="md-typescale-body-small"
          style={{
            padding: 16,
            textAlign: 'center',
            color: 'var(--md-sys-color-on-surface-variant)',
          }}
        >
          Empty face
        </div>
      )}
    </div>
  )
}
