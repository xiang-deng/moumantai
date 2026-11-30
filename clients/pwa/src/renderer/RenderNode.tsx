import React, { useCallback, useMemo } from 'react'
import {
  RenderNode as SharedRenderNode,
  SduiSurfaceProvider,
  parseSurfaceId,
  ROOT_PARENT,
  type RenderParent,
  type SduiSurfaceAdapter,
} from '@moumantai/sdui-web'
import { useAppStore } from './stores/app-store'
import { resolveAssetUrl } from '../transport/asset-url'
import type { DispatchFn } from './action-dispatcher'

export {
  ROOT_PARENT,
  resolveDynamic,
  dynamicPath,
  resolveModifierStyle,
  isVisible,
  parseSurfaceId,
  variantCaseToKind,
  type RenderParent,
  type RendererProps,
} from '@moumantai/sdui-web'

const EMPTY_DATA: Record<string, unknown> = {}
const EMPTY_FORM: Record<string, unknown> = {}

interface RenderNodeProps {
  componentId: string
  surfaceId: string
  itemScope?: string
  dispatch: DispatchFn
  parent?: RenderParent
}

export function RenderNode({
  componentId,
  surfaceId,
  itemScope,
  dispatch,
  parent = ROOT_PARENT,
}: RenderNodeProps): React.ReactElement | null {
  const { appId, faceId } = parseSurfaceId(surfaceId)

  const components = useAppStore(
    useCallback((s) => s.apps.get(appId)?.faces.get(faceId)?.components, [appId, faceId]),
  )
  const data = useAppStore(
    useCallback((s) => s.apps.get(appId)?.faces.get(faceId)?.data ?? EMPTY_DATA, [appId, faceId]),
  )
  const form = useAppStore(
    useCallback((s) => s.apps.get(appId)?.faces.get(faceId)?.form ?? EMPTY_FORM, [appId, faceId]),
  )

  const adapter = useMemo<SduiSurfaceAdapter>(
    () => ({
      getComponent: (id) =>
        components?.get(id) ??
        useAppStore.getState().apps.get(appId)?.faces.get(faceId)?.components.get(id),
      getComponentsMap: () =>
        useAppStore.getState().apps.get(appId)?.faces.get(faceId)?.components ?? new Map(),
      data,
      getLatestData: () =>
        useAppStore.getState().apps.get(appId)?.faces.get(faceId)?.data ?? EMPTY_DATA,
      form,
      setFormValue: (key, value) => useAppStore.getState().setFormValue(appId, faceId, key, value),
      setFaceDataAtPath: (path, value) =>
        useAppStore.getState().setFaceDataAtPath(appId, faceId, path, value),
      resolveAssetUrl,
    }),
    [appId, faceId, components, data, form],
  )

  return (
    <SduiSurfaceProvider adapter={adapter}>
      <SharedRenderNode
        componentId={componentId}
        surfaceId={surfaceId}
        itemScope={itemScope}
        dispatch={dispatch}
        parent={parent}
      />
    </SduiSurfaceProvider>
  )
}
