/**
 * Browser-side typed client for `@moumantai/dsh-companion/host-api`.
 *
 * Calls `ctx.connection.rpc.call('/api', 'moumantai/...', ...)` for unary
 * commands and subscribes to `api/moumantai/events` SSE for real-time updates
 * (falling back cleanly to a light refresh tick when SSE is unavailable).
 */
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type {
  CompanionAppSummary,
  CompanionChatSnapshot,
  CompanionDeviceRecord,
  CompanionEvent,
  CompanionRegistrySearchResult,
  CompanionResolvedFace,
  CompanionStatus,
  CompanionTapRequest,
  CompanionTapResponse,
  ViewportSize,
} from '../types.ts'

export interface CompanionAppsResponse {
  readonly home: { readonly appId: string; readonly label: string; readonly icon: string }
  readonly apps: readonly CompanionAppSummary[]
}

export interface CompanionDevicesResponse {
  readonly pairingRequired: boolean
  readonly pairingWindowUntil: string | null
  readonly devices: readonly CompanionDeviceRecord[]
}

export class CompanionClient {
  private readonly listeners = new Set<(event: CompanionEvent) => void>()
  private es: EventSource | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly rpc: ClientConnectionRpc) {}

  private async call<T>(endpoint: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> {
    const response = await fetch('api/moumantai/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) {
      throw new Error(`HTTP ${String(response.status)} calling ${endpoint}`)
    }
    const res = (await response.json()) as
      | { ok: true; value: T }
      | { ok: false; error: { code?: string; message?: string } }
    if (!res.ok) {
      throw new Error(res.error.message || res.error.code || `RPC failed: ${endpoint}`)
    }
    return res.value
  }

  status(signal?: AbortSignal): Promise<CompanionStatus> {
    return this.call<CompanionStatus>('moumantai/status', {}, signal)
  }

  listApps(signal?: AbortSignal): Promise<CompanionAppsResponse> {
    return this.call<CompanionAppsResponse>('moumantai/apps/list', {}, signal)
  }

  getFace(
    appId: string,
    faceId: string | undefined,
    size: ViewportSize,
    signal?: AbortSignal,
  ): Promise<CompanionResolvedFace> {
    return this.call<CompanionResolvedFace>(
      'moumantai/apps/face',
      { appId, ...(faceId ? { faceId } : {}), size },
      signal,
    )
  }

  tap(req: CompanionTapRequest, signal?: AbortSignal): Promise<CompanionTapResponse> {
    return this.call<CompanionTapResponse>('moumantai/apps/tap', req, signal)
  }

  chatSnapshot(appId: string, signal?: AbortSignal): Promise<CompanionChatSnapshot> {
    return this.call<CompanionChatSnapshot>('moumantai/apps/chat/snapshot', { appId }, signal)
  }

  chatSend(appId: string, text: string, signal?: AbortSignal): Promise<{ accepted: boolean }> {
    return this.call<{ accepted: boolean }>('moumantai/apps/chat/send', { appId, text }, signal)
  }

  chatReset(appId: string, signal?: AbortSignal): Promise<CompanionChatSnapshot> {
    return this.call<CompanionChatSnapshot>('moumantai/apps/chat/reset', { appId }, signal)
  }

  installApp(
    src: string,
    options: { link?: boolean; approve?: boolean } = {},
  ): Promise<{ appId: string; warnings: string[] }> {
    return this.call('moumantai/apps/install', { src, ...options })
  }

  updateApp(appId: string): Promise<{ appId: string; warnings: string[] }> {
    return this.call('moumantai/apps/update', { appId })
  }

  removeApp(appId: string, keepData = false): Promise<{ removed: boolean }> {
    return this.call('moumantai/apps/remove', { appId, keepData })
  }

  approveApp(appId: string): Promise<{ appId: string; state: string }> {
    return this.call('moumantai/apps/approve', { appId })
  }

  setSecret(appId: string, secret: string, value: string): Promise<{ state: string }> {
    return this.call('moumantai/apps/set-secret', { appId, secret, value })
  }

  searchRegistry(query: string): Promise<CompanionRegistrySearchResult> {
    return this.call<CompanionRegistrySearchResult>('moumantai/registry/search', { query })
  }

  listDevices(signal?: AbortSignal): Promise<CompanionDevicesResponse> {
    return this.call<CompanionDevicesResponse>('moumantai/devices/list', {}, signal)
  }

  openPairingWindow(minutes = 5): Promise<{ pairingWindowUntil: string | null }> {
    return this.call('moumantai/devices/pair', { minutes })
  }

  closePairingWindow(): Promise<{ pairingWindowUntil: string | null }> {
    return this.call('moumantai/devices/pair', { close: true })
  }

  approveDevice(idOrCode: string, label?: string): Promise<{ deviceId: string; code: string }> {
    return this.call('moumantai/devices/approve', { idOrCode, ...(label ? { label } : {}) })
  }

  revokeDevice(idOrCode: string): Promise<{ deviceId: string }> {
    return this.call('moumantai/devices/revoke', { idOrCode })
  }

  subscribe(listener: (event: CompanionEvent) => void): () => void {
    this.listeners.add(listener)
    if (this.listeners.size === 1) this.connectSse()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.disconnectSse()
    }
  }

  dispose(): void {
    this.listeners.clear()
    this.disconnectSse()
  }

  private connectSse(): void {
    if (typeof EventSource === 'undefined' || this.es !== undefined) return
    try {
      const es = new EventSource('api/moumantai/events')
      this.es = es
      es.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(msg.data as string) as CompanionEvent
          for (const listener of this.listeners) listener(parsed)
        } catch {
          /* ignore malformed frames */
        }
      }
      es.onerror = () => {
        this.disconnectSse()
        if (this.listeners.size > 0) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined
            if (this.listeners.size > 0) this.connectSse()
          }, 3000)
        }
      }
    } catch {
      /* EventSource unavailable in non-HTTP shell */
    }
  }

  private disconnectSse(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.es !== undefined) {
      this.es.close()
      this.es = undefined
    }
  }
}
