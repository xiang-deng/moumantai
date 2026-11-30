/**
 * Plugins page bundle configuration view (`plugins.bundle.config` keyed by
 * `@moumantai/dsh-companion`). Shows live companion host status, detected LAN
 * / Tailscale URLs, and a 1-click button to open the Mini-Apps Hub panel.
 */
import React, { useEffect, useState } from 'react'
import type { CompanionStatus } from '../types.ts'
import type { CompanionClient } from './api.ts'

export interface BundleConfigInjected {
  readonly client: CompanionClient
  readonly openMiniAppsPanel: () => void
}

export function BundleConfigView({
  client,
  openMiniAppsPanel,
}: BundleConfigInjected): React.ReactElement {
  const [status, setStatus] = useState<CompanionStatus | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void client
      .status()
      .then(setStatus)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
  }, [client])

  if (error) {
    return <div style={{ padding: 12, color: '#EF4444', fontSize: 13 }}>{error}</div>
  }
  if (!status) {
    return <div style={{ padding: 12, fontSize: 13, opacity: 0.65 }}>Loading Moumantai status…</div>
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: 14,
        borderRadius: 10,
        border: '1px solid var(--border-subtle, rgba(127,127,127,0.25))',
      }}
    >
      <div
        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}
      >
        <div>
          <div style={{ fontSize: 14, fontWeight: 600 }}>Moumantai Mini-Apps Companion</div>
          <div style={{ fontSize: 12, opacity: 0.7, marginTop: 2 }}>
            {status.installedApps} installed app(s) · {status.connectedDevices} connected device(s)
            · Device listener on {status.deviceHost}:{status.devicePort}
          </div>
        </div>
        <button
          type="button"
          onClick={openMiniAppsPanel}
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
          Open Mini-Apps Hub
        </button>
      </div>
      <div style={{ fontSize: 12, opacity: 0.78 }}>
        <strong>Reachable device endpoints:</strong>{' '}
        {status.addresses.map((a) => `${a.wsUrl} (${a.kind})`).join(' · ')}
      </div>
    </div>
  )
}
