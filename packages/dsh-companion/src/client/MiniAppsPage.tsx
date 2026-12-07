/**
 * Main "Mini-Apps" Hub panel rendered in DSH Desktop / Web (`main[key='moumantai']`).
 *
 * Three tabs:
 *   1. Apps    — live interactive SDUI face (Expanded or round Watch Compact) +
 *                live in-app chat synced across Desktop, PWA, Phone, Watch, Rokid Glasses, and ESP32.
 *   2. Devices — LAN/Tailscale URLs, 1-click pairing window, live pending device
 *                approval codes, and paired device management.
 *   3. Catalog — search app registries & 1-click install, or link a local checkout.
 */
import React, { useCallback, useEffect, useState } from 'react'
import type {
  CompanionAppSummary,
  CompanionChatSnapshot,
  CompanionDeviceRecord,
  CompanionRegistrySearchResult,
  CompanionResolvedFace,
  CompanionStatus,
  ViewportSize,
} from '../types.ts'
import type { CompanionClient } from './api.ts'
import { SduiFaceView } from './sdui-renderer.tsx'

export interface MiniAppsPageInjected {
  readonly client: CompanionClient
  readonly onCreateMiniApp: () => void
  readonly onEditMiniApp: (appId: string, packageDir?: string) => void
  readonly onOpenSimulator: () => void
}

type HubTab = 'apps' | 'devices' | 'catalog'

interface MissingInputsPrompt {
  readonly appId: string
  readonly faceId: string
  readonly actionId: string
  readonly fields: readonly string[]
  readonly baseInputs: Record<string, unknown>
}

export function MiniAppsPage({
  client,
  onCreateMiniApp,
  onEditMiniApp,
  onOpenSimulator,
}: MiniAppsPageInjected): React.ReactElement {
  const [tab, setTab] = useState<HubTab>('apps')
  const [status, setStatus] = useState<CompanionStatus | null>(null)
  const [apps, setApps] = useState<readonly CompanionAppSummary[]>([])
  const [selectedApp, setSelectedApp] = useState<string>('home')
  const [selectedFace, setSelectedFace] = useState<string | undefined>(undefined)
  const [viewport, setViewport] = useState<ViewportSize>('expanded')
  const [face, setFace] = useState<CompanionResolvedFace | null>(null)
  const [faceError, setFaceError] = useState<string | null>(null)
  const [chat, setChat] = useState<CompanionChatSnapshot | null>(null)
  const [chatInput, setChatInput] = useState('')
  const [sendingChat, setSendingChat] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [missingPrompt, setMissingPrompt] = useState<MissingInputsPrompt | null>(null)
  const [missingValues, setMissingValues] = useState<Record<string, string>>({})
  const [devices, setDevices] = useState<readonly CompanionDeviceRecord[]>([])
  const [pairingUntil, setPairingUntil] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [registry, setRegistry] = useState<CompanionRegistrySearchResult | null>(null)
  const [installSrc, setInstallSrc] = useState('')
  const [installLink, setInstallLink] = useState(true)
  const [installApprove, setInstallApprove] = useState(true)
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({})
  const [banner, setBanner] = useState<{ tone: 'info' | 'error'; text: string } | null>(null)
  const [working, setWorking] = useState(false)

  const refreshCore = useCallback(async () => {
    try {
      const [st, appRes, devRes] = await Promise.all([
        client.status(),
        client.listApps(),
        client.listDevices(),
      ])
      setStatus(st)
      setApps(appRes.apps)
      setDevices(devRes.devices)
      setPairingUntil(devRes.pairingWindowUntil)
      setSelectedApp((prev) => {
        if (prev === 'home') return prev
        return appRes.apps.some((a) => a.appId === prev) ? prev : 'home'
      })
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : String(err) })
    }
  }, [client])

  const refreshSelectedApp = useCallback(async () => {
    try {
      const [faceResult, chatRes] = await Promise.all([
        client
          .getFace(selectedApp, selectedFace, viewport)
          .then((value) => ({ value, error: null as string | null }))
          .catch((err) => ({
            value: null as CompanionResolvedFace | null,
            error: err instanceof Error ? err.message : String(err),
          })),
        client.chatSnapshot(selectedApp).catch(() => null),
      ])
      setFace(faceResult.value)
      setFaceError(faceResult.error)
      setChat(chatRes)
    } catch {
      /* handled by individual calls */
    }
  }, [client, selectedApp, selectedFace, viewport])

  useEffect(() => {
    void refreshCore()
  }, [refreshCore])

  useEffect(() => {
    void refreshSelectedApp()
  }, [refreshSelectedApp])

  useEffect(() => {
    return client.subscribe((ev) => {
      if (ev.kind === 'catalog' || ev.kind === 'devices' || ev.kind === 'pairing') {
        void refreshCore()
      }
      if (ev.kind === 'catalog' || ev.kind === 'face' || ev.kind === 'chat') {
        void refreshSelectedApp()
      }
    })
  }, [client, refreshCore, refreshSelectedApp])

  const activeSummary = apps.find((a) => a.appId === selectedApp)

  const runTap = async (
    appId: string,
    faceId: string,
    actionId: string,
    inputs?: Record<string, unknown>,
  ): Promise<void> => {
    setBusyAction(actionId)
    setBanner(null)
    try {
      const res = await client.tap({ appId, faceId, actionId, inputs })
      if (res.status === 'missing_inputs' && res.fields && res.fields.length > 0) {
        setMissingPrompt({ appId, faceId, actionId, fields: res.fields, baseInputs: inputs ?? {} })
        setMissingValues(Object.fromEntries(res.fields.map((f) => [f, ''])))
      } else if (res.status === 'error') {
        setBanner({ tone: 'error', text: res.error ?? 'Action failed' })
      } else if (res.status === 'escalated') {
        setBanner({ tone: 'info', text: 'Escalated to the mini-app agent — check chat.' })
      }
      await refreshSelectedApp()
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : String(err) })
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
    await runTap(prompt.appId, prompt.faceId, prompt.actionId, merged)
  }

  const sendChat = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const text = chatInput.trim()
    if (!text || sendingChat) return
    setSendingChat(true)
    setChatInput('')
    setBanner(null)
    try {
      await client.chatSend(selectedApp, text)
      await refreshSelectedApp()
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setSendingChat(false)
    }
  }

  const runSearch = async (): Promise<void> => {
    setWorking(true)
    setBanner(null)
    try {
      setRegistry(await client.searchRegistry(searchQuery))
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setWorking(false)
    }
  }

  const handleInstall = async (src: string, link: boolean, approve: boolean): Promise<void> => {
    if (!src.trim()) return
    setWorking(true)
    setBanner(null)
    try {
      const res = await client.installApp(src.trim(), { link, approve })
      setBanner({ tone: 'info', text: `Installed "${res.appId}"` })
      setInstallSrc('')
      await refreshCore()
      setSelectedApp(res.appId)
      setSelectedFace(undefined)
      setTab('apps')
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setWorking(false)
    }
  }

  const pendingDevices = devices.filter((d) => d.state === 'pending')
  const pairingActive = pairingUntil !== null && Date.parse(pairingUntil) > Date.now()

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        width: '100%',
        overflow: 'hidden',
        padding: '16px 20px',
        paddingLeft: 'max(20px, var(--dsh-frame-leading-clearance, 0px))',
        boxSizing: 'border-box',
        gap: 14,
      }}
    >
      {/* Top Bar */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div>
          <div
            style={{ fontSize: 18, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}
          >
            <span>Moumantai Mini-Apps</span>
            {status && (
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '2px 8px',
                  borderRadius: 999,
                  background: 'rgba(16,185,129,0.14)',
                  color: '#10B981',
                }}
              >
                {status.deviceHost}:{status.devicePort} · {status.connectedDevices} online
              </span>
            )}
          </div>
          <div style={{ fontSize: 12, opacity: 0.68, marginTop: 2 }}>
            Build once in DSH Desktop · use live on Desktop, PWA, Android, Wear OS, Rokid Glasses
            &amp; ESP32
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            onClick={onOpenSimulator}
            style={{
              padding: '6px 12px',
              borderRadius: 8,
              border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
              background: 'transparent',
              color: 'inherit',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Dock Device Preview
          </button>
          <button
            type="button"
            onClick={onCreateMiniApp}
            style={{
              padding: '6px 14px',
              borderRadius: 8,
              border: 'none',
              background: '#2563EB',
              color: '#FFFFFF',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            + Create Mini-App
          </button>
        </div>
      </div>

      {/* Section Tabs */}
      <div
        style={{
          display: 'flex',
          gap: 6,
          borderBottom: '1px solid var(--border-subtle, rgba(127,127,127,0.2))',
          paddingBottom: 8,
        }}
      >
        {(
          [
            ['apps', `Apps (${apps.length})`],
            [
              'devices',
              `Devices (${devices.length}${pendingDevices.length > 0 ? ` · ${pendingDevices.length} pending` : ''})`,
            ],
            ['catalog', 'Catalog & Install'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              setTab(id)
              if (id === 'catalog' && registry === null) void runSearch()
            }}
            style={{
              padding: '6px 14px',
              borderRadius: 8,
              border: 'none',
              background: tab === id ? 'rgba(37,99,235,0.14)' : 'transparent',
              color: tab === id ? '#2563EB' : 'inherit',
              fontSize: 13,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => {
            void refreshCore()
            void refreshSelectedApp()
          }}
          style={{
            marginLeft: 'auto',
            padding: '5px 10px',
            borderRadius: 8,
            border: '1px solid var(--border-subtle, rgba(127,127,127,0.25))',
            background: 'transparent',
            color: 'inherit',
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          Refresh
        </button>
      </div>

      {banner && (
        <div
          style={{
            padding: '8px 12px',
            borderRadius: 8,
            fontSize: 12,
            background: banner.tone === 'error' ? 'rgba(239,68,68,0.12)' : 'rgba(37,99,235,0.12)',
            color: banner.tone === 'error' ? '#EF4444' : '#2563EB',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            style={{
              border: 'none',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontWeight: 700,
            }}
          >
            ×
          </button>
        </div>
      )}

      {/* TAB 1: APPS */}
      {tab === 'apps' && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '210px minmax(0, 1.3fr) minmax(260px, 0.95fr)',
            gap: 14,
            flex: 1,
            minHeight: 0,
          }}
        >
          {/* App Rail */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              overflow: 'auto',
              paddingRight: 4,
            }}
          >
            <button
              type="button"
              onClick={() => {
                setSelectedApp('home')
                setSelectedFace(undefined)
              }}
              style={{
                textAlign: 'left',
                padding: '9px 11px',
                borderRadius: 10,
                border: '1px solid var(--border-subtle, rgba(127,127,127,0.2))',
                background: selectedApp === 'home' ? 'rgba(37,99,235,0.12)' : 'transparent',
                color: 'inherit',
                cursor: 'pointer',
              }}
            >
              <div style={{ fontSize: 13, fontWeight: 600 }}>Home</div>
              <div style={{ fontSize: 11, opacity: 0.65 }}>Launcher &amp; router agent</div>
            </button>

            {apps.map((app) => (
              <button
                key={app.appId}
                type="button"
                onClick={() => {
                  setSelectedApp(app.appId)
                  setSelectedFace(undefined)
                }}
                style={{
                  textAlign: 'left',
                  padding: '9px 11px',
                  borderRadius: 10,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.2))',
                  background: selectedApp === app.appId ? 'rgba(37,99,235,0.12)' : 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{app.displayName}</span>
                  <span
                    style={{
                      fontSize: 10,
                      padding: '1px 6px',
                      borderRadius: 999,
                      background:
                        app.readiness === 'active'
                          ? 'rgba(16,185,129,0.15)'
                          : 'rgba(245,158,11,0.18)',
                      color: app.readiness === 'active' ? '#10B981' : '#D97706',
                    }}
                  >
                    {app.readiness}
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 11,
                    opacity: 0.65,
                    marginTop: 2,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {app.description || app.appId}
                </div>
              </button>
            ))}

            {apps.length === 0 && (
              <div style={{ fontSize: 12, opacity: 0.65, padding: 10 }}>
                No mini-apps installed yet. Open <strong>Catalog &amp; Install</strong> or click{' '}
                <strong>+ Create Mini-App</strong>.
              </div>
            )}
          </div>

          {/* Center: Live Face Canvas */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              borderRadius: 12,
              border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
              padding: 14,
              overflow: 'auto',
              minHeight: 0,
            }}
          >
            {/* App Header + Controls */}
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 15 }}>{activeSummary?.displayName ?? 'Home'}</strong>
                {face && face.faces.length > 1 && (
                  <div style={{ display: 'flex', gap: 4 }}>
                    {face.faces.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => setSelectedFace(f.id)}
                        style={{
                          padding: '3px 9px',
                          borderRadius: 999,
                          border: '1px solid var(--border-subtle, rgba(127,127,127,0.25))',
                          background: face.faceId === f.id ? 'rgba(37,99,235,0.14)' : 'transparent',
                          color: face.faceId === f.id ? '#2563EB' : 'inherit',
                          fontSize: 11,
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: 6 }}>
                {(['expanded', 'compact'] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => setViewport(v)}
                    style={{
                      padding: '4px 10px',
                      borderRadius: 6,
                      border: '1px solid var(--border-subtle, rgba(127,127,127,0.28))',
                      background: viewport === v ? '#2563EB' : 'transparent',
                      color: viewport === v ? '#FFFFFF' : 'inherit',
                      fontSize: 11,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {v === 'expanded' ? 'Phone / Desktop' : 'Watch (Compact)'}
                  </button>
                ))}
                {activeSummary && (
                  <>
                    <button
                      type="button"
                      onClick={() => onEditMiniApp(activeSummary.appId, activeSummary.packageDir)}
                      style={{
                        padding: '4px 10px',
                        borderRadius: 6,
                        border: '1px solid rgba(37,99,235,0.4)',
                        background: 'rgba(37,99,235,0.08)',
                        color: '#2563EB',
                        fontSize: 11,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      Edit with Agent
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await client.removeApp(activeSummary.appId)
                          setSelectedApp('home')
                          await refreshCore()
                        } catch (err) {
                          setBanner({
                            tone: 'error',
                            text: err instanceof Error ? err.message : String(err),
                          })
                        }
                      }}
                      style={{
                        padding: '4px 10px',
                        borderRadius: 6,
                        border: '1px solid rgba(239,68,68,0.4)',
                        background: 'transparent',
                        color: '#EF4444',
                        fontSize: 11,
                        cursor: 'pointer',
                      }}
                    >
                      Remove
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Staged Capability Approval Banner */}
            {activeSummary && activeSummary.readiness === 'needs-approval' && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: 'rgba(245,158,11,0.12)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 10,
                }}
              >
                <div style={{ fontSize: 12 }}>
                  <strong>Capabilities pending approval:</strong>{' '}
                  {activeSummary.requestedCapabilities.join(', ') || 'none'}
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    await client.approveApp(activeSummary.appId)
                    await refreshCore()
                    await refreshSelectedApp()
                  }}
                  style={{
                    padding: '6px 12px',
                    borderRadius: 8,
                    border: 'none',
                    background: '#D97706',
                    color: '#FFFFFF',
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Approve Capabilities
                </button>
              </div>
            )}

            {/* Missing Secrets Setup Banner */}
            {activeSummary && activeSummary.missingSecrets.length > 0 && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: 'rgba(59,130,246,0.1)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600 }}>Required secrets</div>
                {activeSummary.missingSecrets.map((s) => {
                  const key = `${activeSummary.appId}:${s.secret}`
                  return (
                    <div key={s.secret} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <span style={{ fontSize: 12, minWidth: 120 }}>{s.secret}</span>
                      <input
                        type="password"
                        placeholder={s.ref}
                        value={secretDrafts[key] ?? ''}
                        onChange={(e) =>
                          setSecretDrafts((prev) => ({ ...prev, [key]: e.target.value }))
                        }
                        style={{
                          flex: 1,
                          padding: '5px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                          background: 'transparent',
                          color: 'inherit',
                          fontSize: 12,
                        }}
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          const val = secretDrafts[key]?.trim()
                          if (!val) return
                          await client.setSecret(activeSummary.appId, s.secret, val)
                          setSecretDrafts((prev) => ({ ...prev, [key]: '' }))
                          await refreshCore()
                          await refreshSelectedApp()
                        }}
                        style={{
                          padding: '5px 10px',
                          borderRadius: 6,
                          border: 'none',
                          background: '#2563EB',
                          color: '#FFFFFF',
                          fontSize: 12,
                          cursor: 'pointer',
                        }}
                      >
                        Save
                      </button>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Missing-Inputs Inline Form Modal */}
            {missingPrompt && (
              <form
                onSubmit={(e) => void submitMissingInputs(e)}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  border: '1px solid #2563EB',
                  background: 'rgba(37,99,235,0.08)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600 }}>
                  Enter inputs for "{missingPrompt.actionId}"
                </div>
                {missingPrompt.fields.map((field) => (
                  <label
                    key={field}
                    style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}
                  >
                    <span>{field}</span>
                    <input
                      type="text"
                      value={missingValues[field] ?? ''}
                      onChange={(e) =>
                        setMissingValues((prev) => ({ ...prev, [field]: e.target.value }))
                      }
                      style={{
                        padding: '5px 8px',
                        borderRadius: 6,
                        border: '1px solid var(--border-subtle, rgba(127,127,127,0.35))',
                        background: 'var(--bg-primary, transparent)',
                        color: 'inherit',
                        fontSize: 12,
                      }}
                    />
                  </label>
                ))}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="submit"
                    style={{
                      padding: '5px 12px',
                      borderRadius: 6,
                      border: 'none',
                      background: '#2563EB',
                      color: '#FFFFFF',
                      fontSize: 12,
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
                      padding: '5px 12px',
                      borderRadius: 6,
                      border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                      background: 'transparent',
                      color: 'inherit',
                      fontSize: 12,
                      cursor: 'pointer',
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {/* Face Viewport */}
            <div
              style={{
                flex: 1,
                display: 'flex',
                justifyContent: 'center',
                alignItems: viewport === 'compact' ? 'center' : 'stretch',
                paddingTop: 4,
              }}
            >
              {face ? (
                viewport === 'compact' ? (
                  <div
                    style={{
                      width: 244,
                      height: 244,
                      borderRadius: '50%',
                      background: '#000000',
                      color: '#E6E1E5',
                      border: '8px solid #262933',
                      padding: '26px 20px',
                      boxSizing: 'border-box',
                      overflow: 'auto',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      boxShadow: '0 10px 28px rgba(0,0,0,0.34)',
                    }}
                  >
                    <SduiFaceView
                      surfaceId={`${face.appId}:${face.faceId}`}
                      components={face.components}
                      data={face.data}
                      size="compact"
                      seedColor={activeSummary?.color}
                      assetOrigin={status ? `http://127.0.0.1:${status.devicePort}` : undefined}
                      busyActionId={busyAction}
                      onAction={(actionId, inputs) =>
                        void runTap(face.appId, face.faceId, actionId, inputs)
                      }
                    />
                  </div>
                ) : (
                  <div
                    style={{
                      width: '100%',
                      maxWidth: 440,
                      borderRadius: 20,
                      border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
                      overflow: 'hidden',
                      boxShadow: '0 4px 18px rgba(0,0,0,0.08)',
                    }}
                  >
                    <SduiFaceView
                      surfaceId={`${face.appId}:${face.faceId}`}
                      components={face.components}
                      data={face.data}
                      size="expanded"
                      seedColor={activeSummary?.color}
                      assetOrigin={status ? `http://127.0.0.1:${status.devicePort}` : undefined}
                      busyActionId={busyAction}
                      onAction={(actionId, inputs) =>
                        void runTap(face.appId, face.faceId, actionId, inputs)
                      }
                    />
                  </div>
                )
              ) : faceError ? (
                <div
                  style={{
                    fontSize: 12,
                    color: '#DC2626',
                    background: 'rgba(239,68,68,0.08)',
                    border: '1px solid rgba(239,68,68,0.3)',
                    borderRadius: 10,
                    padding: '12px 14px',
                    maxWidth: 420,
                    alignSelf: 'flex-start',
                  }}
                >
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>Face failed to render</div>
                  <div>{faceError}</div>
                </div>
              ) : (
                <div style={{ fontSize: 13, opacity: 0.6, padding: 20 }}>
                  {activeSummary && activeSummary.readiness !== 'active'
                    ? 'Approve capabilities or configure secrets above to activate this app.'
                    : 'Loading face…'}
                </div>
              )}
            </div>
          </div>

          {/* Right: Live Synced Mini-App Chat */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              borderRadius: 12,
              border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
              overflow: 'hidden',
              minHeight: 0,
            }}
          >
            <div
              style={{
                padding: '10px 12px',
                borderBottom: '1px solid var(--border-subtle, rgba(127,127,127,0.18))',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>In-App Chat ({selectedApp})</div>
                <div style={{ fontSize: 11, opacity: 0.62 }}>
                  Isolated mini-app session · synced live with Phone, Watch &amp; PWA
                </div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  setChat(await client.chatReset(selectedApp))
                }}
                style={{
                  padding: '3px 8px',
                  borderRadius: 6,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 11,
                  cursor: 'pointer',
                }}
              >
                Reset
              </button>
            </div>

            <div
              style={{
                flex: 1,
                overflow: 'auto',
                padding: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              {(chat?.messages ?? []).length === 0 && (
                <div style={{ fontSize: 12, opacity: 0.6, textAlign: 'center', marginTop: 24 }}>
                  Ask this mini-app's agent anything — e.g. "add $12.50 for coffee".
                </div>
              )}
              {(chat?.messages ?? []).map((m) => (
                <div
                  key={m.id}
                  style={{
                    alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
                    maxWidth: '88%',
                    padding: '7px 11px',
                    borderRadius: 10,
                    fontSize: 12,
                    lineHeight: 1.4,
                    whiteSpace: 'pre-wrap',
                    background:
                      m.role === 'user'
                        ? '#2563EB'
                        : m.role === 'system'
                          ? 'rgba(127,127,127,0.12)'
                          : 'var(--bg-secondary, rgba(127,127,127,0.12))',
                    color: m.role === 'user' ? '#FFFFFF' : 'inherit',
                  }}
                >
                  {m.text}
                  {m.failureReason && (
                    <div style={{ fontSize: 10, opacity: 0.8, marginTop: 3 }}>
                      Error: {m.failureReason}
                    </div>
                  )}
                </div>
              ))}
              {chat?.turnStatus === 'running' && (
                <div style={{ fontSize: 11, opacity: 0.65 }}>Thinking…</div>
              )}
            </div>

            <form
              onSubmit={(e) => void sendChat(e)}
              style={{
                padding: 10,
                borderTop: '1px solid var(--border-subtle, rgba(127,127,127,0.18))',
                display: 'flex',
                gap: 6,
              }}
            >
              <input
                type="text"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder={`Message ${selectedApp}…`}
                style={{
                  flex: 1,
                  padding: '6px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 12,
                }}
              />
              <button
                type="submit"
                disabled={sendingChat || !chatInput.trim()}
                style={{
                  padding: '6px 12px',
                  borderRadius: 8,
                  border: 'none',
                  background: '#2563EB',
                  color: '#FFFFFF',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  opacity: sendingChat || !chatInput.trim() ? 0.55 : 1,
                }}
              >
                Send
              </button>
            </form>
          </div>
        </div>
      )}

      {/* TAB 2: DEVICES */}
      {tab === 'devices' && (
        <div
          style={{ display: 'flex', flexDirection: 'column', gap: 14, overflow: 'auto', flex: 1 }}
        >
          {/* Pairing Window + Endpoints Card */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
              gap: 12,
            }}
          >
            <div
              style={{
                padding: 14,
                borderRadius: 12,
                border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ fontSize: 14, fontWeight: 600 }}>Device Pairing</div>
              <div style={{ fontSize: 12, opacity: 0.7 }}>
                Open a 5-minute enrollment window so your Android phone, Wear OS watch, Rokid
                Glasses, PWA, or ESP32 can connect and request approval.
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                {pairingActive ? (
                  <>
                    <span style={{ fontSize: 12, fontWeight: 600, color: '#10B981' }}>
                      Window open until {new Date(pairingUntil!).toLocaleTimeString()}
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        await client.closePairingWindow()
                        await refreshCore()
                      }}
                      style={{
                        padding: '5px 12px',
                        borderRadius: 8,
                        border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                        background: 'transparent',
                        color: 'inherit',
                        fontSize: 12,
                        cursor: 'pointer',
                      }}
                    >
                      Close Window
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={async () => {
                      await client.openPairingWindow(5)
                      await refreshCore()
                    }}
                    style={{
                      padding: '7px 14px',
                      borderRadius: 8,
                      border: 'none',
                      background: '#2563EB',
                      color: '#FFFFFF',
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    Open Pairing Window (5 min)
                  </button>
                )}
              </div>
            </div>

            <div
              style={{
                padding: 14,
                borderRadius: 12,
                border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ fontSize: 14, fontWeight: 600 }}>Device Socket Endpoints</div>
              <div style={{ fontSize: 11, opacity: 0.68 }}>
                Point Android, Wear OS, Rokid Glasses, PWA, or ESP32 at one of these addresses:
              </div>
              {(status?.addresses ?? []).map((addr) => (
                <div
                  key={addr.address}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    fontSize: 12,
                    padding: '4px 8px',
                    borderRadius: 6,
                    background: 'rgba(127,127,127,0.08)',
                  }}
                >
                  <code>{addr.wsUrl}</code>
                  <span style={{ fontSize: 10, opacity: 0.7 }}>{addr.kind}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Device Roster */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: 14, fontWeight: 600 }}>Paired &amp; Pending Devices</div>
            {devices.length === 0 && (
              <div style={{ fontSize: 12, opacity: 0.65 }}>
                No devices yet. Open a pairing window above and connect from PWA, Android, Wear OS,
                Rokid Glasses, or ESP32.
              </div>
            )}
            {devices.map((dev) => (
              <div
                key={dev.deviceId}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '10px 14px',
                  borderRadius: 10,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
                }}
              >
                <div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 13,
                      fontWeight: 600,
                    }}
                  >
                    <span>{dev.label || dev.deviceId}</span>
                    <code
                      style={{
                        fontSize: 12,
                        padding: '1px 6px',
                        borderRadius: 4,
                        background: 'rgba(37,99,235,0.14)',
                        color: '#2563EB',
                      }}
                    >
                      {dev.code}
                    </code>
                    <span
                      style={{
                        fontSize: 11,
                        color: dev.connected
                          ? '#10B981'
                          : dev.state === 'pending'
                            ? '#D97706'
                            : 'inherit',
                        opacity: dev.connected || dev.state === 'pending' ? 1 : 0.6,
                      }}
                    >
                      {dev.connected ? '● Online' : dev.state}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, opacity: 0.65, marginTop: 2 }}>
                    {dev.deviceClass ?? 'device'} · {dev.sizeClass ?? 'auto'} · id: {dev.deviceId}
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 6 }}>
                  {dev.state === 'pending' && (
                    <button
                      type="button"
                      onClick={async () => {
                        await client.approveDevice(dev.code)
                        await refreshCore()
                      }}
                      style={{
                        padding: '5px 12px',
                        borderRadius: 8,
                        border: 'none',
                        background: '#10B981',
                        color: '#FFFFFF',
                        fontSize: 12,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      Approve ({dev.code})
                    </button>
                  )}
                  {dev.paired && (
                    <button
                      type="button"
                      onClick={async () => {
                        await client.revokeDevice(dev.deviceId)
                        await refreshCore()
                      }}
                      style={{
                        padding: '5px 12px',
                        borderRadius: 8,
                        border: '1px solid rgba(239,68,68,0.4)',
                        background: 'transparent',
                        color: '#EF4444',
                        fontSize: 12,
                        cursor: 'pointer',
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 3: CATALOG & INSTALL */}
      {tab === 'catalog' && (
        <div
          style={{ display: 'flex', flexDirection: 'column', gap: 14, overflow: 'auto', flex: 1 }}
        >
          {/* Direct Local / Git Install */}
          <div
            style={{
              padding: 14,
              borderRadius: 12,
              border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 600 }}>Install or Link Mini-App</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                type="text"
                value={installSrc}
                onChange={(e) => setInstallSrc(e.target.value)}
                placeholder="Local path (e.g. /path/to/apps/spend-tracker), catalog id, or git URL"
                style={{
                  flex: 1,
                  minWidth: 260,
                  padding: '7px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 12,
                }}
              />
              <button
                type="button"
                disabled={working || !installSrc.trim()}
                onClick={() => void handleInstall(installSrc, installLink, installApprove)}
                style={{
                  padding: '7px 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: '#2563EB',
                  color: '#FFFFFF',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  opacity: working || !installSrc.trim() ? 0.55 : 1,
                }}
              >
                {working ? 'Installing…' : installLink ? 'Link Local App' : 'Install App'}
              </button>
            </div>
            <div style={{ display: 'flex', gap: 14, fontSize: 12, opacity: 0.78 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={installLink}
                  onChange={(e) => setInstallLink(e.target.checked)}
                />
                Link local checkout (for live dev)
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={installApprove}
                  onChange={(e) => setInstallApprove(e.target.checked)}
                />
                Approve requested capabilities
              </label>
            </div>
          </div>

          {/* Registry Browser */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void runSearch()
                }}
                placeholder="Search configured registries…"
                style={{
                  flex: 1,
                  padding: '7px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 12,
                }}
              />
              <button
                type="button"
                disabled={working}
                onClick={() => void runSearch()}
                style={{
                  padding: '7px 14px',
                  borderRadius: 8,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.3))',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Search
              </button>
            </div>

            {(registry?.results ?? []).map((hit) => (
              <div
                key={`${hit.registry}:${hit.id}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '10px 14px',
                  borderRadius: 10,
                  border: '1px solid var(--border-subtle, rgba(127,127,127,0.22))',
                }}
              >
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>
                    {hit.id} <span style={{ fontSize: 11, opacity: 0.6 }}>v{hit.version}</span>
                  </div>
                  <div style={{ fontSize: 12, opacity: 0.72 }}>{hit.description || 'Mini-app'}</div>
                </div>
                <button
                  type="button"
                  disabled={working || hit.installed}
                  onClick={() => void handleInstall(hit.id, false, false)}
                  style={{
                    padding: '5px 12px',
                    borderRadius: 8,
                    border: 'none',
                    background: hit.installed ? 'rgba(16,185,129,0.16)' : '#2563EB',
                    color: hit.installed ? '#10B981' : '#FFFFFF',
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: hit.installed ? 'default' : 'pointer',
                  }}
                >
                  {hit.installed ? 'Installed' : 'Install'}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
