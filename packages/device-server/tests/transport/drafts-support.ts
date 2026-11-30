/**
 * What the drafts transport suites share beyond `@moumantai/test-support`'s
 * drafts helpers (the dev boot — the shell in dev mode — the fixture checkout
 * and `resolvedTotal`): a few frame predicates and request builders.
 */
import {
  ADD_BUTTON,
  FIXTURE_APP_ID,
  bootDevHost,
  fixtureCheckout,
  resolvedTotal,
  type TestHost,
} from '@moumantai/test-support'
import { AppVariant, ChatKind } from '@moumantai/protocol/generated/moumantai/v1'
import type { MessageInitShape } from '@bufbuild/protobuf'
import type {
  ClientMessageSchema,
  DraftStatus,
  TurnStatus,
} from '@moumantai/protocol/generated/moumantai/v1'
import { connect, hello, ofCase, type Client, type Received } from './support.ts'

export const APP_ID = FIXTURE_APP_ID
export const SCOPE = `app:${APP_ID}`
export { ADD_BUTTON, bootDevHost as bootDev, fixtureCheckout as checkout, resolvedTotal as total }

/** A phone viewing `appId`, once its bootstrap chat snapshot has landed. */
export async function phoneOn(host: TestHost, deviceId: string, appId: string): Promise<Client> {
  const client = await connect(host.port, hello(deviceId, { currentAppId: appId }))
  await client.wait(ofCase('projectionSnapshot'), `${deviceId} bootstrap`)
  return client
}

/** Only frames that arrive after `mark` (an index into `client.received`). */
export function after(
  client: Client,
  mark: number,
  match: (r: Received) => boolean,
): (r: Received) => boolean {
  return (r) => client.received.indexOf(r) >= mark && match(r)
}

/** A `FaceUpdateMsg` for `faceId`, of the given variant (`undefined` = live). */
export function faceOf(faceId: string, variant: AppVariant | undefined) {
  return (r: Received): boolean =>
    r.msg.payload.case === 'faceUpdate' &&
    r.msg.payload.value.faceId === faceId &&
    r.msg.payload.value.variant === variant
}

/** Whether any draft-variant face reached this client. */
export function sawDraftFace(client: Client): boolean {
  return client.received.some(
    (r) => r.msg.payload.case === 'faceUpdate' && r.msg.payload.value.variant === AppVariant.DRAFT,
  )
}

/** The `DraftActionResult` answering one draft action. */
export function actionResultFor(draftId: string) {
  return (r: Received): boolean =>
    r.msg.payload.case === 'draftActionResult' && r.msg.payload.value.draftId === draftId
}

/** Read a received frame's `DraftActionResult`. */
export function actionResult(r: Received): { ok: boolean; error?: string } {
  if (r.msg.payload.case !== 'draftActionResult') throw new Error(`not a draft result: ${r.case}`)
  return { ok: r.msg.payload.value.ok, error: r.msg.payload.value.error }
}

/** A `PreviewOptInRequest`. */
export function optIn(draftId: string, on: boolean): MessageInitShape<typeof ClientMessageSchema> {
  return { payload: { case: 'previewOptIn', value: { draftId, optIn: on } } }
}

/** A tap on the checkout's `Add note` button. */
export function tapAdd(
  clientCommandId: string,
  appId: string,
  addButton: string,
): MessageInitShape<typeof ClientMessageSchema> {
  return {
    payload: {
      case: 'invokeAction',
      value: {
        appId,
        faceId: 'notes-list',
        actionId: addButton,
        clientCommandId,
        inputs: { content: 'from a tap' },
      },
    },
  }
}

/**
 * A dev-chat `ChatInput` (`kind = DEV`) on the app or home scope it drafts,
 * optionally stamped as the PWA stamps an offline-queued one.
 */
export function devInput(
  scope: string,
  text: string,
  clientMsgId: string,
  originConversationId?: string,
): MessageInitShape<typeof ClientMessageSchema> {
  return {
    payload: {
      case: 'chatInput',
      value: {
        scope,
        text,
        clientMsgId,
        kind: ChatKind.DEV,
        ...(originConversationId === undefined ? {} : { originConversationId }),
      },
    },
  }
}

/** A `DraftStateChanged` with this status (and, optionally, message count). */
export function draftState(status: DraftStatus, messageCount?: number) {
  return (r: Received): boolean =>
    r.msg.payload.case === 'draftStateChanged' &&
    r.msg.payload.value.status === status &&
    (messageCount === undefined || r.msg.payload.value.draft?.messageCount === messageCount)
}

/** The draft id a `DraftStateChanged` frame carries. */
export function draftIdOf(r: Received): string {
  if (r.msg.payload.case !== 'draftStateChanged') throw new Error(`not a draft state: ${r.case}`)
  return r.msg.payload.value.draft?.draftId ?? ''
}

/** Whether a frame is a chat projection frame for `scope`. */
export function chatOn(scope: string) {
  return (r: Received): boolean =>
    (r.msg.payload.case === 'projectionSnapshot' || r.msg.payload.case === 'projectionDelta') &&
    r.msg.payload.value.resource?.scope === scope
}

/** The newest chat window a client holds for `scope`: row texts, turn status, conversation. */
export function windowOf(
  client: Client,
  scope: string,
): { texts: string[]; turnStatus: TurnStatus | undefined; conversationId: string | undefined } {
  const last = client.received.filter(chatOn(scope)).at(-1)
  const payload =
    last?.msg.payload.case === 'projectionSnapshot' || last?.msg.payload.case === 'projectionDelta'
      ? last.msg.payload.value.payload
      : undefined
  if (payload?.case !== 'chat')
    return { texts: [], turnStatus: undefined, conversationId: undefined }
  return {
    texts: payload.value.entries.map((e) => e.text),
    turnStatus: payload.value.turnStatus,
    conversationId: 'conversationId' in payload.value ? payload.value.conversationId : undefined,
  }
}

/** The `UiActionResult` answering one tap. */
export function tapResultFor(clientCommandId: string) {
  return (r: Received): boolean =>
    r.msg.payload.case === 'uiActionResult' &&
    r.msg.payload.value.clientCommandId === clientCommandId
}
