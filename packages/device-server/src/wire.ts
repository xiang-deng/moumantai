/**
 * The wire boundary: every byte the shell encodes or decodes is built here.
 *
 * Keeping the projections in one file rather than inline at the call sites is
 * what makes a dropped field visible — the encode path is a set of pure
 * functions a test can drive through real binary frames without a socket.
 *
 * @module @moumantai/device-server/wire
 */
import { create, toBinary, type JsonObject, type MessageInitShape } from '@bufbuild/protobuf'
import {
  AudioFormat,
  ChatKind,
  ChatRole,
  ChatWindowEntrySchema,
  DeviceClass,
  DeviceClassSchema,
  ProjectionResourceKind,
  ServerMessageSchema,
  SizeClass,
  TurnStatus,
  UiActionResultSchema,
  VoiceStateSchema,
} from '@moumantai/protocol/generated/moumantai/v1'
import type {
  AppVariant,
  ClientHello,
  ComponentDef,
  DraftStatus,
  DraftSummarySchema,
  ProtocolErrorCode,
  ServerMessage,
  TodoItemSchema,
  VoiceStateValue,
} from '@moumantai/protocol/generated/moumantai/v1'
import {
  audioChunkHeader,
  decodeAudioHeader,
  encodeAudioFrame,
  parseBinaryFrame,
  parseScope,
  scopeToDraftId,
} from '@moumantai/protocol'
import type { toWireUiActionResult } from '@moumantai/dsh'
import type { ChatEntry, ChatSnapshotFrame, ChatTurnStatus, PublishKind } from '@moumantai/dsh'

/**
 * The `UiActionResult` wire message as `create()` wants it. Taken from the
 * mapper's own return type rather than re-declared: the agent plane owns the
 * union → enum projection, and a second declaration here could drift from it.
 */
export type WireUiActionResult = ReturnType<typeof toWireUiActionResult>

/** A stamped resource revision, in the shape `create()` wants. */
export interface WireStamp {
  epoch: bigint
  generation: bigint
  revision: bigint
}

/** Chat roles as the wire spells them. */
const WIRE_ROLE: Readonly<Record<ChatEntry['role'], ChatRole>> = {
  user: ChatRole.USER,
  assistant: ChatRole.ASSISTANT,
  system: ChatRole.SYSTEM,
}

/**
 * The projection's turn status as the closed wire enum spells it. A log no turn
 * has run in is `UNSPECIFIED` — "no turn to speak of" — because every client
 * renders `PENDING` as "thinking", and a fresh or reset conversation is idle.
 */
const WIRE_TURN_STATUS: Readonly<Record<ChatTurnStatus, TurnStatus>> = {
  none: TurnStatus.UNSPECIFIED,
  running: TurnStatus.RUNNING,
  completed: TurnStatus.COMPLETED,
  failed: TurnStatus.FAILED,
  aborted: TurnStatus.ABORTED,
}

/**
 * Project one folded chat row onto the wire's `ChatWindowEntry`.
 *
 * Two rows carry a `status`, and they never overlap: a UI-action command row's
 * settled `outcome`, and a user row whose turn ended without success —
 * `failure`, with the short `failure_reason` tag v1 put beside it. Every other
 * row is complete by construction and leaves `status` unset.
 */
export function toWireChatEntry(entry: ChatEntry): MessageInitShape<typeof ChatWindowEntrySchema> {
  return {
    id: entry.id,
    seq: BigInt(entry.seq),
    role: WIRE_ROLE[entry.role],
    text: entry.text,
    createdAt: new Date(entry.time).toISOString(),
    ...(entry.source === undefined ? {} : { source: entry.source }),
    ...(entry.clientCommandId === undefined ? {} : { clientMsgId: entry.clientCommandId }),
    ...(entry.originDeviceId === undefined ? {} : { originDeviceId: entry.originDeviceId }),
    ...(entry.outcome === undefined
      ? {}
      : { status: entry.outcome === 'success' ? TurnStatus.COMPLETED : TurnStatus.FAILED }),
    ...(entry.failure === undefined
      ? {}
      : { status: WIRE_TURN_STATUS[entry.failure.status], failureReason: entry.failure.reason }),
  }
}

/**
 * A chat `ProjectionSnapshot` / `ProjectionDelta` for one scope.
 *
 * `turn_status` is the projection's own fold state, not a per-connection flag:
 * a second device that never sent the prompt renders "thinking" from this field
 * alone (v1 parity).
 *
 * `has_more` is a MEASURED value the caller passes in, not something derivable
 * from the window: a log whose oldest visible row IS seq 1 has nothing older,
 * and a fold that dropped rows below `CHAT_RETAIN` has plenty. `ChatProjection`
 * `fetchOlderPage` answers it by looking — see `bootstrap.ts` `olderRowsExist`.
 *
 * `conversation_id` is the scope's current conversation, which a client stamps
 * as `ChatInput.origin_conversation_id` on input it queues offline — the claim
 * the stale-input refusal compares against. Snapshot only: the
 * conversation changes only on a rebind, and a rebind always publishes one.
 *
 * @param kind - `snapshot` replaces the client's log; `delta` is the window at
 *   `revision + 1` and is dropped by a client with a stamp gap.
 * @param scope - the chat scope.
 * @param frame - what `mmtChat` published.
 * @param snapshot - the two `snapshot`-only fields; `ChatDelta` carries neither.
 *   `hasMore`: whether rows older than this window exist (absent = `false`, so
 *   a caller that has not measured cannot advertise a page). `conversationId`:
 *   `mmtAppAgents.conversationOf(scope)`, empty for a scope never bound.
 * @returns the encoded server message.
 */
export function chatFrame(
  kind: PublishKind,
  scope: string,
  frame: ChatSnapshotFrame,
  { hasMore = false, conversationId = '' }: { hasMore?: boolean; conversationId?: string } = {},
): ServerMessage {
  const entries = frame.payload.messages.map(toWireChatEntry)
  const turnStatus = WIRE_TURN_STATUS[frame.payload.turnStatus]
  const stamp = {
    epoch: BigInt(frame.stamp.epoch),
    generation: BigInt(frame.stamp.generation),
    revision: BigInt(frame.stamp.revision),
  }
  const resource = { kind: ProjectionResourceKind.CHAT, scope }
  if (kind === 'snapshot') {
    return create(ServerMessageSchema, {
      payload: {
        case: 'projectionSnapshot',
        value: {
          stamp,
          resource,
          payload: {
            case: 'chat',
            value: {
              entries,
              throughSeq: BigInt(frame.payload.throughSessionSeq),
              hasMore,
              turnStatus,
              conversationId,
            },
          },
        },
      },
    })
  }
  return create(ServerMessageSchema, {
    payload: {
      case: 'projectionDelta',
      value: { stamp, resource, payload: { case: 'chat', value: { entries, turnStatus } } },
    },
  })
}

/** A paged `ChatHistoryMsg` answering one `FetchOlderMsg`. */
export function chatHistoryFrame(
  scope: string,
  conversationId: string,
  entries: readonly ChatEntry[],
  hasMore: boolean,
): ServerMessage {
  return create(ServerMessageSchema, {
    payload: {
      case: 'chatHistory',
      value: { scope, conversationId, entries: entries.map(toWireChatEntry), hasMore },
    },
  })
}

/** One catalog entry as the horizontal pager wants it. */
export interface WireAppInfo {
  appId: string
  label: string
  icon: string
  position: number
  /** M3 seed colour; Home has none (clients keep their default scheme). */
  themeSeed?: string
  /**
   * `DRAFT` only for a new-app draft's entry, appended for a connection that
   * previews it; an edit draft previews under its live app's own entry.
   */
  variant?: AppVariant
  /** The draft a `DRAFT` entry belongs to. */
  draftId?: string
  /** A new app has no agent before it is promoted, so its chat is hidden. */
  chatDisabled?: boolean
}

/** The stamped app catalog. */
export function appListFrame(apps: WireAppInfo[], stamp: WireStamp): ServerMessage {
  return create(ServerMessageSchema, { payload: { case: 'appList', value: { apps, stamp } } })
}

/** The face roster for one app — sent at hello and whenever the app rebinds. */
export function faceListFrame(
  appId: string,
  faces: { faceId: string; label: string; position: number }[],
): ServerMessage {
  return create(ServerMessageSchema, { payload: { case: 'faceList', value: { appId, faces } } })
}

/**
 * One resolved face, already filtered for the receiving device.
 *
 * `data` is a face's resolved data model, which the SDK types as
 * `Record<string, unknown>` because an author writes it in TypeScript; the wire
 * carries it as a `google.protobuf.Struct`, whose protobuf-es model is
 * `JsonObject`. The cast is the one place those two spellings of "arbitrary
 * JSON" meet, and it is safe because the value is already lossless JSON by the
 * time it gets here: `sanitizeFaceData` in
 * `packages/runtime/src/faces/json-data.ts` converts what has an obvious JSON
 * form (`Date` → ISO 8601, `bigint` → decimal string) and drops what does not,
 * logging the face and the path. Without that boundary a `Date` or a `Map`
 * would reach `toBinary` and serialize as `{}` — silently, on every device.
 *
 * `variant` is `DRAFT` when the face was resolved on a draft preview rather
 * than on the app itself; absent is LIVE.
 */
export function faceUpdateFrame(value: {
  scope: string
  appId: string
  faceId: string
  components: ComponentDef[]
  data: Record<string, unknown>
  stamp: WireStamp
  variant?: AppVariant
}): ServerMessage {
  return create(ServerMessageSchema, {
    payload: { case: 'faceUpdate', value: { ...value, data: value.data as JsonObject } },
  })
}

/** Server-driven navigation (a launcher tap, or the model's `navigate`). */
export function navigateFrame(appId: string, faceId?: string): ServerMessage {
  return create(ServerMessageSchema, {
    payload: { case: 'navigate', value: { appId, ...(faceId === undefined ? {} : { faceId }) } },
  })
}

/** The handshake reply. `dev_mode_enabled` is sent only when it is on. */
export function helloOkFrame(sessionId: string, devModeEnabled = false): ServerMessage {
  return create(ServerMessageSchema, {
    payload: {
      case: 'helloOk',
      value: { sessionId, ...(devModeEnabled ? { devModeEnabled } : {}) },
    },
  })
}

/** One tap's outcome. */
export function uiActionResultFrame(result: WireUiActionResult): ServerMessage {
  return create(ServerMessageSchema, {
    payload: { case: 'uiActionResult', value: create(UiActionResultSchema, result) },
  })
}

/** The "your tap became a chat question" cue, on the tapped app's scope. */
export function uiActionEscalatedFrame(scope: string): ServerMessage {
  return create(ServerMessageSchema, { payload: { case: 'uiActionEscalated', value: { scope } } })
}

/**
 * "Another device reset this conversation" — sent to the scope's other viewers
 * so they can say why their history went (v1 parity). `requesterSessionId` is
 * the session that asked, which a client compares against its own.
 */
export function resetNoticeFrame(
  scope: string,
  conversationId: string,
  requesterSessionId: string,
): ServerMessage {
  return create(ServerMessageSchema, {
    payload: {
      case: 'resetNotice',
      value: { scope, conversationId, requesterSessionId, timestamp: new Date().toISOString() },
    },
  })
}

/**
 * The answer to one draft request (`PreviewOptInRequest`, `Draft*Request`),
 * correlated by draft id. `error` is for a person, and only on a refusal.
 */
export function draftActionResultFrame(
  draftId: string,
  outcome: { ok: boolean; error?: string },
): ServerMessage {
  return create(ServerMessageSchema, {
    payload: {
      case: 'draftActionResult',
      value: {
        draftId,
        ok: outcome.ok,
        ...(outcome.ok || outcome.error === undefined ? {} : { error: outcome.error }),
      },
    },
  })
}

/**
 * One draft lifecycle notification. `draft` is the drafts plane's own
 * `DraftSummary` init (every field is decided there); `error` rides only a
 * `FAILED`.
 */
export function draftStateFrame(
  draft: MessageInitShape<typeof DraftSummarySchema>,
  status: DraftStatus,
  error?: string,
): ServerMessage {
  return create(ServerMessageSchema, {
    payload: {
      case: 'draftStateChanged',
      value: { draft, status, ...(error === undefined ? {} : { errorMessage: error }) },
    },
  })
}

/**
 * The edit agent's checklist for one draft's dev thread — a full snapshot,
 * framed on the thread's own `edit:<draftId>` scope.
 */
export function chatTodosFrame(
  scope: string,
  conversationId: string,
  todos: MessageInitShape<typeof TodoItemSchema>[],
): ServerMessage {
  return create(ServerMessageSchema, {
    payload: {
      case: 'chatTodosUpdate',
      value: { scope, conversationId, kind: ChatKind.DEV, todos },
    },
  })
}

/** One voice-pipeline state transition. */
export function voiceStateFrame(state: VoiceStateValue): ServerMessage {
  return create(ServerMessageSchema, {
    payload: { case: 'voiceState', value: create(VoiceStateSchema, { state }) },
  })
}

// ---------------------------------------------------------------------------
// Audio binary frames
//
// Audio does NOT ride a `ServerMessage`: it is the `[type][len][header][payload]`
// envelope `@moumantai/protocol`'s `binary-frame.ts` defines, so these two
// functions return and take raw bytes rather than a message.
// ---------------------------------------------------------------------------

/** The only inbound audio encoding the host serves (v1 parity). */
const VOICE_SAMPLE_RATE = 16000

/** One inbound audio chunk, after the envelope and the header have been read. */
export interface InboundAudio {
  /** The canonical scope the utterance was recorded on. */
  scope: string
  /** Raw PCM16 payload, as a zero-copy view over the frame. */
  data: Buffer
  sampleRate: number
  /** Last chunk of the utterance. */
  final: boolean
  /**
   * `AudioChunkHeader.client_msg_id`, when the client named the utterance. A
   * replayed clip carries the same id, so it keys the transcript's turn exactly
   * as `ChatInput.client_msg_id` keys a typed one.
   */
  clientMsgId?: string
}

/**
 * Read one inbound `BinaryFrameType.AUDIO` frame.
 *
 * Everything unsupported is `null` rather than an error frame: a client
 * streaming at 4 chunks a second repeats whatever it got wrong at that rate, so
 * the answer to a bad header is to drop it, not to mirror the flood back. The
 * accepted shape is v1's — PCM16 at 16 kHz with a scope the shell can parse —
 * and the scope is PARSED rather than taken verbatim for the same reason
 * `viewing.scope` is: it becomes the chat scope of the turn the transcript
 * opens.
 *
 * @param buf - the whole binary frame, envelope included.
 * @returns the chunk, or `null` when the frame is not one the host serves.
 */
export function readAudioFrame(buf: Uint8Array): InboundAudio | null {
  const parsed = parseBinaryFrame(buf)
  if (parsed === null) return null
  let header
  try {
    header = decodeAudioHeader(parsed.headerBytes)
  } catch {
    return null
  }
  if (header.format !== AudioFormat.PCM16 || header.sampleRate !== VOICE_SAMPLE_RATE) return null
  const scope = parseScope(header.scope)
  // A draft's dev conversation takes typed input only; a microphone speaks
  // into the scope the device is looking at, and no device looks at an edit.
  if (scope === null || scopeToDraftId(scope) !== null) return null
  return {
    scope,
    // A view, not a copy: `toBuf` already copied the frame off the socket.
    data: Buffer.from(parsed.payload.buffer, parsed.payload.byteOffset, parsed.payload.byteLength),
    sampleRate: header.sampleRate,
    final: header.final,
    ...(header.clientMsgId === undefined || header.clientMsgId === ''
      ? {}
      : { clientMsgId: header.clientMsgId }),
  }
}

/**
 * One outbound TTS chunk.
 *
 * The header carries no scope: a synthesis answers the session that asked for
 * it, and the client plays it wherever it is.
 */
export function ttsChunkFrame(data: Uint8Array, sampleRate: number, final: boolean): Uint8Array {
  return encodeAudioFrame(audioChunkHeader({ format: AudioFormat.PCM16, sampleRate, final }), data)
}

/** The optional fields of an {@link errorFrame}. */
export interface ErrorFrameOptions {
  /** Retry hint, for `RATE_LIMITED`. */
  retryAfterMs?: number
  /**
   * The `client_msg_id` of the input this error refuses. Set on every refusal
   * of one specific chat input, so the client can end THAT optimistic bubble
   * rather than guess which of its pending sends died.
   */
  clientMsgId?: string
}

/** A structured protocol error on the control channel. */
export function errorFrame(
  code: ProtocolErrorCode,
  message: string,
  { retryAfterMs, clientMsgId }: ErrorFrameOptions = {},
): ServerMessage {
  return create(ServerMessageSchema, {
    payload: {
      case: 'error',
      value: {
        code,
        message,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(clientMsgId === undefined || clientMsgId === '' ? {} : { clientMsgId }),
      },
    },
  })
}

/** Encode one server message, or `null` when it cannot be serialized. */
export function encode(msg: ServerMessage): Uint8Array | null {
  try {
    return toBinary(ServerMessageSchema, msg)
  } catch {
    return null
  }
}

/**
 * Map screen width (dp) and device class onto a size class.
 *
 * `DeviceClass.GLASS` always receives COMPACT — monochrome optical waveguides
 * (e.g. 480x640 @ 240dpi = 320dp) are 1D glanceable wearables, not phones.
 * Elsewhere: COMPACT ≤ 240 (watch 192, iot-small 240); EXPANDED above (phone
 * 390+, tablet, desktop, hmi-panel 320). A width of 0 is a hello that declared
 * no profile, which v1 read as a 390 dp phone — so it is EXPANDED.
 */
export function classifyWidth(width: number, deviceClass?: DeviceClass): SizeClass {
  if (deviceClass === DeviceClass.GLASS) return SizeClass.COMPACT
  return width > 0 && width <= 240 ? SizeClass.COMPACT : SizeClass.EXPANDED
}

/** Every `DeviceClass` a client may declare: the enum's own values, bar `UNSPECIFIED`. */
const DEVICE_CLASSES = new Set<number>(
  DeviceClassSchema.values.map((v) => v.number).filter((n) => n !== DeviceClass.UNSPECIFIED),
)

/**
 * Whether a `ClientHello` is one the server will bind a session to.
 *
 * A hello with no `device_id` is unpairable — there is nothing to allowlist —
 * and an out-of-range `device_class` means the client and the server disagree
 * about the enum, which would silently mis-filter every component.
 */
export function isValidHello(hello: ClientHello): boolean {
  return Boolean(hello.deviceId) && DEVICE_CLASSES.has(hello.deviceClass)
}

/** Normalize whatever `ws` hands a message listener into one buffer. */
export function toBuf(raw: ArrayBuffer | Buffer | Buffer[]): Uint8Array {
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (Array.isArray(raw)) return new Uint8Array(Buffer.concat(raw))
  return new Uint8Array(raw)
}
