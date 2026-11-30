/**
 * Shared JSON wire contracts between `@moumantai/dsh-companion/host-api` and
 * the DSH Web/Desktop browser client plugin (`@moumantai/dsh-companion/client`).
 *
 * Browser-safe: zero Node or Cordis runtime imports.
 */

export type ViewportSize = 'expanded' | 'compact'

export interface CompanionInterfaceAddress {
  readonly name: string
  readonly address: string
  readonly kind: 'tailscale' | 'lan' | 'loopback'
  readonly wsUrl: string
  readonly httpUrl: string
}

export interface CompanionStatus {
  readonly profile: string
  readonly dshHome: string
  readonly deviceHost: string
  readonly devicePort: number
  readonly pairingRequired: boolean
  readonly pairingWindowUntil: string | null
  readonly connectedDevices: number
  readonly installedApps: number
  readonly addresses: readonly CompanionInterfaceAddress[]
}

export interface CompanionMissingSecret {
  readonly secret: string
  readonly ref: string
}

export interface CompanionFaceMeta {
  readonly id: string
  readonly label: string
  readonly position: number
}

export interface CompanionAppSummary {
  readonly appId: string
  readonly displayName: string
  readonly description: string
  readonly icon: string
  readonly color?: string | undefined
  readonly state: string
  readonly readiness: string
  readonly missingSecrets: readonly CompanionMissingSecret[]
  readonly requestedCapabilities: readonly string[]
  readonly grantedCapabilities: readonly string[]
  readonly sourceKind: string
  readonly packageDir?: string | undefined
  readonly warm: boolean
  readonly faces: readonly CompanionFaceMeta[]
}

/** Lossless JSON projection of one protobuf `ComponentDef` (via `toJson`). */
export type JsonComponentDef = Record<string, unknown>

export interface CompanionResolvedFace {
  readonly appId: string
  readonly faceId: string
  readonly label: string
  readonly position: number
  readonly size: ViewportSize
  readonly components: readonly JsonComponentDef[]
  readonly data: Record<string, unknown>
  readonly params: Record<string, unknown>
  readonly faces: readonly CompanionFaceMeta[]
  readonly appBuild: number
}

export interface CompanionTapRequest {
  readonly appId: string
  readonly faceId: string
  readonly actionId: string
  readonly inputs?: Record<string, unknown> | undefined
}

export interface CompanionTapResponse {
  readonly status: 'ok' | 'missing_inputs' | 'busy' | 'error' | 'escalated'
  readonly error?: string | undefined
  readonly fields?: readonly string[] | undefined
  readonly jsonSchema?: string | undefined
}

export interface CompanionChatEntry {
  readonly id: string
  readonly seq: number
  readonly role: 'user' | 'assistant' | 'system'
  readonly text: string
  readonly time: number
  readonly originDeviceId?: string | undefined
  readonly status?: 'running' | 'completed' | 'failed' | 'aborted' | undefined
  readonly failureReason?: string | undefined
}

export interface CompanionChatSnapshot {
  readonly scope: string
  readonly conversationId: string
  readonly turnStatus: 'none' | 'running' | 'completed' | 'failed' | 'aborted'
  readonly messages: readonly CompanionChatEntry[]
}

export interface CompanionDeviceRecord {
  readonly deviceId: string
  readonly code: string
  readonly label?: string | undefined
  readonly state: string
  readonly paired: boolean
  readonly deviceClass?: string | undefined
  readonly sizeClass?: string | undefined
  readonly lastSeenAt?: string | undefined
  readonly connected: boolean
}

export interface CompanionRegistryHit {
  readonly id: string
  readonly version: string
  readonly description?: string | undefined
  readonly registry: string
  readonly capabilities: readonly string[]
  readonly installed: boolean
}

export interface CompanionRegistrySearchResult {
  readonly results: readonly CompanionRegistryHit[]
  readonly failures: readonly { readonly registry: string; readonly reason: string }[]
}

export interface CompanionEvent {
  readonly kind: 'catalog' | 'face' | 'chat' | 'devices' | 'pairing'
  readonly appId?: string | undefined
  readonly faceId?: string | undefined
  readonly scope?: string | undefined
  readonly at: number
}
