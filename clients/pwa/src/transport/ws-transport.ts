/**
 * WebSocket client transport (PWA).
 *
 * Same wire format as the Android client: protobuf-es binary,
 * `moumantai.v1.proto` subprotocol, audio frames with a 1-byte type prefix.
 *
 * Default URL: `wss://${window.location.host}` (co-served via Tailscale Serve).
 * Override via `localStorage.moumantai.serverUrl` or `VITE_WS_URL`.
 * Device class: `PHONE`.
 */

import {
  create,
  fromBinary,
  toBinary,
  type JsonObject,
  type MessageInitShape,
} from '@bufbuild/protobuf'
import {
  AudioFormat,
  BinaryFrameType,
  type AppListMsg,
  type ChatHistoryMsg,
  ClientHelloSchema,
  type ClientMessage,
  ClientMessageSchema,
  DeviceClass,
  DeviceProfileSchema,
  DeviceShape,
  type FaceListMsg,
  type FaceUpdateMsg,
  ChatInputSchema,
  ChatKind,
  CloseCode,
  FetchOlderMsgSchema,
  type NavigateMsg,
  ResetConversationMsgSchema,
  type ServerHello,
  type ServerMessage,
  ServerMessageSchema,
  InvokeActionMsgSchema,
  TTSRequestSchema,
  ViewingMsgSchema,
  type VoiceState,
  type ErrorMessage,
  type UiActionEscalated,
  type DraftStateChanged,
  type DraftActionResult,
  type ChatTodosUpdate,
  type ProjectionSnapshot,
  type ProjectionDelta,
  type UiActionResult,
  ProjectionSnapshotRequestSchema,
  PreviewOptInRequestSchema,
  DraftReloadRequestSchema,
  DraftPromoteRequestSchema,
  DraftDiscardRequestSchema,
  DraftTurnCancelRequestSchema,
} from '@moumantai/protocol/generated/moumantai/v1'
import {
  audioChunkHeader,
  decodeAudioHeader,
  encodeAudioFrame,
  parseBinaryFrame,
} from '@moumantai/protocol'

const WS_SUBPROTOCOL = 'moumantai.v1.proto'
const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30000
// Pairing retry: fixed interval (not backoff) so approval feels near-instant,
// but only while visible and within a bounded burst — prevents a forgotten
// device from polling forever and draining battery.
const PAIRING_RETRY_MS = 4000
const PAIRING_BURST_MS = 120_000 // ~2 min burst, then require explicit retry
const DEVICE_ID_STORAGE_KEY = 'moumantai.deviceId'
const SERVER_URL_STORAGE_KEY = 'moumantai.serverUrl'

/**
 * Resolve the WebSocket URL. Three sources, in priority order:
 *
 *   1. `localStorage.moumantai.serverUrl` — user override set via Settings.
 *      The escape hatch for unusual deployments. Always wins.
 *   2. `VITE_WS_URL` — build-time env var. The committed `.env.development`
 *      file sets this to `ws://localhost:3000` so dev "just works"; production
 *      builds omit it.
 *   3. Same-origin (`wss://<host>` or `ws://<host>`). The intended production
 *      shape: PWA + server co-served by Tailscale Serve or the server's own
 *      static handler.
 *
 * No localhost detection, no port heuristics. If none of the above produces
 * a working URL the connection fails; the UI surfaces the error and the user
 * fixes it via Settings.
 */
export function resolveDefaultServerUrl(): string {
  try {
    const stored = localStorage.getItem(SERVER_URL_STORAGE_KEY)
    if (stored) return stored
  } catch {
    // localStorage may be unavailable; fall through.
  }
  const envUrl = import.meta.env.VITE_WS_URL
  if (envUrl) return envUrl

  if (typeof window !== 'undefined') {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${window.location.host}`
  }
  return ''
}

function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY)
    if (existing && existing.length > 0) return existing
    const fresh = crypto.randomUUID()
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, fresh)
    return fresh
  } catch {
    return crypto.randomUUID()
  }
}

export type SendDroppedKind = 'invokeAction' | 'chatInput' | 'other'

/**
 * How many offline chat sends to hold. Android's on-disk queue keeps 20
 * (`OfflineQueue.MAX_ITEMS`); this one is in memory, so it also dies with the
 * tab — deliberately matching the ESP32 panel, whose queue is a RAM ring that
 * does not survive a reboot either.
 */
const OFFLINE_CHAT_MAX = 20

/**
 * The `error` of the `DraftActionResult` this client makes up when the host
 * never answered — distinct from a refusal the host actually sent.
 */
export const DRAFT_ACTION_TIMEOUT = 'timeout'

export type AudioFormatLabel = 'pcm16'

interface DeviceProfileInput {
  width: number
  height: number
}

const AUDIO_FORMAT_TO_PROTO: Record<AudioFormatLabel, AudioFormat> = {
  pcm16: AudioFormat.PCM16,
}

export class WebSocketTransport {
  private ws: WebSocket | null = null
  private serverUrl: string
  private chatHistoryCallbacks = new Set<(msg: ChatHistoryMsg) => void>()
  private voiceStateCallbacks = new Set<(msg: VoiceState) => void>()
  private appListCallbacks = new Set<(msg: AppListMsg) => void>()
  private faceListCallbacks = new Set<(msg: FaceListMsg) => void>()
  private faceUpdateCallbacks = new Set<(msg: FaceUpdateMsg) => void>()
  private navigateCallbacks = new Set<(msg: NavigateMsg) => void>()
  private helloOkCallbacks = new Set<(msg: ServerHello) => void>()
  private errorCallbacks = new Set<(msg: ErrorMessage) => void>()
  private uiActionEscalatedCallbacks = new Set<(msg: UiActionEscalated) => void>()
  private uiActionResultCallbacks = new Set<(msg: UiActionResult) => void>()
  private projectionSnapshotCallbacks = new Set<(msg: ProjectionSnapshot) => void>()
  private projectionDeltaCallbacks = new Set<(msg: ProjectionDelta) => void>()
  private draftStateChangedCallbacks = new Set<(msg: DraftStateChanged) => void>()
  private chatTodosUpdateCallbacks = new Set<(msg: ChatTodosUpdate) => void>()
  private sendDroppedCallbacks = new Set<(kind: SendDroppedKind) => void>()
  /** Chat sends made while the socket was down, oldest first. */
  private offlineChat: MessageInitShape<typeof ClientMessageSchema>[] = []
  /**
   * Each scope's current conversation, from its latest chat snapshot. Held
   * here, beside the queue it stamps, because only a queued send claims one.
   */
  private conversationIdByScope = new Map<string, string>()
  private closeCallbacks = new Set<() => void>()
  private pairingRequiredCallbacks = new Set<(code: string) => void>()
  private audioChunkCallbacks = new Set<
    (data: ArrayBuffer, sampleRate: number, final: boolean) => void
  >()
  /** The one outstanding draft request's resolver, per draft (see `sendDraftAction`). */
  private draftActionPending = new Map<string, (r: DraftActionResult) => void>()
  /** The last draft request queued per draft; the next one waits for it. */
  private draftActionTail = new Map<string, Promise<DraftActionResult>>()
  private sessionId: string | null = null
  private readonly deviceId: string = getOrCreateDeviceId()
  private lastProfile: DeviceProfileInput | null = null
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private intentionalClose = false
  // True between PAIRING_REQUIRED close and next successful hello.
  private pairingPending = false
  // Wallclock deadline for the active pairing-poll burst; 0 = none running.
  private pairingBurstDeadline = 0
  private pairingExhaustedCallbacks = new Set<() => void>()
  private visibilityHandler: (() => void) | null = null

  /** Short pairing code shown on screen — last 4 hex of the deviceId, uppercased.
   * Mirrors the server's `deviceCode()` so the operator can match it 1:1. */
  get pairingCode(): string {
    return this.deviceId.slice(-4).toUpperCase()
  }

  /**
   * An explicitly-passed URL wins for the life of the transport. Without this
   * `connect()`'s re-resolve silently overwrote it with the same-origin
   * default, so the constructor argument only ever held until the first
   * connect. The app passes nothing and relies on the re-resolve.
   */
  private readonly explicitUrl: string | null

  constructor(serverUrl?: string) {
    this.explicitUrl = serverUrl ?? null
    this.serverUrl = serverUrl ?? resolveDefaultServerUrl()
  }

  connect(profile: DeviceProfileInput): void {
    this.lastProfile = profile
    this.intentionalClose = false
    this.reconnectAttempt = 0
    // Resume pairing poll on foreground return (paused while hidden to save battery).
    if (this.visibilityHandler == null && typeof document !== 'undefined') {
      this.visibilityHandler = () => {
        if (
          document.visibilityState === 'visible' &&
          this.pairingPending &&
          !this.intentionalClose
        ) {
          this.retryPairing()
        }
      }
      document.addEventListener('visibilitychange', this.visibilityHandler)
    }
    // Re-resolve in case serverUrl changed in Settings since construction.
    if (this.explicitUrl === null) {
      this.serverUrl = resolveDefaultServerUrl() || this.serverUrl
    }
    this.openSocket()
  }

  /** Explicit "try pairing again" — resets the burst and reconnects immediately.
   * Used by the pairing banner's Retry button and on return-to-foreground. */
  retryPairing(): void {
    if (this.intentionalClose) return
    this.pairingBurstDeadline = Date.now() + PAIRING_BURST_MS
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (!this.ws) this.openSocket()
  }

  disconnect(): void {
    this.intentionalClose = true
    if (this.visibilityHandler != null && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
      this.visibilityHandler = null
    }
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      this.ws.onopen = null
      this.ws.onmessage = null
      this.ws.onclose = null
      this.ws.onerror = null
      this.ws.close()
      this.ws = null
    }
    this.sessionId = null
  }

  /**
   * Send a chat input. Optional `imageData`/`imageMimeType` attach an image.
   * `kind` defaults to `'chat'`; pass `'dev'` to route to the edit-agent thread.
   */
  sendChatInput(
    scope: string,
    text: string,
    clientMsgId?: string,
    imageData?: Uint8Array,
    imageMimeType?: string,
    kind?: 'chat' | 'dev',
  ): void {
    const value = create(ChatInputSchema, {
      scope,
      text,
      ...(clientMsgId ? { clientMsgId } : {}),
      ...(imageData ? { imageData } : {}),
      ...(imageMimeType ? { imageMimeType } : {}),
      ...(kind === 'dev' ? { kind: ChatKind.DEV } : {}),
    })
    this.sendClientMessage({ payload: { case: 'chatInput', value } })
  }

  /** Drop what is held for a scope that is gone for good — an ended draft's edit scope. */
  forgetScope(scope: string): void {
    this.conversationIdByScope.delete(scope)
  }

  /** Ask for the page before `beforeSeq`. `false` when the socket was down and nothing was sent. */
  sendFetchOlder(scope: string, beforeSeq: bigint, limit: number = 50): boolean {
    const value = create(FetchOlderMsgSchema, { scope, beforeSeq, limit })
    return this.sendClientMessage({ payload: { case: 'fetchOlder', value } })
  }

  /**
   * Declare what this device is showing.
   *
   * `faceId` + `params` are what let the server scope a face resolution to one
   * device (T5.5); a client that only tracks scopes may omit both, and the
   * server treats that as "the whole scope".
   */
  sendViewing(scope: string, faceId?: string, params?: Record<string, unknown>): void {
    const value = create(ViewingMsgSchema, {
      scope,
      ...(faceId ? { faceId } : {}),
      // A Struct field is a `JsonObject`; the caller's params come out of
      // Struct-shaped face data, so this narrows rather than converts.
      ...(params && Object.keys(params).length > 0 ? { params: params as JsonObject } : {}),
    })
    this.sendClientMessage({ payload: { case: 'viewing', value } })
  }

  /** Reset one conversation. A draft's dev thread is reset by its own `edit:<draftId>` scope. */
  sendResetConversation(scope: string): void {
    const value = create(ResetConversationMsgSchema, { scope })
    this.sendClientMessage({ payload: { case: 'resetConversation', value } })
  }

  /**
   * Send one tap.
   *
   * `inputs` rides as a `google.protobuf.Struct` (T5.5) — protobuf-es models
   * one as a plain JSON object, so there is no JSON-in-bytes hop any more.
   * `appId` and `appBuild` are the two halves of what the user was looking at:
   * which app, and which build of it (from the last `FaceUpdateMsg.stamp`).
   * A build of `0` means this client has not rendered a stamped face for that
   * app, and the field is left off rather than sent as zero — absent is "no
   * claim", which the host can tell apart from a claim that happens to be 0.
   */
  sendInvokeAction(
    actionId: string,
    inputs: Record<string, unknown> | undefined,
    sourceFaceId: string,
    clientCommandId: string,
    askAgent?: boolean,
    appBuild = 0,
    appId = '',
  ): void {
    const value = create(InvokeActionMsgSchema, {
      faceId: sourceFaceId,
      actionId,
      clientCommandId,
      // Both halves of what the user was looking at. `app_id` stops the host
      // having to infer the app from a view scope that another actor can move
      // while this tap is in flight; `app_build` is omitted rather than sent
      // as 0, because absent means "no claim" and 0 no longer means anything.
      appId,
      ...(appBuild > 0 ? { appBuild: BigInt(appBuild) } : {}),
      ...(inputs && Object.keys(inputs).length > 0 ? { inputs: inputs as JsonObject } : {}),
      ...(askAgent ? { ask: true } : {}),
    })
    this.sendClientMessage({ payload: { case: 'invokeAction', value } })
  }

  sendProjectionSnapshotRequest(scope: string, kind = 2): void {
    const value = create(ProjectionSnapshotRequestSchema, {
      resource: { kind, scope },
    })
    this.sendClientMessage({ payload: { case: 'projectionSnapshotRequest', value } })
  }

  sendAudioInput(
    data: ArrayBuffer,
    format: AudioFormatLabel,
    sampleRate: number,
    final: boolean,
    scope: string,
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const frame = encodeAudioFrame(
      audioChunkHeader({ scope, format: AUDIO_FORMAT_TO_PROTO[format], sampleRate, final }),
      new Uint8Array(data),
    )
    this.ws.send(frame)
  }

  sendTTSRequest(text: string): void {
    const value = create(TTSRequestSchema, { text })
    this.sendClientMessage({ payload: { case: 'ttsRequest', value } })
  }

  /**
   * One draft request, answered by the `DraftActionResult` for its draft.
   *
   * The result names only the draft, so two requests outstanding on one draft
   * cannot be told apart: the first answer would settle the second request's
   * promise and strand the first's. A request is therefore sent only once the
   * one before it on the same draft has settled (answered or timed out). Every
   * draft request goes through here — the chips, Stop, the Live toggle, the
   * opt-in renewal on announcement.
   */
  private sendDraftAction(
    draftId: string,
    payload: MessageInitShape<typeof ClientMessageSchema>['payload'],
  ): Promise<DraftActionResult> {
    const before = this.draftActionTail.get(draftId)
    const request = () => this.requestDraftAction(draftId, payload)
    const result = before ? before.then(request) : request()
    this.draftActionTail.set(draftId, result)
    void result.then(() => {
      if (this.draftActionTail.get(draftId) === result) this.draftActionTail.delete(draftId)
    })
    return result
  }

  private requestDraftAction(
    draftId: string,
    payload: MessageInitShape<typeof ClientMessageSchema>['payload'],
  ): Promise<DraftActionResult> {
    return new Promise<DraftActionResult>((resolve) => {
      const timer = setTimeout(() => {
        this.draftActionPending.delete(draftId)
        resolve({
          $typeName: 'moumantai.v1.DraftActionResult',
          draftId,
          ok: false,
          error: DRAFT_ACTION_TIMEOUT,
        })
      }, 15000)
      this.draftActionPending.set(draftId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      this.sendClientMessage({ payload })
    })
  }

  sendPreviewOptIn(draftId: string, optIn: boolean): Promise<DraftActionResult> {
    const value = create(PreviewOptInRequestSchema, { draftId, optIn })
    return this.sendDraftAction(draftId, { case: 'previewOptIn', value })
  }

  sendDraftReload(draftId: string): Promise<DraftActionResult> {
    const value = create(DraftReloadRequestSchema, { draftId })
    return this.sendDraftAction(draftId, { case: 'draftReload', value })
  }

  sendDraftPromote(draftId: string): Promise<DraftActionResult> {
    const value = create(DraftPromoteRequestSchema, { draftId })
    return this.sendDraftAction(draftId, { case: 'draftPromote', value })
  }

  sendDraftDiscard(draftId: string): Promise<DraftActionResult> {
    const value = create(DraftDiscardRequestSchema, { draftId })
    return this.sendDraftAction(draftId, { case: 'draftDiscard', value })
  }

  sendDraftTurnCancel(draftId: string): Promise<DraftActionResult> {
    const value = create(DraftTurnCancelRequestSchema, { draftId })
    return this.sendDraftAction(draftId, { case: 'draftTurnCancel', value })
  }

  onChatHistory(callback: (msg: ChatHistoryMsg) => void): () => void {
    this.chatHistoryCallbacks.add(callback)
    return () => {
      this.chatHistoryCallbacks.delete(callback)
    }
  }
  onVoiceState(callback: (msg: VoiceState) => void): () => void {
    this.voiceStateCallbacks.add(callback)
    return () => {
      this.voiceStateCallbacks.delete(callback)
    }
  }
  onAudioChunk(
    callback: (data: ArrayBuffer, sampleRate: number, final: boolean) => void,
  ): () => void {
    this.audioChunkCallbacks.add(callback)
    return () => {
      this.audioChunkCallbacks.delete(callback)
    }
  }
  onAppList(callback: (msg: AppListMsg) => void): () => void {
    this.appListCallbacks.add(callback)
    return () => {
      this.appListCallbacks.delete(callback)
    }
  }
  onFaceList(callback: (msg: FaceListMsg) => void): () => void {
    this.faceListCallbacks.add(callback)
    return () => {
      this.faceListCallbacks.delete(callback)
    }
  }
  onFaceUpdate(callback: (msg: FaceUpdateMsg) => void): () => void {
    this.faceUpdateCallbacks.add(callback)
    return () => {
      this.faceUpdateCallbacks.delete(callback)
    }
  }
  onNavigate(callback: (msg: NavigateMsg) => void): () => void {
    this.navigateCallbacks.add(callback)
    return () => {
      this.navigateCallbacks.delete(callback)
    }
  }
  onHelloOk(callback: (msg: ServerHello) => void): () => void {
    this.helloOkCallbacks.add(callback)
    return () => {
      this.helloOkCallbacks.delete(callback)
    }
  }
  onError(callback: (msg: ErrorMessage) => void): () => void {
    this.errorCallbacks.add(callback)
    return () => {
      this.errorCallbacks.delete(callback)
    }
  }
  onUiActionEscalated(callback: (msg: UiActionEscalated) => void): () => void {
    this.uiActionEscalatedCallbacks.add(callback)
    return () => {
      this.uiActionEscalatedCallbacks.delete(callback)
    }
  }
  onUiActionResult(callback: (msg: UiActionResult) => void): () => void {
    this.uiActionResultCallbacks.add(callback)
    return () => {
      this.uiActionResultCallbacks.delete(callback)
    }
  }
  onProjectionSnapshot(callback: (msg: ProjectionSnapshot) => void): () => void {
    this.projectionSnapshotCallbacks.add(callback)
    return () => {
      this.projectionSnapshotCallbacks.delete(callback)
    }
  }
  onProjectionDelta(callback: (msg: ProjectionDelta) => void): () => void {
    this.projectionDeltaCallbacks.add(callback)
    return () => {
      this.projectionDeltaCallbacks.delete(callback)
    }
  }
  onDraftStateChanged(callback: (msg: DraftStateChanged) => void): () => void {
    this.draftStateChangedCallbacks.add(callback)
    return () => {
      this.draftStateChangedCallbacks.delete(callback)
    }
  }
  onChatTodosUpdate(callback: (msg: ChatTodosUpdate) => void): () => void {
    this.chatTodosUpdateCallbacks.add(callback)
    return () => {
      this.chatTodosUpdateCallbacks.delete(callback)
    }
  }
  onSendDropped(callback: (kind: SendDroppedKind) => void): () => void {
    this.sendDroppedCallbacks.add(callback)
    return () => {
      this.sendDroppedCallbacks.delete(callback)
    }
  }

  /**
   * Fires every time the underlying WebSocket closes — clean shutdown,
   * server-side reject, network drop. Useful for surfacing disconnect state
   * to the UI; reconnect attempts happen automatically in the background.
   */
  onClose(callback: () => void): () => void {
    this.closeCallbacks.add(callback)
    return () => {
      this.closeCallbacks.delete(callback)
    }
  }

  /**
   * Fired when the server rejects this device with `PAIRING_REQUIRED` (4008).
   * The callback receives the short pairing code to display. The transport keeps
   * retrying on a short interval; a subsequent `onHelloOk` means approval landed.
   */
  onPairingRequired(callback: (code: string) => void): () => void {
    this.pairingRequiredCallbacks.add(callback)
    return () => {
      this.pairingRequiredCallbacks.delete(callback)
    }
  }

  /**
   * Fired when the foreground polling burst elapses without approval — the UI
   * should stop implying "connecting…" and offer an explicit Retry (which calls
   * `retryPairing()`). Polling also auto-resumes if the page returns to front.
   */
  onPairingExhausted(callback: () => void): () => void {
    this.pairingExhaustedCallbacks.add(callback)
    return () => {
      this.pairingExhaustedCallbacks.delete(callback)
    }
  }

  getSessionId(): string | null {
    return this.sessionId
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private openSocket(): void {
    if (this.ws) {
      this.ws.onclose = null
      this.ws.close()
      this.ws = null
    }

    // Validate URL scheme before construction: `new WebSocket(badUrl)` throws
    // synchronously and bubbles to React's error overlay, blocking Settings.
    if (!/^wss?:\/\//i.test(this.serverUrl)) {
      console.warn(
        `[ws-transport] Invalid server URL "${this.serverUrl}" — must start with ws:// or wss://. ` +
          `Open Settings to fix.`,
      )
      this.intentionalClose = true // suppress reconnect loop
      for (const cb of this.closeCallbacks) cb()
      return
    }

    let ws: WebSocket
    try {
      ws = new WebSocket(this.serverUrl, [WS_SUBPROTOCOL])
    } catch (err) {
      console.warn('[ws-transport] WebSocket construction failed:', err)
      this.intentionalClose = true
      for (const cb of this.closeCallbacks) cb()
      return
    }
    this.ws = ws
    ws.binaryType = 'arraybuffer'

    ws.onopen = () => {
      this.reconnectAttempt = 0
      this.sendClientHello()
    }

    ws.onmessage = (event: MessageEvent) => {
      if (event.data instanceof ArrayBuffer) {
        this.handleBinaryFrame(event.data)
      }
    }

    ws.onclose = (event) => {
      this.ws = null
      // PAIRING_REQUIRED (4008): not a fault — start/continue polling.
      // Any other close → normal disconnect path.
      const nowPairing = event.code === CloseCode.PAIRING_REQUIRED
      // Start a fresh burst on the first 4008 of a pending streak.
      if (nowPairing && !this.pairingPending)
        this.pairingBurstDeadline = Date.now() + PAIRING_BURST_MS
      this.pairingPending = nowPairing
      if (this.pairingPending) {
        for (const cb of this.pairingRequiredCallbacks) cb(this.pairingCode)
      } else {
        for (const cb of this.closeCallbacks) cb()
      }
      if (!this.intentionalClose) this.scheduleReconnect()
    }

    ws.onerror = () => {
      // onclose fires after onerror; reconnect logic lives there.
    }
  }

  private sendClientHello(): void {
    const profile = this.lastProfile ?? { width: 390, height: 844 }
    const init: MessageInitShape<typeof ClientHelloSchema> = {
      deviceClass: DeviceClass.PHONE,
      deviceProfile: create(DeviceProfileSchema, {
        width: profile.width,
        height: profile.height,
        shape: DeviceShape.RECT,
      }),
      deviceId: this.deviceId,
    }
    const hello = create(ClientHelloSchema, init)
    this.sendClientMessage({ payload: { case: 'hello', value: hello } })
  }

  private dispatchMessage(msg: ServerMessage): void {
    const variant = msg.payload
    if (variant.case === undefined) return

    switch (variant.case) {
      case 'helloOk':
        this.handleHelloOk(variant.value)
        return
      case 'chat':
      case 'chatWindow':
      case 'chatUpdate':
        return
      case 'projectionSnapshot':
        if (variant.value.payload.case === 'chat') {
          this.conversationIdByScope.set(
            variant.value.resource?.scope || 'home',
            variant.value.payload.value.conversationId,
          )
        }
        for (const cb of this.projectionSnapshotCallbacks) cb(variant.value)
        return
      case 'projectionDelta':
        for (const cb of this.projectionDeltaCallbacks) cb(variant.value)
        return
      case 'uiActionResult':
        for (const cb of this.uiActionResultCallbacks) cb(variant.value)
        return
      case 'chatHistory':
        for (const cb of this.chatHistoryCallbacks) cb(variant.value)
        return
      case 'voiceState':
        for (const cb of this.voiceStateCallbacks) cb(variant.value)
        return
      case 'appList':
        for (const cb of this.appListCallbacks) cb(variant.value)
        return
      case 'faceList':
        for (const cb of this.faceListCallbacks) cb(variant.value)
        return
      case 'faceUpdate':
        for (const cb of this.faceUpdateCallbacks) cb(variant.value)
        return
      case 'navigate':
        for (const cb of this.navigateCallbacks) cb(variant.value)
        return
      case 'error':
        for (const cb of this.errorCallbacks) cb(variant.value)
        return
      case 'uiActionEscalated':
        for (const cb of this.uiActionEscalatedCallbacks) cb(variant.value)
        return
      case 'draftStateChanged':
        for (const cb of this.draftStateChangedCallbacks) cb(variant.value)
        return
      case 'draftActionResult': {
        const resolver = this.draftActionPending.get(variant.value.draftId)
        if (resolver) {
          this.draftActionPending.delete(variant.value.draftId)
          resolver(variant.value)
        }
        return
      }
      case 'chatTodosUpdate':
        for (const cb of this.chatTodosUpdateCallbacks) cb(variant.value)
        return
      default:
        console.warn('Unknown ServerMessage payload variant:', variant.case)
        return
    }
  }

  private handleHelloOk(msg: ServerHello): void {
    this.sessionId = msg.sessionId || null
    this.pairingPending = false
    this.pairingBurstDeadline = 0
    this.flushOfflineChat()
    for (const cb of this.helloOkCallbacks) cb(msg)
  }

  private handleBinaryFrame(data: ArrayBuffer): void {
    if (data.byteLength === 0) return

    const firstByte = new Uint8Array(data, 0, 1)[0]
    if (firstByte === BinaryFrameType.AUDIO) {
      this.handleAudioFrame(data)
      return
    }
    if (firstByte === BinaryFrameType.IMAGE) return

    let decoded: ServerMessage
    try {
      decoded = fromBinary(ServerMessageSchema, new Uint8Array(data))
    } catch (err) {
      // An undecodable frame means the client and host disagree about the
      // schema — a stale PWA against a newer host, or a corrupted frame.
      // Dropping it in silence made that look like a host that had simply gone
      // quiet, with nothing in the console to say otherwise.
      console.warn(
        `[ws-transport] dropped an undecodable ${data.byteLength}-byte frame ` +
          `(first byte 0x${firstByte?.toString(16) ?? '??'}):`,
        err,
      )
      return
    }
    this.dispatchMessage(decoded)
  }

  private handleAudioFrame(data: ArrayBuffer): void {
    const parsed = parseBinaryFrame(new Uint8Array(data))
    if (!parsed) return

    let header
    try {
      header = decodeAudioHeader(parsed.headerBytes)
    } catch {
      return
    }

    const payload = parsed.payload.slice().buffer
    for (const cb of this.audioChunkCallbacks) {
      cb(payload, header.sampleRate, header.final)
    }
  }

  /**
   * Hold a chat send until the socket is back.
   *
   * The replay reuses the ORIGINAL `clientMsgId`, which is what makes it a
   * retry rather than a second message: the host keys its idempotency receipt
   * on that id and answers a duplicate with the current chat window instead of
   * opening another turn. A send that arrives without one gets an id here —
   * without a key, a replay would double the user's message in the log.
   *
   * It also claims the conversation the scope was on when the message was
   * typed (`originConversationId`), so a host whose conversation has since
   * moved on refuses the replay instead of answering it out of context. No
   * snapshot yet, or an empty id, is no claim.
   */
  private enqueueOfflineChat(init: MessageInitShape<typeof ClientMessageSchema>): void {
    const value = init.payload?.value as
      | { scope?: string; clientMsgId?: string; originConversationId?: string }
      | undefined
    if (value && !value.clientMsgId) value.clientMsgId = crypto.randomUUID()
    const conversationId = this.conversationIdByScope.get(value?.scope ?? '')
    if (value && conversationId) value.originConversationId = conversationId
    if (this.offlineChat.length >= OFFLINE_CHAT_MAX) this.offlineChat.shift()
    this.offlineChat.push(init)
  }

  /**
   * Replay what was typed while offline, oldest first.
   *
   * Runs on `helloOk` rather than on `onopen`: the socket is open before the
   * server has accepted the hello, and a message sent in that window is
   * answered with a protocol error rather than a turn. The buffer is taken
   * and cleared up front, so a socket that drops mid-replay re-enqueues the
   * remainder through the normal path instead of looping on it.
   */
  private flushOfflineChat(): void {
    if (this.offlineChat.length === 0) return
    const pending = this.offlineChat
    this.offlineChat = []
    for (const init of pending) this.sendClientMessage(init)
  }

  /** Send one message; `false` when the socket was down and it was dropped (or queued). */
  private sendClientMessage(init: MessageInitShape<typeof ClientMessageSchema>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      const kase = init.payload?.case
      const kind: SendDroppedKind = kase === 'invokeAction' || kase === 'chatInput' ? kase : 'other'
      // Chat is the one kind worth replaying, and the one every other client
      // queues — Android and Wear persist it, and even the ESP32 panel keeps a
      // RAM ring for chat text. A tap is not queued: its `appBuild` claim is
      // stale by the time the socket returns, and the user has usually moved
      // on. A `viewing` announcement is not queued either — replaying it would
      // assert a past screen as the current one, and the reconnect path sends
      // a fresh one anyway. Both of those say so honestly in their toast.
      if (kase === 'chatInput') this.enqueueOfflineChat(init)
      for (const cb of this.sendDroppedCallbacks) cb(kind)
      return false
    }
    const msg = create(ClientMessageSchema, init)
    const bytes = toBinary(ClientMessageSchema, msg)
    this.ws.send(bytes)
    return true
  }

  private scheduleReconnect(): void {
    if (this.intentionalClose || !this.lastProfile) return

    if (this.pairingPending) {
      // Pause while hidden (battery); visibilitychange resumes on foreground return.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      // Burst elapsed → show "Retry" instead of auto-polling.
      if (Date.now() > this.pairingBurstDeadline) {
        for (const cb of this.pairingExhaustedCallbacks) cb()
        return
      }
    }

    // Pending approval: fixed interval (no backoff growth) for prompt pickup.
    const delay = this.pairingPending
      ? PAIRING_RETRY_MS
      : Math.min(RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempt), RECONNECT_MAX_MS)
    if (!this.pairingPending) this.reconnectAttempt++

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.intentionalClose && this.lastProfile) this.openSocket()
    }, delay)
  }
}

export type { ClientMessage }
