import React, { createContext, useContext } from 'react'
import type { Action, ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import { resolvePointer } from './data-model.js'

export interface SduiSurfaceState {
  id: string
  catalogId: string
  sendDataModel: boolean
  theme: Record<string, string> | null
  components: Map<string, ComponentDef>
  data: Record<string, unknown>
}

export type SduiDispatchFn = (
  action: Action,
  surface: SduiSurfaceState,
  sourceComponentId: string,
  itemScope?: Record<string, unknown>,
) => void

export interface SduiSurfaceAdapter {
  /** Read one ComponentDef for the active face by id. */
  getComponent: (componentId: string) => ComponentDef | undefined
  /** Read all ComponentDefs for the active face (used when dispatching). */
  getComponentsMap: () => Map<string, ComponentDef>
  /** Current reactive face data model. */
  data: Record<string, unknown>
  /** Latest non-reactive data model read at click/dispatch time. */
  getLatestData?: () => Record<string, unknown>
  /** Per-face client-side `$form` state. */
  form: Record<string, unknown>
  /** Write into the per-face `$form` scope. */
  setFormValue: (key: string, value: unknown) => void
  /** Write into the face data model at a JSON Pointer path. */
  setFaceDataAtPath: (path: string, value: unknown) => void
  /** Optional asset URL resolver (e.g. prefixing `/assets/...` with server origin). */
  resolveAssetUrl?: (src: string | undefined) => string | undefined
}

const SduiSurfaceContext = createContext<SduiSurfaceAdapter | null>(null)

export function SduiSurfaceProvider({
  adapter,
  children,
}: {
  adapter: SduiSurfaceAdapter
  children: React.ReactNode
}): React.ReactElement {
  return <SduiSurfaceContext.Provider value={adapter}>{children}</SduiSurfaceContext.Provider>
}

export function useSduiSurface(): SduiSurfaceAdapter {
  const ctx = useContext(SduiSurfaceContext)
  if (!ctx) {
    throw new Error('RenderNode must be rendered inside <SduiSurfaceProvider> or <SduiFace>')
  }
  return ctx
}

const FORM_PREFIX = '/$form/'

export function writeSurfacePath(adapter: SduiSurfaceAdapter, path: string, value: unknown): void {
  if (path.startsWith(FORM_PREFIX)) {
    adapter.setFormValue(path.slice(FORM_PREFIX.length), value)
    return
  }
  adapter.setFaceDataAtPath(path, value)
}

export function buildDispatchArgs(
  adapter: SduiSurfaceAdapter,
  surfaceId: string,
  data: Record<string, unknown>,
  itemScope?: string,
): { surface: SduiSurfaceState; itemScopeData: Record<string, unknown> | undefined } {
  const latestData = adapter.getLatestData ? adapter.getLatestData() : data
  const surface: SduiSurfaceState = {
    id: surfaceId,
    catalogId: '',
    sendDataModel: false,
    theme: null,
    components: adapter.getComponentsMap(),
    data: latestData,
  }
  const itemScopeData = itemScope
    ? (resolvePointer(data, itemScope) as Record<string, unknown> | undefined)
    : undefined
  return { surface, itemScopeData }
}
