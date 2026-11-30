/**
 * Material 3 Expressive SDUI face view for DSH Desktop / DSH Web.
 *
 * Uses the EXACT shared `@moumantai/sdui-web` renderer + `@moumantai/protocol`
 * canonical Material 3 CSS (`components.base.css` + `design-system.css` +
 * `m3-tokens.css`) and dynamic tonal palette runtime (`@material/material-color-utilities`)
 * so mini-apps inside DSH look and behave 1:1 with the PWA, Android, and Wear OS.
 */
import React, { useEffect, useMemo, useState } from 'react'
import { fromJson, type JsonValue } from '@bufbuild/protobuf'
import { ComponentDefSchema, type ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import { SduiFace } from '@moumantai/sdui-web'
import m3TokensCss from '@moumantai/sdui-web/styles/m3-tokens.css'
import componentsBaseCss from '@moumantai/protocol/design-system/components.base.css'
import designSystemCss from '@moumantai/protocol/design-system/design-system.css'
import type { JsonComponentDef, ViewportSize } from '../types.ts'

export interface SduiFaceViewProps {
  /** Surface identifier (`appId:faceId`). */
  readonly surfaceId: string
  readonly components: readonly JsonComponentDef[]
  readonly data: Record<string, unknown>
  readonly size: ViewportSize
  /** App manifest brand seed color hex (e.g. `#4CAF50`). */
  readonly seedColor?: string
  /** Optional HTTP origin for `/assets/...` image paths (e.g. `http://127.0.0.1:3005`). */
  readonly assetOrigin?: string
  readonly busyActionId?: string | null
  readonly onAction: (actionId: string, inputs?: Record<string, unknown>) => void
}

const STYLE_ELEMENT_ID = 'moumantai-sdui-m3-styles'

function ensureM3Stylesheet(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (document.getElementById(STYLE_ELEMENT_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ELEMENT_ID
  style.textContent = `${m3TokensCss}\n${componentsBaseCss}\n${designSystemCss}`
  document.head.appendChild(style)
}

function detectHostDarkTheme(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  const body = document.body
  if (root.dataset.theme === 'dark' || body?.dataset.theme === 'dark') return true
  if (root.dataset.theme === 'light' || body?.dataset.theme === 'light') return false
  if (root.classList.contains('dark') || body?.classList.contains('dark')) return true
  if (root.classList.contains('light') || body?.classList.contains('light')) return false
  const scheme = getComputedStyle(root).colorScheme
  if (scheme.includes('dark') && !scheme.includes('light')) return true
  return false
}

function useHostDarkTheme(): boolean {
  const [dark, setDark] = useState<boolean>(() => detectHostDarkTheme())
  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const update = () => setDark(detectHostDarkTheme())
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style'],
    })
    if (document.body) {
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'data-theme'],
      })
    }
    return () => observer.disconnect()
  }, [])
  return dark
}

export function SduiFaceView({
  surfaceId,
  components,
  data,
  size,
  seedColor,
  assetOrigin,
  onAction,
}: SduiFaceViewProps): React.ReactElement {
  const hostDark = useHostDarkTheme()
  // Wear OS Watch surfaces are always AMOLED dark; Phone / Desktop follows DSH's light/dark theme.
  const isDark = size === 'compact' ? true : hostDark

  useEffect(() => {
    ensureM3Stylesheet()
  }, [])

  const protoComponents = useMemo<ComponentDef[]>(() => {
    const out: ComponentDef[] = []
    for (const raw of components) {
      try {
        out.push(fromJson(ComponentDefSchema, raw as JsonValue, { ignoreUnknownFields: true }))
      } catch {
        // Ignore malformed component definitions rather than crashing the preview.
      }
    }
    return out
  }, [components])

  return (
    <SduiFace
      surfaceId={surfaceId}
      components={protoComponents}
      data={data}
      seedColor={seedColor}
      isDark={isDark}
      size={size}
      assetOrigin={assetOrigin}
      onAction={onAction}
      style={{
        width: '100%',
        minHeight: '100%',
        borderRadius: 'inherit',
      }}
    />
  )
}
