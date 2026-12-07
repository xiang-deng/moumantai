/**
 * `mmtDeviceServer` — the shell.
 *
 * It owns exactly three things: the WebSocket handshake, per-connection
 * routing, and the projection of plane state onto the wire. It owns no
 * conversation state, no accepted-request record, no tap queue or tap memory
 * and no face resolution; each of
 * those lives in the plane that can be correct about it, and the shell reaches
 * them through `inject` and the `moumantai/*` events.
 *
 * The socket is NOT this row's. It rides the root `dsh-host-webserver` through
 * `registerUpgrade`, so the HTTP surface, the LAN bind and the device socket are
 * one listener instead of two that can disagree about a port.
 *
 * Voice is the same shape: `@moumantai/voice` is a pipeline with no `ctx`, the
 * `mmt-voice` row (this package's `./voice` subpath) builds one and hands it to
 * {@link DeviceServer.useVoice}, and the shell does the part only it can — read
 * the audio envelopes off the socket, and push what comes back at one session.
 *
 * Dispose is quiescent, in this order: every socket is closed and awaited, then
 * the plane subscriptions are dropped, then the upgrade routes are removed. The
 * web server closes its listener after that, because a dependent fiber unwinds
 * before the service it injects.
 *
 * @module @moumantai/device-server
 */
import { Context, Service } from '@deepseek-ai/cordis'
import path from 'node:path'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import { fromBinary } from '@bufbuild/protobuf'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { isImageAdmissionError } from '@deepseek-ai/dsh-attachment'
import type {
  AttachmentStore,
  ImageAttachmentRef,
  ImageMediaType,
} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/cordis-plugin-timer'
import {
  AppVariant,
  BinaryFrameType,
  ChatKind,
  ClientMessageSchema,
  CloseCode,
  DeviceClass,
  DraftStatus,
  ProjectionResourceKind,
  ProtocolErrorCode,
} from '@moumantai/protocol/generated/moumantai/v1'
import type {
  ChatInput,
  ClientHello,
  FetchOlderMsg,
  ResourceId,
  ServerMessage,
  SizeClass,
  ViewingMsg,
  VoiceStateValue,
} from '@moumantai/protocol/generated/moumantai/v1'
import { appIdToScope, editScope, parseScope, scopeToDraftId } from '@moumantai/protocol'
// Type-only: the relay is constructed by the `mmt-voice` row and handed here
// through {@link DeviceServer.useVoice}, so the shell never pulls the audio
// package — or its vendor SDK — into its own import graph.
import type { VoiceRelay, VoiceRelayClientStore, VoiceRelayEvent } from '@moumantai/voice'
import { HOME_APP_ID } from '@moumantai/runtime'
import type { DeviceProfileRow } from '@moumantai/runtime'
import type {} from '@moumantai/runtime'
import { requestIdOf, toWireUiActionResult, trackMessage } from '@moumantai/dsh'
import type {
  ChatSnapshotFrame,
  PublishKind,
  UiActionRequest,
  UiActionResult,
} from '@moumantai/dsh'
// Type-only: the drafts plane is a dev-only row the shell takes when it is
// mounted (see {@link DeviceServer.drafts}), never a package it loads.
import type {
  DraftChangedEvent,
  DraftOutcome,
  DraftRefused,
  DraftTodosEvent,
  DraftsRuntime,
} from '@moumantai/drafts'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import { RATE_LIMIT_WINDOW_MS } from './config.ts'
import {
  DeviceServerRowConfig,
  limitsOf,
  liveKnobsOf,
  type DeviceServerRowConfigValue,
  type DeviceServerSettings,
} from './settings.ts'
import { Conn, routeConn } from './connection.ts'
import { isOriginAllowed } from './origin.ts'
import { publicHandler, type PublicDeps } from './public-routes.ts'
import { RateLimiter, type RateKind } from './rate-limit.ts'
import {
  appIdOfScope,
  bootstrap,
  initialFocus,
  messageOf,
  olderRowsExist,
  pushApp,
  pushCatalog,
  pushChatSnapshot,
  pushFace,
  warmNeighbours,
  type ShellPreviews,
  type ShellStamps,
} from './bootstrap.ts'
import { gateHello, readHello } from './pairing-gate.ts'
import {
  chatFrame,
  chatHistoryFrame,
  chatTodosFrame,
  draftActionResultFrame,
  draftStateFrame,
  errorFrame,
  helloOkFrame,
  navigateFrame,
  readAudioFrame,
  resetNoticeFrame,
  toBuf,
  ttsChunkFrame,
  uiActionEscalatedFrame,
  uiActionResultFrame,
  classifyWidth,
  voiceStateFrame,
} from './wire.ts'

export {
  DEVICE_SERVER_DEFAULTS,
  RATE_LIMIT_WINDOW_MS,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
} from './config.ts'
export type { DeviceServerConfig, DeviceServerKnobs } from './config.ts'
export {
  DEVICE_SERVER_NAMESPACE,
  DeviceServerRowConfig as Config,
  DeviceServerRowConfig,
  DeviceServerSettingsSchema,
  knobsOf,
  limitsOf,
  liveKnobsOf,
} from './settings.ts'
export type { DeviceServerRowConfigValue, DeviceServerSettings } from './settings.ts'
export { Conn, routeConn, DECODE_ERROR_INTERVAL_MS } from './connection.ts'
export type { ConnIdentity, FrameProducer } from './connection.ts'
export { isOriginAllowed } from './origin.ts'
export {
  assertReadMethod,
  healthz,
  isAssetPath,
  parseAssetPath,
  publicHandler,
  serveAsset,
} from './public-routes.ts'
export type { PublicDeps } from './public-routes.ts'
export { RateLimiter } from './rate-limit.ts'
export type { RateKind, RateLimits } from './rate-limit.ts'
// Enumerated rather than `export *`: a star re-export makes the package's
// public surface whatever `wire.ts` happens to declare that day, so a helper
// added for one internal call site silently becomes API. These are the pure
// wire helpers `spec.md` documents; the shapes in their signatures
// (`WireStamp`, `WireAppInfo`) stay package-internal.
export {
  appListFrame,
  chatFrame,
  chatHistoryFrame,
  chatTodosFrame,
  classifyWidth,
  draftActionResultFrame,
  draftStateFrame,
  encode,
  errorFrame,
  faceListFrame,
  faceUpdateFrame,
  helloOkFrame,
  isValidHello,
  navigateFrame,
  readAudioFrame,
  resetNoticeFrame,
  toBuf,
  toWireChatEntry,
  ttsChunkFrame,
  uiActionEscalatedFrame,
  uiActionResultFrame,
  voiceStateFrame,
} from './wire.ts'
export type { InboundAudio } from './wire.ts'
export {
  appIdOfScope,
  bootstrap,
  initialFocus,
  olderRowsExist,
  pushApp,
  pushCatalog,
  pushChatSnapshot,
  pushFace,
  pushFaceList,
  pushFaces,
  viewLease,
  warmNeighbours,
} from './bootstrap.ts'
export type { AppTarget, Focus, ShellPreviews, ShellStamps } from './bootstrap.ts'
export { gateHello, profileOf, readHello } from './pairing-gate.ts'
export type { GateOutcome } from './pairing-gate.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mmtDeviceServer: DeviceServer
  }
}

/** How often a paused connection's buffer is re-checked while it drains. */
const DRAIN_POLL_MS = 25

/**
 * Which per-device budget each inbound message spends.
 *
 * `chatInput` is deliberately absent: a turn is charged inside `onChatInput`,
 * once it is accepted, so neither a resend of a message already taken nor an
 * input refused on its merits is billed. A synthesis is a vendor call made on
 * a tap, so it spends the tap budget.
 */
const RATE_KIND: Readonly<Record<string, RateKind | undefined>> = {
  invokeAction: 'action',
  ttsRequest: 'action',
  viewing: 'view',
  fetchOlder: 'fetch',
  projectionSnapshotRequest: 'fetch',
  resetConversation: 'reset',
}

/** How every draft request is answered while the drafts plane is not mounted. */
const DRAFTS_OFF: DraftRefused = { ok: false, error: 'drafts are not enabled on this host' }

/** How a draft request is answered from a device that is not a dev client. */
const NOT_A_DEV_CLIENT: DraftRefused = {
  ok: false,
  error: 'drafts are driven from a phone on a dev-mode host',
}

/** The refusal for a draft id the drafts plane does not know. */
function notFound(draftId: string): DraftRefused {
  return { ok: false, error: `draft "${draftId}" not found` }
}

/** The `BinaryFrameType` envelope types a client can put on this socket. */
const BINARY_ENVELOPE = new Set<number>([BinaryFrameType.AUDIO, BinaryFrameType.IMAGE])

/**
 * Narrow a wire MIME string to a media type the attachment store takes.
 *
 * `ChatInput.image_mime_type` is a free-form wire string (shared/protocol's
 * MIME-type carve-out), and the store's `imageLimits.mediaTypes` is the
 * deployment's list. This is the one narrowing point — an unsupported value
 * must fail loudly rather than ride into `saveImage` as a lie.
 *
 * @param mime - `ChatInput.image_mime_type`, exactly as the client sent it.
 * @param accepted - the store's `imageLimits.mediaTypes`.
 * @returns the narrowed media type, or `undefined` when `mime` is absent or not accepted.
 */
function narrowImageMediaType(
  mime: string | undefined,
  accepted: readonly ImageMediaType[],
): ImageMediaType | undefined {
  return accepted.find((type) => type === mime)
}

/** A chat input as the turn path takes it: its scope already parsed. */
interface ChatTurnInput {
  scope: string
  text: string
  clientMsgId?: string
  originConversationId?: string
  imageData?: Uint8Array
  imageMimeType?: string
}

/**
 * Whether an input says nothing: no text (or only whitespace) and no image. A
 * caption-less photo is a real turn, so it is "no text AND no image".
 */
function isEmptyInput(input: { text: string; imageData?: Uint8Array }): boolean {
  return input.text.trim() === '' && (input.imageData === undefined || input.imageData.length === 0)
}

/**
 * Whether a binary frame is a `BinaryFrameType` envelope rather than a
 * `ClientMessage`.
 *
 * Unambiguous by construction: a protobuf message's first byte is a tag, and
 * the smallest legal tag is `0x0A` (field 1, wire type 2). The envelope's first
 * byte is the frame type, `1` or `2`.
 */
function isBinaryEnvelope(buf: Uint8Array): boolean {
  return buf.length > 0 && BINARY_ENVELOPE.has(buf[0]!)
}

/** Byte length of whatever `ws` handed the message listener. */
function sizeOf(raw: RawData): number {
  if (raw instanceof ArrayBuffer) return raw.byteLength
  if (Array.isArray(raw)) return raw.reduce((total, chunk) => total + chunk.byteLength, 0)
  return raw.byteLength
}

class DeviceServer extends Service implements VoiceRelayClientStore {
  static inject = [
    'webServer',
    // Hard, not `ctx.inject(['settings'], …)`: the kernel always mounts
    // `dsh-settings-file`, the admin realm already injects `settings` the same
    // way, and a device server that silently fell back to its row config would
    // ignore an operator's `settings.yaml` with nothing in the log to say so.
    'settings',
    'mmtControlStore',
    'mmtDatabases',
    'mmtDirectory',
    'mmtActivator',
    'mmtAppAgents',
    'mmtChat',
    'mmtFaces',
    'mmtUiActions',
    'mmtDevices',
    'timer',
    // An image chat input asks the resolved route's modalities before it is
    // taken. `attachments` is deliberately NOT here — see
    // {@link DeviceServer.attachments}.
    'llm',
    'agentDefaultModel',
  ]
  static Config = DeviceServerRowConfig

  private readonly config: DeviceServerRowConfigValue
  private readonly byDevice = new Map<string, Conn>()
  /**
   * The same connections keyed by SESSION id.
   *
   * The voice relay is per session, not per device: it keys every buffer, state
   * and idle timer on the `sessionId` the handshake minted, and its `send`
   * pushes one frame to that one socket. Deriving the connection by walking
   * `byDevice` on every audio chunk would be a scan per 256 ms of speech per
   * device, so the shell carries the second index instead.
   */
  private readonly bySession = new Map<string, Conn>()
  /**
   * The voice pipeline, while the `mmt-voice` row is mounted (see
   * {@link useVoice}). `undefined` means audio frames are dropped, which is
   * what a composition without the row gets.
   */
  private voice: VoiceRelay | undefined
  /**
   * The chat-image store, while one is mounted. Optional the way voice is: the
   * store decodes every image through native `sharp`, and a platform where that
   * binary fails to load must lose image chat, not the whole device socket — a
   * hard inject made this row wait on it, so every device went dark with it.
   * `undefined` means an image input is refused with a correlated error.
   */
  private attachments: AttachmentStore | undefined
  /**
   * The drafts plane, while its dev-only row is mounted. Optional the way the
   * image store is: `mmt-drafts` runs only under `MOUMANTAI_DEV=1`, and the
   * device socket must not wait on it. `undefined` means every app is served
   * by itself and every draft request is refused.
   */
  private drafts: DraftsRuntime | undefined
  private wss!: WebSocketServer
  private disposing = false
  /**
   * Sockets whose handshake is not over yet — no `helloOk` sent — so they are
   * attributable to no device (see `maxUnauthenticatedSockets`), and dispose
   * has no `Conn` to close them through.
   */
  private readonly unbound = new Set<WebSocket>()
  /**
   * Chat request ids taken but not yet settled: from acceptance until the turn
   * that claimed the message ends, or until its agent is disposed with it
   * still queued. Host-wide, because a resend can arrive on a second socket.
   * Beside the accepted-request record — written only once a message is
   * CLAIMED — it is what makes a resend of a message waiting in the inbox a
   * duplicate.
   */
  private readonly inFlight = new Set<string>()
  /** Per-DEVICE sliding windows; survives a reconnect, unlike the socket. */
  private readonly limiter: RateLimiter
  /** Process start, for `/healthz`. */
  private readonly startedAt = Date.now()

  /**
   * Stamp epoch for every resource this process publishes. Taken at start so a
   * restart invalidates each client's cached revisions instead of looking like
   * a stale re-broadcast of revision 1.
   */
  private readonly epoch = BigInt(Date.now())
  /** Publication counter for the app catalog. */
  private catalogRevision = 0n
  /** Publication counter per `${appId}/${faceId}`. */
  private readonly faceRevision = new Map<string, bigint>()

  private readonly stamps: ShellStamps = {
    catalog: () => {
      this.catalogRevision += 1n
      // One `generation` for the catalog: it is never rebound, only republished.
      return { epoch: this.epoch, generation: 1n, revision: this.catalogRevision }
    },
    face: (instance, faceId) => {
      const key = `${instance}/${faceId}`
      const revision = (this.faceRevision.get(key) ?? 0n) + 1n
      this.faceRevision.set(key, revision)
      return {
        epoch: this.epoch,
        // The instance's BUILD — a content hash of its row config, echoed back
        // on every tap so the agent plane can refuse one aimed at code that has
        // since been replaced.
        generation: BigInt(this.ctx.mmtActivator.generationOf(instance)),
        revision,
      }
    },
  }

  /**
   * Which instance serves each app to a connection: a draft it previews, when
   * the drafts plane says one does, else the app itself.
   */
  private readonly previews: ShellPreviews = {
    target: (conn, appId) => ({
      appId,
      instance: this.drafts?.previewInstance(appId, conn.previews) ?? appId,
    }),
    catalogDrafts: (conn) => {
      const drafts = this.drafts
      if (drafts === undefined) return []
      return [...conn.previews].flatMap((draftId) => {
        const draft = drafts.get(draftId)
        const preview = draft?.preview
        // An edit draft previews under its live app's own entry.
        if (draft?.kind !== 'new-app' || !preview || !drafts.previewable(draftId)) return []
        return [
          {
            appId: preview.appId,
            label: preview.displayName,
            icon: preview.icon,
            themeSeed: preview.color,
            variant: AppVariant.DRAFT,
            draftId,
            chatDisabled: true,
          },
        ]
      })
    },
  }

  constructor(ctx: Context, config?: DeviceServerRowConfigValue) {
    super(ctx, 'mmtDeviceServer')
    this.config = config ?? DeviceServerRowConfig({})
    this.limiter = new RateLimiter(limitsOf(liveKnobsOf(this.config)), RATE_LIMIT_WINDOW_MS)
    ctx.inject(['attachments'], (attachmentsCtx) => {
      this.attachments = attachmentsCtx.attachments
      attachmentsCtx.effect(
        () => () => {
          this.attachments = undefined
        },
        'mmtDeviceServer.attachments',
      )
    })
    ctx.inject(['mmtDrafts'], (draftsCtx) => {
      this.drafts = draftsCtx.mmtDrafts
      // The plane can mount after a phone connected (it has its own boot scan
      // to run), and that phone's `helloOk` replay found nothing: tell it now.
      for (const conn of this.byDevice.values()) this.replayDrafts(conn)
      draftsCtx.effect(
        () => () => {
          this.drafts = undefined
        },
        'mmtDeviceServer.drafts',
      )
    })
  }

  /** The port the device socket is reachable on — the root web server's. */
  get port(): number {
    const port = this.ctx.webServer.port
    if (port === undefined) throw new Error('mmtDeviceServer: root webServer is not listening')
    return port
  }

  /** The bind host of the device socket. */
  get host(): string {
    return this.ctx.webServer.host
  }

  /**
   * The operator knobs as they stand right now.
   *
   * Read per use from the volatile Cordis config references, so edits applied
   * through `ctx.settings` or the profile patch take effect on the next
   * handshake, upgrade or frame with no restart.
   */
  private get knobs(): DeviceServerSettings {
    return liveKnobsOf(this.config)
  }

  /** Whether connections are gated on the device allowlist. */
  get pairingRequired(): boolean {
    return this.knobs.pairingRequired
  }

  /** Device ids with a live socket right now. */
  get connectedDevices(): string[] {
    return [...this.byDevice.keys()]
  }

  /**
   * The size class the shell selected for a connected device.
   *
   * Exposed because it is a DECISION the shell makes from the hello's declared
   * width (`classifyWidth`) and then applies to every face on the way out — so
   * "the watch got the COMPACT variant" is only checkable by reading what the
   * connection settled on, not by re-deriving it in the test.
   *
   * @param deviceId - the device.
   * @returns its size class, or `undefined` when it is not connected.
   */
  sizeClassOf(deviceId: string): SizeClass | undefined {
    return this.byDevice.get(deviceId)?.sizeClass
  }

  /**
   * Where a connected device's voice pipeline stands.
   *
   * Same reason {@link sizeClassOf} exists: it is a projection the shell made
   * and pushed, and re-deriving it in a test would assert the derivation rather
   * than what the device was actually told.
   *
   * @param deviceId - the device.
   * @returns its voice state, or `undefined` when it is not connected.
   */
  voiceStateOf(deviceId: string): VoiceStateValue | undefined {
    return this.byDevice.get(deviceId)?.voiceState
  }

  // -------------------------------------------------------------------------
  // Voice
  //
  // The relay is a pipeline with no `ctx` and no row of its own
  // (`@moumantai/voice`). `mmt-voice` builds one, hands it over here for the
  // life of its fiber, and the shell does the two things only it can: read the
  // audio frames off the socket, and push what comes back at one session.
  // -------------------------------------------------------------------------

  /**
   * Serve audio on this socket through `relay`, until the returned function
   * runs.
   *
   * @param relay - the pipeline `mmt-voice` constructed.
   * @returns the detach function, for the mounting row's `ctx.effect`.
   */
  useVoice(relay: VoiceRelay): () => void {
    this.voice = relay
    return () => {
      // Guarded: a second row that superseded this one owns the slot now, and
      // clearing it would take voice down with the row that was replaced.
      if (this.voice === relay) this.voice = undefined
    }
  }

  /**
   * `VoiceRelayClientStore`: record the voice state the relay settled on for
   * one session.
   *
   * The relay calls this on exactly one path — the listening-idle TTL, a
   * transition no client asked for. Every other transition comes back as an
   * event the shell projects itself, which is why this is not the only writer
   * of `Conn.voiceState`.
   *
   * @param sessionId - the session the relay keys on.
   * @param value - the state it settled on.
   */
  setVoiceState(sessionId: string, value: VoiceStateValue): void {
    const conn = this.bySession.get(sessionId)
    if (conn !== undefined) conn.voiceState = value
  }

  /**
   * `VoiceRelayClientStore`: the voice state of one session.
   *
   * On the interface because a store is a get/set pair; the relay reads its own
   * map and never calls this.
   *
   * @param sessionId - the session the relay keys on.
   * @returns its voice state, or `undefined` when the session is gone.
   */
  getVoiceState(sessionId: string): VoiceStateValue | undefined {
    return this.bySession.get(sessionId)?.voiceState
  }

  /**
   * Push one frame to a single session — the relay's `send`.
   *
   * Targeted the way {@link navigate} is, not fanned out by scope: voice is a
   * property of one microphone, and a second device on the same app must not
   * be told its own pipeline went idle.
   *
   * @param sessionId - the session the relay keys on.
   * @param message - the frame.
   * @returns whether bytes were handed to a socket.
   */
  sendToSession(sessionId: string, message: ServerMessage): boolean {
    return this.bySession.get(sessionId)?.send(message) ?? false
  }

  async [Service.init](): Promise<void> {
    const ctx = this.ctx
    this.wss = new WebSocketServer({ noServer: true, maxPayload: this.config.maxPayload })

    // The one knob that is NOT read at the point of use: the limiter holds the
    // ceilings so it can compare them against the timestamps it already has.
    // Re-seed whenever `ctx.settings` / the profile patch commits a volatile edit.
    this.limiter.setLimits(limitsOf(this.knobs))
    ctx.on('loader/volatile-update', () => {
      this.limiter.setLimits(limitsOf(this.knobs))
    })

    // The limiter is keyed by device id, so a host that has seen a lot of
    // devices would otherwise hold their timestamps for the life of the
    // process. One sweep per window drops every window that has fully expired.
    ctx.interval(() => void this.limiter.sweep(), RATE_LIMIT_WINDOW_MS)

    ctx.effect(() => {
      const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
        // The Origin check belongs HERE and not after the hello: a browser page
        // that is refused at the upgrade never gets a socket to pipeline on.
        if (!isOriginAllowed(req.headers.origin, req.headers.host, this.knobs.allowedOrigins)) {
          ctx.logger.warn(`upgrade refused: origin ${String(req.headers.origin)}`)
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => this.onSocket(ws))
      }
      const paths = this.config.path === '/ws' ? ['/ws'] : [this.config.path, '/ws']
      const stopRoutes = paths.map((route) =>
        ctx.webServer.registerUpgrade({ path: route, handler: upgrade }),
      )

      // `/assets` and `/healthz` on the ROOT listener, beside the device socket.
      // The asset cache hands a face `/assets/<appId>/<file>` and every client
      // resolves it against the origin its socket is on, so serving it only in
      // the loopback admin realm made every cached image a broken one. The
      // admin realm keeps its own copies for a CLI that only knows that port.
      const publicDeps: PublicDeps = {
        assetsDir: (appId) => path.join(ctx.mmtDatabases.appDir(appId), 'assets'),
        devicePort: () => this.port,
        startedAt: this.startedAt,
      }
      const handlePublic = publicHandler(publicDeps)
      const stopPublic = [
        ctx.webServer.register({ kind: 'exact', path: '/healthz', handler: handlePublic }),
        ctx.webServer.register({ kind: 'prefix', path: '/assets', handler: handlePublic }),
      ]

      // Plane → wire. Every one of these is a read: the event says what changed,
      // the shell pulls the current value and decides who sees it.
      const stopSubscriptions = [
        ctx.mmtChat.onPublish((scope, kind, frame) => this.onChatPublished(scope, kind, frame)),
        ctx.on('moumantai/face/updated', ({ appId, faceId, deviceId }) => {
          this.onFaceUpdated(appId, faceId, deviceId)
        }),
        ctx.on('moumantai/navigate/requested', ({ deviceId, appId, faceId }) => {
          void this.navigate(deviceId, appId, faceId).catch((error: unknown) =>
            ctx.logger.warn(error),
          )
        }),
        ctx.on('moumantai/catalog/changed', () => {
          for (const conn of this.byDevice.values()) {
            pushCatalog(ctx, conn, this.stamps, this.previews)
          }
        }),
        // Raised only while `mmt-drafts` is mounted; a listener with no
        // emitter costs nothing.
        ctx.on('moumantai/draft/changed', (event) => this.onDraftChanged(event)),
        ctx.on('moumantai/draft/todos', (event) => this.onDraftTodos(event)),
      ]

      ctx.logger.info(`device socket on ${this.host}:${String(this.port)} ${paths.join(' + ')}`)

      return async () => {
        this.disposing = true
        // Sockets first, then the subscriptions, then the routes. Closing the
        // routes first would leave a live socket whose next frame has nowhere
        // to go; closing the sockets last would let the web server destroy them
        // without a close frame.
        await this.closeAllSockets()
        for (const stop of stopSubscriptions) stop()
        for (const stop of stopPublic) stop()
        for (const stop of stopRoutes) stop()
        this.wss.close()
      }
    }, 'mmtDeviceServer.socket')
  }

  // -------------------------------------------------------------------------
  // Handshake
  // -------------------------------------------------------------------------

  private onSocket(ws: WebSocket): void {
    // FIRST STATEMENT, before any branch that can `return`. `ws` emits `error`
    // on the socket for a protocol fault it detected itself — an oversized
    // frame past `maxPayload`, a bad mask, a truncated close, a reserved bit.
    // An `error` event with no listener is a THROW out of an EventEmitter, so
    // one malformed frame from anything on the LAN takes the whole host down.
    // `ws.close()` does NOT destroy the socket — the close handshake is a round
    // trip the peer can send inside — so even a socket we are refusing needs
    // this listener. `ws` closes the socket by itself; all we owe it is a log.
    ws.on('error', (error: unknown) => {
      this.ctx.logger.warn(error)
    })
    // A socket that has not said hello yet is attributable to nothing, so it
    // cannot be rate-limited per device; the only budget available is a global
    // count of them.
    if (this.unbound.size >= this.knobs.maxUnauthenticatedSockets) {
      this.ctx.logger.warn(
        `refusing socket: ${String(this.unbound.size)} handshakes already in flight`,
      )
      ws.close(CloseCode.RATE_LIMITED, 'too many pending handshakes')
      return
    }

    this.unbound.add(ws)
    const timer = this.ctx.timeout(() => {
      ws.close(CloseCode.HANDSHAKE_TIMEOUT, 'handshake timeout')
    }, this.knobs.handshakeTimeoutMs)
    ws.once('close', () => {
      this.unbound.delete(ws)
      timer()
    })
    /**
     * Whether `helloOk` is on the wire. From here the peer is a known, allowed
     * device: its handshake is over (no timeout, no slot among the
     * unauthenticated sockets) and the pre-auth caps in `route` no longer
     * apply, although its frames stay queued until the bootstrap is done.
     */
    let admitted = false
    const admit = (): void => {
      admitted = true
      timer()
      this.unbound.delete(ws)
    }
    let handshaking = false
    /**
     * Frames that arrived while the hello was being settled: first the async
     * pairing gate, then — once `helloOk` is out — the bootstrap. A client that
     * pipelines `hello` + `viewing` in one tick is not doing anything wrong,
     * and dropping the second frame would leave the server showing the wrong
     * scope until the user swiped again. They go first on the connection's
     * inbound queue once it is bound.
     */
    const queued: Array<[RawData, boolean]> = []
    let queuedBytes = 0

    const route = (data: RawData, binary: boolean): void => {
      if (handshaking) {
        queuedBytes += sizeOf(data)
        // The caps bound UNAUTHENTICATED input: behind the gate the queue is a
        // heap a peer controls before it has proved anything. Once `helloOk`
        // is sent they no longer apply. Clients flush their offline queues the
        // moment they see `helloOk`, which lands in the bootstrap window, and
        // a cap there would turn every replay into a FRAME_TOO_LARGE close.
        // What still bounds an admitted peer is what bounds it after the
        // bootstrap: `maxPayload` per frame (enforced by `ws` before this
        // listener runs), the bootstrap's own duration, and the per-device
        // budgets each replayed frame is charged against.
        if (
          !admitted &&
          (queued.length >= this.knobs.maxPreAuthFrames || queuedBytes > this.knobs.maxPreAuthBytes)
        ) {
          timer()
          ws.close(CloseCode.FRAME_TOO_LARGE, 'too many frames before the handshake settled')
          return
        }
        queued.push([data, binary])
        return
      }
      const outcome = readHello(data, binary, this.knobs.maxHelloBytes)
      if (!outcome.ok) {
        timer()
        ws.close(outcome.close, outcome.reason)
        return
      }
      handshaking = true
      void this.bind(ws, outcome.hello, outcome.profile, admit)
        .then((conn) => {
          if (conn === undefined) {
            queued.length = 0
            return
          }
          // Hand the socket over to the connection's own scope: from here the
          // listener is a scope effect, so `conn.scope.dispose()` is the whole
          // teardown. Everything queued behind the hello goes onto the
          // connection's inbound chain first, in arrival order, and every later
          // frame behind it — this block is synchronous, so nothing can land
          // between the two.
          ws.off('message', route)
          for (const [queuedData, queuedBinary] of queued.splice(0)) {
            this.receive(conn, queuedData, queuedBinary)
          }
          routeConn(conn, (frame, isBinary) => this.receive(conn, frame, isBinary))
        })
        .catch((error: unknown) => {
          timer()
          queued.length = 0
          this.ctx.logger.error(error)
          ws.close(CloseCode.INVALID_HELLO, 'hello failed')
        })
    }

    // Pre-handshake there is no `Conn` and so no scope to own this listener; it
    // is handed over to the connection's scope the moment one is bound.
    ws.on('message', route)
  }

  /**
   * Run the gate and, if the device is allowed, bind a connection and bootstrap
   * it.
   *
   * @param admit - called the moment `helloOk` is sent, before the bootstrap:
   *   the device is authenticated from here even though its frames stay queued
   *   until the connection is bound.
   * @returns the bound connection, or `undefined` when the socket was closed.
   */
  private async bind(
    ws: WebSocket,
    hello: ClientHello,
    profile: DeviceProfileRow,
    admit: () => void,
  ): Promise<Conn | undefined> {
    const ctx = this.ctx
    const deviceId = hello.deviceId!
    const verdict = await gateHello(ctx.mmtDevices, hello, profile, this.knobs.pairingRequired)
    if (verdict !== 'approved') {
      if (verdict === 'pending') {
        ctx.emit('moumantai/device/pending', { deviceId })
      }
      // Not fatal for the client: it shows its own code and keeps retrying, and
      // an approval flips the row so the next reconnect succeeds.
      ws.close(CloseCode.PAIRING_REQUIRED, 'pairing required')
      return undefined
    }
    // The gate awaits, and the socket can close (or time out) inside it. A
    // connection bound to a closed socket never hears its `close`, so it would
    // stay in `byDevice` for good — having superseded the device's live one.
    if (ws.readyState !== WebSocket.OPEN) return undefined
    if (this.disposing) {
      ws.close(1001, 'shutting down')
      return undefined
    }

    // Supersede: one socket per device id. A reconnect that races the old
    // socket's close must not leave two connections answering for one screen.
    // Teardown runs synchronously here rather than waiting on the OLD socket's
    // own `'close'` handler (below), which still runs this same teardown for
    // every other close path — so each of these calls must stay safe to run
    // twice: `Map.delete` is idempotent, `voice?.destroyClient` only deletes
    // entries and clears a timer, and `scope.dispose()` memoizes its promise.
    // The faces plane is NOT told the device left: the new connection is about
    // to announce what it shows, and the old `close` handler finds itself
    // superseded and leaves the mount alone.
    const previous = this.byDevice.get(deviceId)
    if (previous !== undefined) {
      this.byDevice.delete(deviceId)
      this.bySession.delete(previous.sessionId)
      this.voice?.destroyClient(previous.sessionId)
      void previous.scope.dispose().catch((error: unknown) => ctx.logger.warn(error))
      previous.ws.close(CloseCode.SESSION_IN_USE, 'superseded')
    }

    const conn = new Conn(
      ws,
      {
        deviceId,
        sessionId: crypto.randomUUID(),
        sizeClass: classifyWidth(profile.width, profile.deviceClass),
        deviceClass: profile.deviceClass,
      },
      this.config.backpressureThresholdBytes,
      // Keyed on the CONNECTION, not the socket: the scope key is the identity
      // a scoped listener is routed by, and the connection is the thing the
      // planes have a name for.
      (bound) => createScope(ctx, bound),
    )
    const persisted = ctx.mmtDevices.get(deviceId)
    const focus = initialFocus(
      { scope: persisted?.lastActiveScope, faceId: persisted?.lastActiveFace },
      { appId: hello.currentAppId, faceId: hello.currentFaceId },
      (appId) => ctx.mmtActivator.isInstalled(appId),
    )
    conn.viewScope = focus.scope
    conn.faceId = focus.faceId
    this.byDevice.set(deviceId, conn)
    this.bySession.set(conn.sessionId, conn)

    // The teardown for every close path other than supersede (client
    // disconnect, server shutdown, a failure downstream).
    ws.on('close', () => {
      if (this.byDevice.get(deviceId) === conn) {
        this.byDevice.delete(deviceId)
        // Nothing is looking at this device's faces any more: its mount would
        // keep them resolving on every flush and its `mountedOnly` refresh
        // work ticking for nobody.
        ctx.mmtFaces.unmount(deviceId)
        ctx.emit('moumantai/device/disconnected', { deviceId })
      }
      // Unconditional: the session id is minted per connection, so this entry
      // can only ever be this one — a superseded socket removes its OWN key.
      this.bySession.delete(conn.sessionId)
      // Buffers, voice state, the pending synthesis and the idle timer all
      // outlive the socket otherwise: the relay is keyed by session and has no
      // other way to learn the session ended.
      this.voice?.destroyClient(conn.sessionId)
      void conn.scope.dispose().catch((error: unknown) => ctx.logger.warn(error))
    })

    conn.send(helloOkFrame(conn.sessionId, this.config.devMode))
    admit()
    ctx.emit('moumantai/device/connected', { deviceId })
    this.replayDrafts(conn)
    // The view announcement happens INSIDE the bootstrap, between the rosters
    // and the payloads: the faces runtime answers it by resolving exactly the
    // faces the bootstrap is about to send, and the connection's hold collapses
    // the two into one frame each.
    const already = await bootstrap(ctx, conn, this.stamps, this.previews, () =>
      this.announceView(conn),
    )
    // The hold outlives one turn of the event loop, because the planes answer
    // `moumantai/view/changed` on THEIR schedule: the faces runtime batches a
    // re-resolution and flushes it from a timer, so the `moumantai/face/updated`
    // it emits for the very faces the bootstrap just published lands after this
    // function's last `await`. Releasing synchronously here would make the
    // collapse depend on whether that batch happened to be a microtask.
    await ctx.timeout(0)
    conn.startFlowing()
    this.scheduleNeighbours(conn, already)
    return conn
  }

  // -------------------------------------------------------------------------
  // Inbound
  //
  // One connection's frames are handled one at a time, in arrival order
  // (`Conn.serially`). A handler may still start work that outlives it, and
  // three do, because waiting would hold every later frame hostage: the wait
  // for the agent to claim a chat message (behind a running turn it can take
  // minutes), a tap's run (it queues behind the scope's turn the same way), and
  // a speech synthesis. Each of those produces only its own answer, keyed by
  // its own id, so nothing that follows it depends on its finishing.
  // -------------------------------------------------------------------------

  /** Put one frame on the connection's inbound queue. */
  private receive(conn: Conn, data: RawData, binary: boolean): void {
    conn.serially(() => this.dispatch(conn, data, binary))
  }

  /**
   * Run one inbound message and ALWAYS answer.
   *
   * A log is not an answer: a device that sent a `viewing` whose `noteFocus`
   * threw would silently stop tracking that scope, and a `chatInput` whose
   * `getOrResume` threw would leave its spinner running forever. The device
   * is waiting on a frame, so a failed handler owes it one.
   *
   * This never rejects, because it is a link in the connection's inbound chain:
   * a rejection there would skip every frame queued behind it.
   */
  private async dispatch(conn: Conn, data: RawData, binary: boolean): Promise<void> {
    try {
      await this.onMessage(conn, data, binary)
    } catch (error) {
      this.answerFailure(conn, error)
    }
  }

  /**
   * Tell the device a request died rather than landed.
   *
   * Deliberately not the error text: the log has the detail, and the device
   * only needs to know. `clientMsgId` names the chat input that died, so the
   * client ends that bubble rather than leaving it on "sending".
   */
  private answerFailure(conn: Conn, error: unknown, clientMsgId?: string): void {
    this.ctx.logger.warn(error)
    try {
      conn.send(
        errorFrame(ProtocolErrorCode.UNSPECIFIED, 'the host failed to handle that message', {
          clientMsgId,
        }),
      )
    } catch (sendError: unknown) {
      // The socket went away underneath us — nothing left to answer.
      this.ctx.logger.warn(sendError)
    }
  }

  /**
   * Parse a scope a device sent, where the empty string means "the one I am
   * looking at" (`viewScope` unless the caller says otherwise).
   *
   * Parsed, never coerced: a bare `spend-tracker` repaired into a scope missed
   * every fan-out comparison, and the raw string became a persistence key that
   * minted a second agent for an app that already had one.
   *
   * @returns the canonical scope, or `null` for a string that is not one.
   */
  private scopeOf(raw: string, fallback: string): string | null {
    return raw === '' ? fallback : parseScope(raw)
  }

  private async onMessage(conn: Conn, raw: RawData, isBinary: boolean): Promise<void> {
    if (!isBinary) {
      // The subprotocol is binary-only. Say so on the control channel first, so
      // a client that got its framing wrong can see why.
      conn.send(errorFrame(ProtocolErrorCode.FRAME_TOO_LARGE, 'text frames are not supported'))
      conn.ws.close(CloseCode.FRAME_TOO_LARGE, 'text frame')
      return
    }
    const buf = toBuf(raw)
    // A `BinaryFrameType`-prefixed frame is the voice/image envelope, not a
    // `ClientMessage` (whose first byte is always a protobuf tag: 0x0A for
    // field 1, never 0x01 or 0x02). AUDIO goes to the relay when one is
    // mounted; IMAGE is not served (an image rides `ChatInput.image_data`).
    // Either way an unserved frame is DROPPED rather than answered — one error
    // per chunk of a stream is a flood in both directions — and logged once
    // per connection.
    if (isBinaryEnvelope(buf)) {
      if (buf[0] === BinaryFrameType.AUDIO && this.voice !== undefined) {
        await this.onAudioFrame(conn, this.voice, buf)
        return
      }
      if (conn.noticeForeignBinary()) {
        this.ctx.logger.debug(
          `dropping binary frame type ${String(buf[0])} from ${conn.deviceId}: not served`,
        )
      }
      return
    }
    let msg
    try {
      msg = fromBinary(ClientMessageSchema, buf)
    } catch {
      // Rate-limited: a client with a framing bug repeats it at its own rate.
      if (conn.allowDecodeError()) {
        conn.send(errorFrame(ProtocolErrorCode.UNSPECIFIED, 'undecodable ClientMessage'))
      }
      return
    }

    const kind = RATE_KIND[msg.payload.case ?? '']
    if (kind !== undefined) {
      const retryAfterMs = this.limiter.charge(conn.deviceId, kind)
      if (retryAfterMs > 0) {
        conn.send(errorFrame(ProtocolErrorCode.RATE_LIMITED, `too many ${kind}s`, { retryAfterMs }))
        return
      }
    }

    switch (msg.payload.case) {
      case 'hello':
        // A second hello on a bound socket is a client bug, not a re-handshake.
        conn.send(errorFrame(ProtocolErrorCode.SESSION_IN_USE, 'already bound'))
        return
      case 'chatInput': {
        const input = msg.payload.value
        try {
          await this.onChatMessage(conn, input)
        } catch (error) {
          this.answerFailure(conn, error, input.clientMsgId)
        }
        return
      }
      case 'viewing':
        await this.onViewing(conn, msg.payload.value)
        return
      case 'invokeAction': {
        // `inputs` is a `google.protobuf.Struct`, which protobuf-es models as a
        // plain `JsonObject`.
        const tap = msg.payload.value
        this.onAction(conn, {
          // `app_id` is what the client BELIEVED it was tapping in, and it
          // wins: Home's `navigate` tool moves `viewScope` server-side while a
          // tap is in flight, and the client cannot see that happen. The view
          // scope is only the fallback for a client that states none.
          appId: tap.appId,
          appBuild: tap.appBuild === undefined ? undefined : Number(tap.appBuild),
          faceId: tap.faceId,
          actionId: tap.actionId,
          inputs: (tap.inputs ?? {}) as Record<string, unknown>,
          clientCommandId: tap.clientCommandId,
          ask: tap.ask === true,
        })
        return
      }
      case 'ttsRequest': {
        // On-demand playback: the user tapped "play" on a message. Never
        // automatic — nothing in the turn path synthesizes by itself.
        const voice = this.voice
        if (voice === undefined) return
        const text = msg.payload.value.text
        void voice
          .synthesizeResponse(text, conn.sessionId)
          .then((events) => this.dispatchVoice(conn, conn.viewScope, events))
          .catch((error: unknown) => this.answerFailure(conn, error))
        return
      }
      case 'invokeTool':
        conn.send(
          errorFrame(
            ProtocolErrorCode.UNSPECIFIED,
            'InvokeToolMsg is retired; send InvokeActionMsg',
          ),
        )
        return
      case 'resetConversation': {
        const { scope, kind: resetKind } = msg.payload.value
        await this.onReset(conn, scope, resetKind === ChatKind.DEV)
        return
      }
      case 'projectionSnapshotRequest':
        await this.onSnapshotRequest(conn, msg.payload.value.resource)
        return
      case 'fetchOlder':
        this.onFetchOlder(conn, msg.payload.value)
        return
      case 'previewOptIn': {
        const { draftId, optIn } = msg.payload.value
        await this.onPreviewOptIn(conn, draftId, optIn)
        return
      }
      case 'draftReload': {
        const { draftId } = msg.payload.value
        await this.onDraftAction(conn, draftId, (drafts) => drafts.reload(draftId))
        return
      }
      case 'draftPromote': {
        // Acknowledged on ACCEPT: an update can outlast the client's 15 s wait
        // (a pnpm resolve, a drain, a row restart), so `PROMOTED` or `FAILED`
        // follows as a `DraftStateChanged`. `done` never rejects.
        const { draftId } = msg.payload.value
        await this.onDraftAction(conn, draftId, (drafts) => drafts.promote(draftId))
        return
      }
      case 'draftDiscard': {
        const { draftId } = msg.payload.value
        await this.onDraftAction(conn, draftId, (drafts) => drafts.discard(draftId))
        return
      }
      case 'draftTurnCancel': {
        // Stopping a turn is the agent plane's, as it is for any scope: the
        // shell only checks the draft is real and cancels its `edit:` agent.
        const { draftId } = msg.payload.value
        await this.onDraftAction(conn, draftId, (drafts) => {
          if (drafts.get(draftId) === undefined) return notFound(draftId)
          this.ctx.mmtAppAgents.peek(editScope(draftId))?.agent.cancel({ kind: 'user' })
          return { ok: true }
        })
        return
      }
      default:
        return
    }
  }

  /**
   * A device moved to another scope: record it, tell the planes, and push what
   * it now shows.
   *
   * Read from `scope`, never back from `conn.viewScope` after an await: a
   * model `navigate` can move the connection meanwhile, and this handler is
   * answering the frame the device sent.
   */
  private async onViewing(conn: Conn, viewing: ViewingMsg): Promise<void> {
    const scope = this.scopeOf(viewing.scope, HOME_APP_ID)
    if (scope === null) {
      conn.send(
        errorFrame(ProtocolErrorCode.UNSPECIFIED, `not a scope: ${viewing.scope.slice(0, 64)}`),
      )
      return
    }
    // An edit scope is a draft's dev conversation, not a surface: a draft is
    // previewed on its app's own scope, so there is nothing here to view.
    if (scopeToDraftId(scope) !== null) {
      conn.send(errorFrame(ProtocolErrorCode.UNSPECIFIED, `not a viewable scope: ${scope}`))
      return
    }
    conn.viewScope = scope
    conn.faceId = viewing.faceId
    await this.ctx.mmtDevices.noteFocus(conn.deviceId, {
      scope,
      ...(viewing.faceId === undefined ? {} : { faceId: viewing.faceId }),
    })
    this.announceView(conn, viewing.params as Record<string, unknown> | undefined)
    const appId = appIdOfScope(scope)
    await pushApp(this.ctx, conn, this.previews.target(conn, appId), this.stamps)
    await pushChatSnapshot(this.ctx, conn, scope)
    this.scheduleNeighbours(conn, new Set([HOME_APP_ID, appId]))
  }

  /**
   * Start a new conversation on a scope, and tell its other viewers why their
   * history went (v1's `resetNotice`; the reset's own snapshot follows the
   * divider to every viewer through `mmtChat`).
   *
   * A draft's dev conversation — named by its own `edit:<draftId>`, or
   * (`lifecycle.proto`'s other spelling) by `kind: DEV` on the app or home it
   * drafts — is the drafts plane's to reset: it alone knows whether the draft
   * exists, and it keeps the draft's message count.
   */
  private async onReset(conn: Conn, raw: string, dev: boolean): Promise<void> {
    // `reset` writes a `scope_bindings` row unconditionally, so an unparsed
    // string here would be a row per string the device chooses.
    const scope = this.scopeOf(raw, conn.viewScope)
    if (scope === null) {
      conn.send(errorFrame(ProtocolErrorCode.UNSPECIFIED, `not a scope: ${raw.slice(0, 64)}`))
      return
    }
    if (scopeToDraftId(scope) !== null || dev) {
      await this.onDevReset(conn, scope)
      return
    }
    await this.ctx.mmtAppAgents.reset(scope)
    const notice = resetNoticeFrame(
      scope,
      this.ctx.mmtAppAgents.conversationOf(scope),
      conn.sessionId,
    )
    for (const other of this.byDevice.values()) {
      if (other !== conn && other.viewScope === scope) other.send(notice)
    }
  }

  /**
   * A stamp gap: the device wants the authoritative window again. Only CHAT is
   * projected through this channel; every other kind has its own stamped
   * message, so an unknown kind is ignored rather than answered with the wrong
   * payload.
   */
  private async onSnapshotRequest(conn: Conn, resource: ResourceId | undefined): Promise<void> {
    if (resource?.kind !== ProjectionResourceKind.CHAT) return
    const scope = this.scopeOf(resource.scope, conn.viewScope)
    if (scope === null) {
      conn.send(
        errorFrame(ProtocolErrorCode.UNSPECIFIED, `not a scope: ${resource.scope.slice(0, 64)}`),
      )
      return
    }
    const draftId = scopeToDraftId(scope)
    if (draftId !== null) {
      // A dev thread is no device's view, so it is delivered to the dev
      // connections that ask for it.
      const gate = this.draftsFor(conn)
      if (!gate.ok || gate.drafts.get(draftId) === undefined) return
      conn.chatScopes.add(scope)
    }
    await pushChatSnapshot(this.ctx, conn, scope)
  }

  /** One page of a scope's history, older than the device's cursor. */
  private onFetchOlder(conn: Conn, request: FetchOlderMsg): void {
    const scope = this.scopeOf(request.scope, conn.viewScope)
    if (scope === null) {
      conn.send(
        errorFrame(ProtocolErrorCode.UNSPECIFIED, `not a scope: ${request.scope.slice(0, 64)}`),
      )
      return
    }
    // A dev thread's history goes where its live frames go: to connections
    // subscribed to it, never to any device that can spell its scope.
    if (scopeToDraftId(scope) !== null && !conn.chatScopes.has(scope)) {
      conn.send(errorFrame(ProtocolErrorCode.UNSPECIFIED, `not subscribed to ${scope}`))
      return
    }
    const limit = request.limit > 0 ? Math.min(request.limit, 200) : 50
    // `hasMore` is measured by the projection, not inferred from
    // `entries.length === limit`, which is wrong whenever the remaining history
    // is an exact multiple of the page size. `beforeSeq <= 0` is the NEWEST
    // page, which is what every client sends when it has no cursor yet.
    const { entries, hasMore } = this.ctx.mmtChat.fetchOlderPage(
      scope,
      Number(request.beforeSeq),
      limit,
    )
    conn.send(
      chatHistoryFrame(scope, this.ctx.mmtAppAgents.conversationOf(scope), entries, hasMore),
    )
  }

  /**
   * Route one `ChatInput` off the wire: a DEV input to the draft it drafts, a
   * chat input to its scope's agent.
   */
  private async onChatMessage(conn: Conn, input: ChatInput): Promise<void> {
    const scope = this.scopeOf(input.scope, conn.viewScope)
    if (scope === null) {
      conn.send(
        errorFrame(ProtocolErrorCode.UNSPECIFIED, `not a scope: ${input.scope.slice(0, 64)}`, {
          clientMsgId: input.clientMsgId,
        }),
      )
      return
    }
    if (input.kind === ChatKind.DEV) {
      await this.onDevInput(conn, scope, input)
      return
    }
    // A dev conversation is entered through a DEV input on the app (or home)
    // it drafts, which is where the draft is looked up; an edit scope named
    // directly would be a device-chosen binding.
    if (scopeToDraftId(scope) !== null) {
      conn.send(
        errorFrame(ProtocolErrorCode.UNSPECIFIED, `not a chat scope: ${scope}`, {
          clientMsgId: input.clientMsgId,
        }),
      )
      return
    }
    await this.onChatInput(conn, { ...input, scope })
  }

  /**
   * Whether a chat input with this id has already been taken: it is still on
   * its way to a turn ({@link inFlight}), or an agent has claimed it.
   */
  private taken(requestId: string): boolean {
    return this.inFlight.has(requestId) || this.ctx.mmtAppAgents.accepted(requestId)
  }

  /**
   * Hand a user turn to the scope's agent.
   *
   * The checks run in one order, cheapest first, and every refusal names the
   * input (`ErrorMessage.client_msg_id`) so the client ends that bubble:
   * taken → stale claim → empty → turn budget (looked at, not spent) → image →
   * `chat` lease → agent → stale claim AGAIN → budget spent → `followup`. Only
   * an accepted turn is charged.
   *
   * The shell records nothing durable: `mmtAppAgents` records the request id
   * when an agent claims the message. What that record cannot see is a message
   * not claimed yet — so the id is held in {@link inFlight} from here until
   * its turn ends.
   *
   * @param input - `scope` already parsed.
   * @returns whether the message entered the agent's inbox.
   */
  private async onChatInput(conn: Conn, input: ChatTurnInput): Promise<boolean> {
    const { scope } = input
    const requestId = input.clientMsgId || crypto.randomUUID()
    const refuse = (code: ProtocolErrorCode, message: string, retryAfterMs?: number): false => {
      conn.send(errorFrame(code, message, { clientMsgId: input.clientMsgId, retryAfterMs }))
      return false
    }

    // Idempotency, before anything else: a client that reconnects mid-turn,
    // or whose retry timer fires while the first copy waits behind a running
    // turn, resends with the same `clientMsgId`, and a second `followup` would
    // double the user's message in the log and spend a second turn. The
    // acknowledgement is the current window, which is what the client was
    // missing when it decided to retry.
    if (this.taken(requestId)) {
      await pushChatSnapshot(this.ctx, conn, scope)
      return false
    }
    this.inFlight.add(requestId)
    let lease: { release(): void } | undefined
    let accepted = false
    try {
      // Stale input: a claim (`origin_conversation_id`, the `conversation_id`
      // of the last snapshot the client saw) that differs from the scope's
      // binding is a message queued for a conversation that has since moved on
      // — a reset, or another device starting fresh. Absent or empty is "no
      // claim" (ESP32, a voice transcript), and an empty CURRENT is "no
      // conversation yet", which nothing can mismatch.
      const claim = input.originConversationId
      const stale = (): boolean => {
        if (claim === undefined || claim === '') return false
        const current = this.ctx.mmtAppAgents.conversationOf(scope)
        return current !== '' && claim !== current
      }
      const staleMessage = 'the conversation moved on while this message was queued'
      if (stale()) return refuse(ProtocolErrorCode.STALE_CONVERSATION, staleMessage)

      if (isEmptyInput(input)) {
        return refuse(ProtocolErrorCode.UNSPECIFIED, 'chat text must not be empty')
      }
      // Looked at, not spent: an image costs a model lookup and a decode before
      // this input is known to be a turn, and a refused one must cost nothing.
      const wait = this.limiter.peek(conn.deviceId, 'turn')
      if (wait > 0) return refuse(ProtocolErrorCode.RATE_LIMITED, 'too many turns', wait)
      const image = await this.admitImage(input)
      if (typeof image === 'string') return refuse(ProtocolErrorCode.UNSPECIFIED, image)

      // A draft's dev conversation has no app to keep warm: its agent works on
      // the draft's files, not in an app's data plane.
      if (scopeToDraftId(scope) === null) {
        try {
          lease = await this.ctx.mmtActivator.lease(appIdOfScope(scope), 'chat')
        } catch (error) {
          return refuse(ProtocolErrorCode.UNSPECIFIED, messageOf(error))
        }
      }
      const handle = await this.ctx.mmtAppAgents.getOrResume(scope)
      // Asked again with nothing awaited between here and `followup`: a reset
      // during the awaits above rebinds the scope, and the message would enter
      // the NEW conversation. Once it is in the inbox the window is closed — a
      // reset disposes the agent and discards its inbox with it. No
      // `agent/pre-step` policy could do this job: DSH claims one follow-up per
      // turn, and a `reject` ends the driver without re-reading the inbox,
      // stranding every message queued behind the stale one.
      if (stale()) return refuse(ProtocolErrorCode.STALE_CONVERSATION, staleMessage)
      const retryAfterMs = this.limiter.charge(conn.deviceId, 'turn')
      if (retryAfterMs > 0)
        return refuse(ProtocolErrorCode.RATE_LIMITED, 'too many turns', retryAfterMs)

      const content: ContentBlock[] = []
      if (input.text.trim() !== '') content.push({ type: 'text', text: input.text })
      if (image !== undefined) content.push({ type: 'image', attachment: image })
      // The user said something in this scope, so any escalation question the
      // agent asked there is answered (or abandoned): lift the re-tap block, as
      // v1's `onChatInput` did. Here, after every refusal, so an input the
      // agent never sees leaves the question open.
      this.ctx.mmtUiActions.clearEscalation(scope)
      // A resend can find its own first copy still queued in the inbox, which
      // neither check above sees: one the host went down with is replayed from
      // the session log when the agent resumes, but the in-flight set died with
      // the old process and nothing is recorded until a claim. Nothing wakes an
      // agent on resume either, so that copy would sit there until some other
      // message ran it — beside this one. The resend takes its place instead:
      // one run, and a woken driver. (Every dispose — reset, update, eviction,
      // a clean shutdown — clears the inbox, so this is the crash case.)
      const stranded = handle.agent.inbox.nextTurn.find((m) => requestIdOf(m) === requestId)
      if (stranded !== undefined) handle.agent.inbox.remove(stranded.id)
      handle.agent.followup(
        createUserMessage({
          content,
          source: { kind: 'moumantai', channel: 'chat', requestId, deviceId: conn.deviceId },
        }),
      )
      accepted = true
      const held = lease
      void this.follow(handle.agent.ctx, requestId).then(() => held?.release())
      return true
    } finally {
      if (!accepted) {
        this.inFlight.delete(requestId)
        lease?.release()
      }
    }
  }

  /**
   * Admit a chat input's image, if it carries one: the store is mounted, the
   * MIME type is one it takes, the route's model sees images, and the store
   * decodes and keeps the bytes.
   *
   * @returns the stored image, `undefined` for an input with none, or the
   *   refusal's message.
   */
  private async admitImage(input: ChatTurnInput): Promise<ImageAttachmentRef | undefined | string> {
    // Empty bytes are wire-equivalent to "no attachment" (chat.proto's own
    // comment on `image_data`).
    if (input.imageData === undefined || input.imageData.length === 0) return undefined
    // Read once: the store's row can unmount while this input is in flight.
    const attachments = this.attachments
    if (attachments === undefined) return 'this host cannot store images'
    const mediaType = narrowImageMediaType(input.imageMimeType, attachments.imageLimits.mediaTypes)
    if (mediaType === undefined) {
      return `unsupported image type: ${input.imageMimeType ?? '(missing)'}`
    }
    // Refused only when the resolved route is KNOWN not to take images.
    // `inputModalities` follows `dsh-llm`'s contract: absent means UNKNOWN, so
    // the turn proceeds and a provider that truly cannot see the image fails
    // inside the turn itself. `resolveModelInfo`, not `prepareCall`: this is a
    // capability lookup, and the turn prepares its own call.
    const selection = this.ctx.agentDefaultModel.currentSelection()
    const info = await this.ctx.llm.resolveModelInfo(selection.provider, selection.model)
    if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
      return 'the current model does not accept images'
    }
    try {
      return await attachments.saveImage({ data: input.imageData, mediaType })
    } catch (error) {
      this.ctx.logger.warn(error)
      return isImageAdmissionError(error) ? error.message : 'the host could not store the image'
    }
  }

  /**
   * Follow one accepted message out of the agent's inbox.
   *
   * The returned promise settles when the agent claims the message, or after
   * `idleWaitMs`: the caller's `chat` lease is held that long so the app is
   * not evicted between `followup` and the turn opening, and a turn already
   * running can hold the inbox far longer than a lease is worth.
   *
   * The request id stays in {@link inFlight} longer — until the turn that
   * claimed the message ends, by when the claim is recorded, or until the
   * agent is disposed with the message still unclaimed (a reset, an update or
   * an eviction discards its inbox, and the device's resend must then run).
   */
  private follow(agentCtx: Context, requestId: string): Promise<void> {
    const tracked = trackMessage(agentCtx, (message) => requestIdOf(message) === requestId)
    void tracked.ended.then(() => this.inFlight.delete(requestId))
    return new Promise<void>((resolve) => {
      const cancelTimer = this.ctx.timeout(resolve, this.config.idleWaitMs)
      void tracked.claimed.then(() => {
        cancelTimer()
        resolve()
      })
    })
  }

  /**
   * A dev-chat message: find the draft for the scope the device typed in (its
   * app, or home for a new app), creating one if there is none, then hand the
   * message to the draft's edit agent on `edit:<draftId>` through the ordinary
   * chat path — same idempotency, budgets and refusals.
   *
   * Every device whose dev input arrived before the draft was announced — the
   * one that started it, and any that joined the create in flight — previews
   * it (v1's creator rule, which the PWA mirrors); every sender is subscribed
   * to its dev thread. A create that fails is refused against the input, so
   * its bubble ends.
   *
   * A resend of an input already taken is acknowledged with the thread's
   * window and nothing else — it neither counts twice nor, after a discard,
   * starts a new draft — and the draft counts a message only once the edit
   * agent has it.
   *
   * `origin_conversation_id` is deliberately NOT passed on. A client stamps an
   * offline-queued input with the conversation of the scope the input names —
   * for a dev input that is the APP chat's — so the claim says nothing about
   * the dev thread, and comparing it there would refuse every replay as stale.
   */
  private async onDevInput(conn: Conn, scope: string, input: ChatInput): Promise<void> {
    const refuse = (message: string): void => {
      conn.send(
        errorFrame(ProtocolErrorCode.UNSPECIFIED, message, { clientMsgId: input.clientMsgId }),
      )
    }
    const gate = this.draftsFor(conn)
    if (!gate.ok) {
      refuse(gate.error)
      return
    }
    const drafts = gate.drafts
    if (input.clientMsgId && this.taken(input.clientMsgId)) {
      const landed = drafts.forScope(scope)
      if (landed !== undefined) {
        const thread = editScope(landed.draftId)
        conn.chatScopes.add(thread)
        await pushChatSnapshot(this.ctx, conn, thread)
      }
      return
    }
    // Refused before the create: by then the draft would exist for a message
    // the agent never sees.
    if (isEmptyInput(input)) {
      refuse('chat text must not be empty')
      return
    }
    const joined = drafts.forScope(scope) === undefined
    let draft
    try {
      draft = await drafts.create(scope)
    } catch (error) {
      refuse(messageOf(error))
      return
    }
    if (joined) {
      conn.previews.add(draft.draftId)
      await this.refreshView(conn)
    }
    const thread = editScope(draft.draftId)
    conn.chatScopes.add(thread)
    const accepted = await this.onChatInput(conn, {
      scope: thread,
      text: input.text,
      ...(input.clientMsgId === undefined ? {} : { clientMsgId: input.clientMsgId }),
      ...(input.imageData === undefined ? {} : { imageData: input.imageData }),
      ...(input.imageMimeType === undefined ? {} : { imageMimeType: input.imageMimeType }),
    })
    if (accepted) await drafts.noteMessage(draft.draftId)
  }

  /** Reset a draft's dev conversation; the draft, its files and its preview stay. */
  private async onDevReset(conn: Conn, scope: string): Promise<void> {
    const gate = this.draftsFor(conn)
    if (!gate.ok) {
      conn.send(errorFrame(ProtocolErrorCode.UNSPECIFIED, gate.error))
      return
    }
    const draftId = scopeToDraftId(scope)
    const draft = draftId === null ? gate.drafts.forScope(scope) : gate.drafts.get(draftId)
    if (draft === undefined) {
      conn.send(errorFrame(ProtocolErrorCode.UNSPECIFIED, `no such draft: ${scope}`))
      return
    }
    await gate.drafts.resetThread(draft.draftId)
  }

  /**
   * Run one draft request and answer it with its `DraftActionResult` — always:
   * when the plane is not mounted, when the device may not use it, and when
   * the request throws (the error text, not the generic frame `dispatch`
   * sends, so the dev surface can show why).
   */
  private async onDraftAction(
    conn: Conn,
    draftId: string,
    run: (drafts: DraftsRuntime) => DraftOutcome | Promise<DraftOutcome>,
  ): Promise<void> {
    const gate = this.draftsFor(conn)
    let outcome: DraftOutcome
    try {
      outcome = gate.ok ? await run(gate.drafts) : gate
    } catch (error) {
      this.ctx.logger.warn(error)
      outcome = { ok: false, error: messageOf(error) }
    }
    conn.send(draftActionResultFrame(draftId, outcome))
  }

  /**
   * Opt this connection in to (or out of) previewing one draft, then re-send
   * what it sees: the catalog (a new-app draft's entry), and the viewed app
   * from whichever instance now serves it.
   *
   * Opting out of a draft that is gone is still `ok` — the device ends up
   * where it asked to be. Opting in to one is not: that answer is what lets a
   * reconnecting client prune an opt-in it persisted for a draft that was
   * promoted or discarded while it was away (v1 parity).
   */
  private async onPreviewOptIn(conn: Conn, draftId: string, on: boolean): Promise<void> {
    let changed = false
    await this.onDraftAction(conn, draftId, (drafts) => {
      if (on && drafts.get(draftId) === undefined) return notFound(draftId)
      if (on) conn.previews.add(draftId)
      else conn.previews.delete(draftId)
      changed = true
      return { ok: true }
    })
    if (changed) await this.refreshView(conn)
  }

  /**
   * Feed one inbound audio chunk to the relay and relay what comes back.
   *
   * @param conn - the connection the chunk arrived on.
   * @param relay - the mounted pipeline, read once by the caller so a row that
   *   disposes mid-utterance cannot make this `undefined` halfway through.
   * @param buf - the whole binary frame, envelope included.
   */
  private async onAudioFrame(conn: Conn, relay: VoiceRelay, buf: Uint8Array): Promise<void> {
    const chunk = readAudioFrame(buf)
    if (chunk === null) {
      if (conn.noticeForeignBinary()) {
        this.ctx.logger.debug(
          `dropping audio frame from ${conn.deviceId}: not PCM16 @ 16 kHz on a parseable scope`,
        )
      }
      return
    }
    const events = await relay.handleAudioInput({
      voiceKey: conn.sessionId,
      scope: chunk.scope,
      data: chunk.data,
      format: 'pcm16',
      sampleRate: chunk.sampleRate,
      final: chunk.final,
    })
    // Only a `final` chunk can yield a transcript, so its id is the utterance's.
    await this.dispatchVoice(conn, chunk.scope, events, chunk.final ? chunk.clientMsgId : undefined)
  }

  /**
   * Put one relay event stream on the wire.
   *
   * Shared by both directions, because both produce the same union: an audio
   * chunk arriving and a `ttsRequest` arriving.
   *
   * A transcript is a user turn and goes through {@link onChatInput}, which is
   * what makes a dictated message cost the same turn budget as a typed one and
   * land in the same log. It carries the final chunk's `client_msg_id`, so a
   * clip a client replays from its offline queue is acknowledged, not run
   * again — the same idempotency a typed message gets.
   *
   * @param conn - the connection the events belong to.
   * @param scope - the scope the utterance was recorded on.
   * @param events - what the relay returned.
   * @param clientMsgId - the utterance's id, when the client named it.
   */
  private async dispatchVoice(
    conn: Conn,
    scope: string,
    events: VoiceRelayEvent[],
    clientMsgId?: string,
  ): Promise<void> {
    for (const event of events) {
      switch (event.type) {
        case 'voiceState':
          conn.voiceState = event.state
          conn.send(voiceStateFrame(event.state))
          break
        case 'transcript':
          await this.onChatInput(conn, {
            scope,
            text: event.text,
            ...(clientMsgId === undefined ? {} : { clientMsgId }),
          })
          break
        case 'audioChunk':
          conn.sendBytes(ttsChunkFrame(event.data, event.sampleRate, event.final))
          this.watchDrain(conn)
          break
        case 'error':
          this.ctx.logger.warn(`voice: ${event.message} (device ${conn.deviceId})`)
          // `audio_overflow` has its own code because the client can act on it
          // — stop capturing and tell the user — where a failed STT call can
          // only be reported. No `voiceState` is forced here: every path in the
          // relay that yields an error yields the IDLE transition beside it, so
          // this stays a projection of what it returned rather than a second
          // opinion about it.
          conn.send(
            errorFrame(
              event.message.startsWith('audio_overflow')
                ? ProtocolErrorCode.AUDIO_OVERFLOW
                : ProtocolErrorCode.UNSPECIFIED,
              event.message,
            ),
          )
          break
      }
    }
  }

  /**
   * Relay one tap.
   *
   * The agent plane owns the whole tap: the lease, the FIFO behind the running
   * turn, the missing-inputs gate and the escalation follow-up. The shell's job
   * is to hand it over and relay the answer — detached from the inbound queue,
   * because a tap waits behind the scope's turn and the frames after it must
   * not.
   */
  private onAction(
    conn: Conn,
    tap: {
      /** Empty when the client does not state one; the view scope then decides. */
      appId: string
      appBuild: number | undefined
      faceId: string
      actionId: string
      inputs: Record<string, unknown>
      clientCommandId: string
      ask: boolean
    },
  ): void {
    const clientCommandId = tap.clientCommandId || crypto.randomUUID()
    const appId = tap.appId === '' ? appIdOfScope(conn.viewScope) : tap.appId
    const request: UiActionRequest = {
      appId,
      faceId: tap.faceId,
      actionId: tap.actionId,
      inputs: tap.inputs,
      clientCommandId,
      deviceId: conn.deviceId,
      ...(tap.appBuild === undefined ? {} : { appBuild: tap.appBuild }),
      ...(tap.ask ? { askAgent: true } : {}),
    }
    // A device previewing a draft of this app tapped the PREVIEW: it runs on
    // the draft's instance and its shadow database, never on the live app.
    // Either plane answers a `clientCommandId` it has seen with its first
    // answer (`TapLedger`), so the shell keeps no tap memory of its own.
    const drafts = this.drafts
    const instance = drafts?.previewInstance(appId, conn.previews)
    const tapped =
      drafts !== undefined && instance !== undefined
        ? drafts.tap(instance, request)
        : this.ctx.mmtUiActions.invoke(request)
    void tapped
      .then((result: UiActionResult) => {
        conn.send(uiActionResultFrame(toWireUiActionResult(result)))
        // The chat that will carry the question is the tapped app's — the
        // device may have moved on since, and its view scope with it.
        if (result.status === 'escalated') conn.send(uiActionEscalatedFrame(appIdToScope(appId)))
      })
      .catch((error: unknown) => this.answerFailure(conn, error))
  }

  // -------------------------------------------------------------------------
  // Outbound fan-out
  // -------------------------------------------------------------------------

  /**
   * Fan one chat publication out to the devices viewing that scope, and to
   * those that asked for it (a draft's dev thread).
   *
   * The frame `mmtChat` published is used as-is rather than re-snapshotted:
   * re-reading here would race a second publication and hand two devices
   * different windows under the same revision.
   */
  private onChatPublished(scope: string, kind: PublishKind, frame: ChatSnapshotFrame): void {
    // Measured once for the whole fan-out: `has_more` describes the LOG, not
    // the connection, so asking the projection once per publication rather than
    // once per device is both correct and cheaper. A delta carries no such
    // field, so the read is skipped for one.
    const hasMore = kind === 'snapshot' ? olderRowsExist(this.ctx, scope, frame) : false
    // Read once for the same reason, and at publish time: a rebind publishes
    // its snapshot synchronously, so this is the conversation `frame` shows.
    const conversationId = kind === 'snapshot' ? this.ctx.mmtAppAgents.conversationOf(scope) : ''
    for (const conn of this.byDevice.values()) {
      if (conn.viewScope !== scope && !conn.chatScopes.has(scope)) continue
      conn.publish(`chat:${scope}`, () =>
        chatFrame(kind, scope, frame, { hasMore, conversationId }),
      )
      this.watchDrain(conn)
    }
  }

  /**
   * Forward a draft's state change to the dev clients, and re-send what a
   * connection previewing it sees: a reload may have swapped or dropped the
   * preview, and a new app's first build adds its catalog entry. A promoted or
   * discarded draft is gone, so every connection lets go of it — its preview
   * falls back to the live app and its dev thread is no longer delivered.
   */
  private onDraftChanged({ draft, status, error }: DraftChangedEvent): void {
    const draftId = draft.draftId ?? ''
    const ended = status === DraftStatus.PROMOTED || status === DraftStatus.DISCARDED
    const frame = draftStateFrame(draft, status, error)
    // The retired instance's face counters: no key will ever name it again.
    if (ended) {
      for (const key of this.faceRevision.keys()) {
        if (key.startsWith(`draft.${draftId}/`)) this.faceRevision.delete(key)
      }
    }
    for (const conn of this.byDevice.values()) {
      if (this.isDevPhone(conn)) conn.send(frame)
      if (ended) conn.chatScopes.delete(editScope(draftId))
      if (!conn.previews.has(draftId)) continue
      if (ended) conn.previews.delete(draftId)
      void this.refreshView(conn).catch((err: unknown) => this.ctx.logger.warn(err))
    }
  }

  /** The edit agent's checklist, to the connections subscribed to its dev thread. */
  private onDraftTodos({ draftId, todos }: DraftTodosEvent): void {
    const scope = editScope(draftId)
    const frame = chatTodosFrame(scope, this.ctx.mmtAppAgents.conversationOf(scope), todos)
    for (const conn of this.byDevice.values()) {
      if (!conn.chatScopes.has(scope)) continue
      // Disposable: a full snapshot, so a newer list replaces an undelivered one.
      conn.publish(`todos:${scope}`, () => frame)
      this.watchDrain(conn)
    }
  }

  /**
   * Whether a connection is a dev client: draft lifecycle frames go to phones
   * on a dev-mode host (v1 sent them to every PHONE session; its drafts only
   * existed in dev mode). Watches and panels never render a dev surface.
   */
  private isDevPhone(conn: Conn): boolean {
    return this.config.devMode && conn.deviceClass === DeviceClass.PHONE
  }

  /**
   * The drafts plane as `conn` may use it: mounted, and `conn` a dev client
   * ({@link isDevPhone} — the same connections that hear `DraftStateChanged`).
   * Every draft request and dev input goes through here, so a device that is
   * never told about drafts cannot drive one either.
   */
  private draftsFor(conn: Conn): { ok: true; drafts: DraftsRuntime } | DraftRefused {
    if (this.drafts === undefined) return DRAFTS_OFF
    if (!this.isDevPhone(conn)) return NOT_A_DEV_CLIENT
    return { ok: true, drafts: this.drafts }
  }

  /**
   * One `CREATED` per draft to a dev client — v1's on-connect replay, sent
   * right after `helloOk` and again when the plane mounts after the device
   * connected. The client rebuilds its draft list from it (and re-sends its
   * opt-ins and dev-thread requests, both of which died with the old socket).
   */
  private replayDrafts(conn: Conn): void {
    const gate = this.draftsFor(conn)
    if (!gate.ok) return
    for (const draft of gate.drafts.list()) {
      const summary = gate.drafts.summary(draft.draftId)
      if (summary !== undefined) conn.send(draftStateFrame(summary, DraftStatus.CREATED))
    }
  }

  /**
   * Fan one resolved face out to the connections that care.
   *
   * `deviceId` is set when the resolution was device-scoped by params, in which
   * case exactly one connection may see it; otherwise every connection on that
   * scope does. `instance` is what the faces runtime resolved — an app, or a
   * draft preview — so a connection sees it only when that instance is the one
   * serving the app it views.
   */
  private onFaceUpdated(instance: string, faceId: string, deviceId?: string): void {
    for (const conn of this.byDevice.values()) {
      if (deviceId !== undefined && conn.deviceId !== deviceId) continue
      const target = this.previews.target(conn, appIdOfScope(conn.viewScope))
      if (target.instance !== instance) continue
      pushFace(this.ctx, conn, target, faceId, this.stamps)
      this.watchDrain(conn)
    }
  }

  /**
   * Send one device to an app — the launcher tap, and the model's `navigate`.
   *
   * The mini-app plane never names the device server: it emits
   * `moumantai/navigate/requested` and the shell answers with the wire message.
   * It moves the connection's view, so it takes its place on the connection's
   * inbound queue like the `viewing` frames it races.
   */
  private navigate(deviceId: string, appId: string, faceId?: string): Promise<void> {
    const conn = this.byDevice.get(deviceId)
    if (conn === undefined) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      conn.serially(() => this.moveTo(conn, appId, faceId).then(resolve, reject))
    })
  }

  private async moveTo(conn: Conn, appId: string, faceId?: string): Promise<void> {
    const scope = appIdToScope(appId)
    conn.viewScope = scope
    conn.faceId = faceId
    await this.ctx.mmtDevices.noteFocus(conn.deviceId, {
      scope,
      ...(faceId === undefined ? {} : { faceId }),
    })
    conn.send(navigateFrame(appId, faceId))
    this.announceView(conn)
    await pushApp(this.ctx, conn, this.previews.target(conn, appId), this.stamps)
    await pushChatSnapshot(this.ctx, conn, scope)
  }

  /**
   * Move one device to an app from outside the wire (the admin realm, a test).
   * @param deviceId - the target device.
   * @param appId - the app to show.
   */
  async setDeviceFocus(deviceId: string, appId: string): Promise<void> {
    await this.navigate(deviceId, appId)
  }

  // -------------------------------------------------------------------------

  /**
   * Re-send what a connection sees after the instance serving it may have
   * changed — an opt-in or out, or a draft built, dropped, promoted or
   * discarded under it.
   */
  private async refreshView(conn: Conn): Promise<void> {
    pushCatalog(this.ctx, conn, this.stamps, this.previews)
    this.announceView(conn)
    const target = this.previews.target(conn, appIdOfScope(conn.viewScope))
    await pushApp(this.ctx, conn, target, this.stamps)
    this.watchDrain(conn)
  }

  /**
   * Tell the planes what this connection is looking at (contract §2).
   *
   * The scope names the serving INSTANCE, so a device previewing a draft mounts
   * the draft's faces (and its view state), and the live app's agent is not
   * told about a screen that is not its own. The device's persisted focus keeps
   * the wire scope (`mmtDevices.noteFocus`, by the callers).
   */
  private announceView(conn: Conn, params?: Record<string, unknown>): void {
    const { instance } = this.previews.target(conn, appIdOfScope(conn.viewScope))
    this.ctx.emit('moumantai/view/changed', {
      deviceId: conn.deviceId,
      scope: appIdToScope(instance),
      ...(conn.faceId === undefined ? {} : { faceId: conn.faceId }),
      ...(params === undefined ? {} : { params }),
    })
  }

  /** Warm the apps beside the one a connection settled on, once it stops moving. */
  private scheduleNeighbours(conn: Conn, already: Set<string>): void {
    // A device that left mid-bootstrap has a disposed scope to arm nothing on.
    if (!conn.open) return
    conn.debounce(this.config.neighbourDebounceMs, () => {
      if (!conn.open) return
      conn.startFlowing()
      void warmNeighbours(this.ctx, conn, already, this.stamps, this.previews).catch(
        (error: unknown) => this.ctx.logger.warn(error),
      )
    })
  }

  /** Start this connection's drain poll if it has fallen behind. */
  private watchDrain(conn: Conn): void {
    conn.watchDrain(DRAIN_POLL_MS)
  }

  /**
   * Close every socket — bound or still mid-handshake — and wait for the close
   * frames (bounded by `idleWaitMs`).
   */
  private async closeAllSockets(): Promise<void> {
    const sockets = [...[...this.byDevice.values()].map((conn) => conn.ws), ...this.unbound]
    this.byDevice.clear()
    this.bySession.clear()
    this.unbound.clear()
    await Promise.all(
      sockets.map(
        (ws) =>
          new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) {
              resolve()
              return
            }
            const done = setTimeout(() => {
              ws.terminate()
              resolve()
            }, this.config.idleWaitMs)
            ws.once('close', () => {
              clearTimeout(done)
              resolve()
            })
            ws.close(1001, 'server shutting down')
          }),
      ),
    )
  }
}

export default DeviceServer
