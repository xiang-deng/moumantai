/**
 * Right Sidebar live Phone (`EXPANDED`) + Round Watch (`COMPACT`) + Rokid
 * Glasses HUD (`COMPACT`) simulator tab for Moumantai mini-apps. Docks beside
 * any DSH coding conversation and auto-refreshes over SSE whenever files
 * rebuild or another device mutates data.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  CompanionAppSummary,
  CompanionResolvedFace,
  CompanionStatus,
  JsonComponentDef,
} from '../types.ts'
import type { CompanionClient } from './api.ts'
import { SduiFaceView } from './sdui-renderer.tsx'

const GLASS_EXCLUDED_KEYS = [
  'image',
  'fab',
  'dateTimeInput',
  'modal',
  'textField',
  'slider',
  'select',
] as const

function filterForGlassesPreview(components: readonly JsonComponentDef[]): JsonComponentDef[] {
  return components.filter((c) => !GLASS_EXCLUDED_KEYS.some((key) => key in c))
}

type SimulatorMode = 'both' | 'expanded' | 'compact' | 'glasses'

export interface SimulatorTabInjected {
  readonly client: CompanionClient
}

interface MissingInputsPrompt {
  readonly faceId: string
  readonly actionId: string
  readonly fields: readonly string[]
  readonly baseInputs: Record<string, unknown>
}

export function SimulatorTab({ client }: SimulatorTabInjected): React.ReactElement {
  const [status, setStatus] = useState<CompanionStatus | null>(null)
  const [apps, setApps] = useState<readonly CompanionAppSummary[]>([])
  const [selectedApp, setSelectedApp] = useState<string>('home')
  const [selectedFace, setSelectedFace] = useState<string | undefined>(undefined)
  const [mode, setMode] = useState<SimulatorMode>('both')
  const [expandedFace, setExpandedFace] = useState<CompanionResolvedFace | null>(null)
  const [compactFace, setCompactFace] = useState<CompanionResolvedFace | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [missingPrompt, setMissingPrompt] = useState<MissingInputsPrompt | null>(null)
  const [missingValues, setMissingValues] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)

  const loadApps = useCallback(async () => {
    try {
      const [st, res] = await Promise.all([client.status(), client.listApps()])
      setStatus(st)
      setApps(res.apps)
      setSelectedApp((prev) => {
        if (prev === 'home' && res.apps.length > 0) return res.apps[0]!.appId
        if (prev !== 'home' && !res.apps.some((a) => a.appId === prev)) {
          return res.apps[0]?.appId ?? 'home'
        }
        return prev
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [client])

  const loadFaces = useCallback(async () => {
    setError(null)
    try {
      const wantsExpanded = mode === 'both' || mode === 'expanded'
      const wantsCompact = mode === 'both' || mode === 'compact' || mode === 'glasses'
      const [exp, cmp] = await Promise.all([
        wantsExpanded
          ? client.getFace(selectedApp, selectedFace, 'expanded')
          : Promise.resolve(null),
        wantsCompact ? client.getFace(selectedApp, selectedFace, 'compact') : Promise.resolve(null),
      ])
      if (exp) setExpandedFace(exp)
      if (cmp) setCompactFace(cmp)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [client, selectedApp, selectedFace, mode])

  useEffect(() => {
    void loadApps()
  }, [loadApps])

  useEffect(() => {
    void loadFaces()
  }, [loadFaces])

  useEffect(() => {
    return client.subscribe((ev) => {
      if (ev.kind === 'catalog') void loadApps()
      if (ev.kind === 'catalog' || ev.kind === 'face') void loadFaces()
    })
  }, [client, loadApps, loadFaces])

  const handleAction = async (
    faceId: string,
    actionId: string,
    inputs?: Record<string, unknown>,
  ): Promise<void> => {
    setBusyAction(actionId)
    setError(null)
    try {
      const res = await client.tap({ appId: selectedApp, faceId, actionId, inputs })
      if (res.status === 'error') {
        setError(res.error ?? 'Action failed')
      } else if (res.status === 'missing_inputs' && res.fields && res.fields.length > 0) {
        setMissingPrompt({ faceId, actionId, fields: res.fields, baseInputs: inputs ?? {} })
        setMissingValues(Object.fromEntries(res.fields.map((f) => [f, ''])))
      }
      await loadFaces()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(null)
    }
  }

  const submitMissingInputs = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    if (!missingPrompt) return
    const merged: Record<string, unknown> = { ...missingPrompt.baseInputs }
    for (const field of missingPrompt.fields) {
      const raw = missingValues[field] ?? ''
      const num = Number(raw)
      merged[field] =
        raw !== '' && Number.isFinite(num) && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? num : raw
    }
    const prompt = missingPrompt
    setMissingPrompt(null)
    await handleAction(prompt.faceId, prompt.actionId, merged)
  }

  const activeSummary = apps.find((a) => a.appId === selectedApp)
  const assetOrigin = status ? `http://127.0.0.1:${status.devicePort}` : undefined
  const faceTabs =
    mode === 'compact' || mode === 'glasses'
      ? (compactFace?.faces ?? expandedFace?.faces ?? [])
      : (expandedFace?.faces ?? compactFace?.faces ?? [])
  const glassesComponents = useMemo(
    () => (compactFace ? filterForGlassesPreview(compactFace.components) : []),
    [compactFace],
  )

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        overflow: 'auto',
        padding: 12,
        gap: 12,
        boxSizing: 'border-box',
      }}
    >
      {/* Toolbar */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <select
          aria-label="Select mini-app"
          value={selectedApp}
          onChange={(e) => {
            setSelectedApp(e.target.value)
            setSelectedFace(undefined)
            setExpandedFace(null)
            setCompactFace(null)
          }}
          style={{
            flex: 1,
            minWidth: 140,
            padding: '5px 8px',
            borderRadius: 6,
            border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
            background: 'var(--bg-primary, transparent)',
            color: 'inherit',
            fontSize: 12,
          }}
        >
          <option value="home">Home</option>
          {apps.map((a) => (
            <option key={a.appId} value={a.appId}>
              {a.displayName} ({a.readiness})
            </option>
          ))}
        </select>
        <div style={{ display: 'flex', gap: 4 }}>
          {(['both', 'expanded', 'compact', 'glasses'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              style={{
                padding: '4px 8px',
                borderRadius: 6,
                border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                background: mode === m ? '#2563EB' : 'transparent',
                color: mode === m ? '#FFFFFF' : 'inherit',
                fontSize: 11,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {m === 'both'
                ? 'Both'
                : m === 'expanded'
                  ? 'Phone'
                  : m === 'compact'
                    ? 'Watch'
                    : 'Glasses'}
            </button>
          ))}
        </div>
      </div>

      {/* Face tabs */}
      {faceTabs.length > 1 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {faceTabs.map((f) => {
            const active = (selectedFace ?? faceTabs[0]?.id) === f.id
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => setSelectedFace(f.id)}
                style={{
                  padding: '3px 10px',
                  borderRadius: 999,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.25))',
                  background: active ? 'rgba(37,99,235,0.14)' : 'transparent',
                  color: active ? '#2563EB' : 'inherit',
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {f.label}
              </button>
            )
          })}
        </div>
      )}

      {missingPrompt && (
        <form
          onSubmit={(e) => void submitMissingInputs(e)}
          style={{
            padding: 10,
            borderRadius: 10,
            border: '1px solid #2563EB',
            background: 'rgba(37,99,235,0.08)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600 }}>
            Inputs for &ldquo;{missingPrompt.actionId}&rdquo;
          </div>
          {missingPrompt.fields.map((field) => (
            <label
              key={field}
              style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 11 }}
            >
              <span>{field}</span>
              <input
                type="text"
                value={missingValues[field] ?? ''}
                onChange={(e) => setMissingValues((prev) => ({ ...prev, [field]: e.target.value }))}
                style={{
                  padding: '4px 8px',
                  borderRadius: 6,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.35))',
                  background: 'var(--bg-primary, transparent)',
                  color: 'inherit',
                  fontSize: 12,
                }}
              />
            </label>
          ))}
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="submit"
              style={{
                padding: '4px 10px',
                borderRadius: 6,
                border: 'none',
                background: '#2563EB',
                color: '#FFFFFF',
                fontSize: 11,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Submit
            </button>
            <button
              type="button"
              onClick={() => setMissingPrompt(null)}
              style={{
                padding: '4px 10px',
                borderRadius: 6,
                border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                background: 'transparent',
                color: 'inherit',
                fontSize: 11,
                cursor: 'pointer',
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {error && (
        <div
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            background: 'rgba(239,68,68,0.12)',
            color: '#EF4444',
            fontSize: 12,
          }}
        >
          {error}
        </div>
      )}

      {/* Device Frames */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 16,
          paddingBottom: 16,
        }}
      >
        {(mode === 'both' || mode === 'expanded') && expandedFace && (
          <div style={{ width: '100%', maxWidth: 360 }}>
            <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.65, marginBottom: 6 }}>
              Phone / PWA (Expanded) — {expandedFace.label}
            </div>
            <div
              style={{
                borderRadius: 24,
                border: '2px solid var(--border-subtle, rgba(127,127,127,0.35))',
                minHeight: 280,
                maxHeight: 460,
                overflow: 'auto',
                boxShadow: '0 6px 20px rgba(0,0,0,0.08)',
              }}
            >
              <SduiFaceView
                surfaceId={`${expandedFace.appId}:${expandedFace.faceId}`}
                components={expandedFace.components}
                data={expandedFace.data}
                size="expanded"
                seedColor={activeSummary?.color}
                assetOrigin={assetOrigin}
                busyActionId={busyAction}
                onAction={(actionId, inputs) =>
                  void handleAction(expandedFace.faceId, actionId, inputs)
                }
              />
            </div>
          </div>
        )}

        {(mode === 'both' || mode === 'compact') && compactFace && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.65, marginBottom: 6 }}>
              Wear OS Watch (Compact) — {compactFace.label}
            </div>
            <div
              style={{
                width: 224,
                height: 224,
                borderRadius: '50%',
                background: '#000000',
                color: '#E6E1E5',
                border: '7px solid #262933',
                padding: '24px 18px',
                boxSizing: 'border-box',
                overflow: 'auto',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 8px 24px rgba(0,0,0,0.32)',
              }}
            >
              <SduiFaceView
                surfaceId={`${compactFace.appId}:${compactFace.faceId}`}
                components={compactFace.components}
                data={compactFace.data}
                size="compact"
                seedColor={activeSummary?.color}
                assetOrigin={assetOrigin}
                busyActionId={busyAction}
                onAction={(actionId, inputs) =>
                  void handleAction(compactFace.faceId, actionId, inputs)
                }
              />
            </div>
          </div>
        )}

        {mode === 'glasses' && compactFace && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.65, marginBottom: 6 }}>
              Rokid Glasses HUD (Compact · 480×640) — {compactFace.label}
            </div>
            <div
              style={{
                width: 240,
                height: 320,
                borderRadius: 18,
                background: '#050906',
                color: '#40FF5E',
                border: '3px solid #1E3A24',
                padding: 12,
                boxSizing: 'border-box',
                overflow: 'auto',
                boxShadow: '0 8px 24px rgba(0,0,0,0.42)',
              }}
            >
              <div
                style={{
                  color: '#40FF5E',
                  filter: 'grayscale(1) sepia(1) hue-rotate(76deg) saturate(3.2) brightness(1.06)',
                }}
              >
                <SduiFaceView
                  surfaceId={`${compactFace.appId}:${compactFace.faceId}:glasses`}
                  components={glassesComponents}
                  data={compactFace.data}
                  size="compact"
                  seedColor="#40FF5E"
                  assetOrigin={assetOrigin}
                  busyActionId={busyAction}
                  onAction={(actionId, inputs) =>
                    void handleAction(compactFace.faceId, actionId, inputs)
                  }
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
