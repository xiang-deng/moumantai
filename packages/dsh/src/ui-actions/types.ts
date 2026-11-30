/**
 * The UI-action vocabulary: what a tap asks for, and the five ways it can end.
 */
import { z } from 'zod'
import { UiActionStatus as WireUiActionStatus } from '@moumantai/protocol/generated/moumantai/v1'

/** One tap, as the shell hands it to the agent plane. */
export interface UiActionRequest {
  /** The device that produced the tap; a result is device-scoped. */
  deviceId: string
  /** Wire app id (`kebab-case`); `'home'` for Home. */
  appId: string
  /** The face the component lives on. */
  faceId: string
  /**
   * Component id of the tapped component — the only accepted tap identity.
   *
   * A tool name used to be accepted here as a transitional fallback; it was
   * deleted in `59275f99` once all four clients sent component ids. An
   * `actionId` naming no component on this face now resolves to nothing and
   * the tap is refused, rather than being retried as a tool name.
   */
  actionId: string
  /** Resolved arguments, already substituted client-side. */
  inputs: Record<string, unknown>
  /** Client-generated id; the unit of retry and of escalation blocking. */
  clientCommandId: string
  /**
   * Which BUILD of the app the tapped screen was rendered from.
   *
   * Absent means the client makes no claim — which is now distinguishable from
   * claiming zero. It used to be `0 = don't care`, so a client that simply
   * never set the field was indistinguishable from one opting out, and the
   * staleness check silently did nothing for three of the four clients.
   */
  appBuild?: number
  /** The user chose "ask the agent" instead of filling the modal. */
  askAgent?: boolean
  /** The device request's cancellation. */
  signal?: AbortSignal
}

/** The tool ran and the face was refreshed. */
export interface UiActionOk {
  status: 'ok'
  clientCommandId: string
}

/**
 * The tool needs values the tap did not carry. `jsonSchema` is the tool's own
 * parameter schema, serialized, so the client can build a modal without a
 * round trip. Nothing was logged and no token was spent.
 */
export interface UiActionMissingInputs {
  status: 'missing_inputs'
  clientCommandId: string
  /** The required fields that were absent, in schema order. */
  fields: string[]
  /** JSON Schema of the tool's parameters. */
  jsonSchema: string
}

/** The agent is busy and the queue could not absorb this tap. Retry is safe. */
export interface UiActionBusy {
  status: 'busy'
  clientCommandId: string
}

/** The tool ran and failed, or the tap named something that does not exist. */
export interface UiActionError {
  status: 'error'
  clientCommandId: string
  message: string
}

/** The tap became a chat question; the answer arrives on the chat surface. */
export interface UiActionEscalated {
  status: 'escalated'
  clientCommandId: string
}

/** How one tap ended. Separate interfaces so `status` narrows. */
export type UiActionResult =
  | UiActionOk
  | UiActionMissingInputs
  | UiActionBusy
  | UiActionError
  | UiActionEscalated

/** `UiActionResult.status` as the wire spells it. */
export type UiActionStatus = UiActionResult['status']

/** The union's `status` as the closed wire enum spells it (T5.5). */
const WIRE_STATUS: Readonly<Record<UiActionStatus, WireUiActionStatus>> = {
  ok: WireUiActionStatus.OK,
  missing_inputs: WireUiActionStatus.MISSING_INPUTS,
  busy: WireUiActionStatus.BUSY,
  error: WireUiActionStatus.ERROR,
  escalated: WireUiActionStatus.ESCALATED,
}

/** The `UiActionResult` wire message as `create()` wants it. */
export interface WireUiActionResult {
  clientCommandId: string
  status: WireUiActionStatus
  fields: string[]
  jsonSchema?: string
  error?: string
}

/**
 * Project a result onto the `UiActionResult` wire message.
 *
 * The variant-only fields are OPTIONAL on the wire now, so a status that does
 * not carry them omits them rather than sending an empty string a client would
 * have to tell apart from a genuine "". The union is unchanged; this function
 * is the whole of the wire mapping.
 */
export function toWireUiActionResult(result: UiActionResult): WireUiActionResult {
  return {
    clientCommandId: result.clientCommandId,
    status: WIRE_STATUS[result.status],
    fields: result.status === 'missing_inputs' ? result.fields : [],
    ...(result.status === 'missing_inputs' ? { jsonSchema: result.jsonSchema } : {}),
    ...(result.status === 'error' ? { error: result.message } : {}),
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** v1's escalation safety timeout: long enough for one model turn to answer. */
export const ESCALATION_TIMEOUT_MS = 60_000

/** v1's pending-question timeout: long enough for a briefly-distracted user. */
export const PENDING_ESCALATION_MS = 30 * 60_000

/**
 * Row config. `.prefault({})` because Cordis hands a plugin `undefined` when
 * the row carries no `config:` block, and a bare `z.object()` rejects that.
 */
export const Config = z
  .object({
    /**
     * Outstanding taps per agent, the running one included. A tap that arrives
     * with the queue full is refused with `busy` rather than waiting unbounded.
     */
    queueDepth: z.number().int().positive().default(5),
    /**
     * How long a queued tap waits for the running turn to reach idle before it
     * gives up with `busy`.
     */
    maxWaitMs: z.number().int().positive().default(8_000),
    /** How long one escalation turn may take before the block is lifted. */
    escalationTimeoutMs: z.number().int().positive().default(ESCALATION_TIMEOUT_MS),
    /** How long an unanswered escalation question blocks re-taps. */
    pendingEscalationMs: z.number().int().positive().default(PENDING_ESCALATION_MS),
  })
  .prefault({})

export type UiActionConfig = z.infer<typeof Config>

// ---------------------------------------------------------------------------
// Component → action resolution
// ---------------------------------------------------------------------------
