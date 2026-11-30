import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { create } from '@bufbuild/protobuf'
import {
  DraftKind,
  DraftStateChangedSchema,
  DraftStatus,
  ErrorMessageSchema,
  TodoStatus,
  TurnStatus,
  type DraftActionResult,
} from '@moumantai/protocol/generated/moumantai/v1'
import { ChatScreen } from '../../src/chat/ChatScreen'
import {
  DraftPreviewBanner,
  applyDraftStateChanged,
  applyHelloOk,
  applyServerError,
} from '../../src/App'
import { useAppStore } from '../../src/renderer/stores/app-store'
import { preDraftKey, useChatStore, type ChatMessageDisplay } from '../../src/stores/chat-store'
import { useConnectionStore } from '../../src/stores/connection-store'
import { useToastStore } from '../../src/stores/toast-store'
import type { WebSocketTransport } from '../../src/transport/ws-transport'

/**
 * The dev thread is a draft's own conversation, `edit:<draftId>`, which the
 * host projects like any chat. Before the draft exists it is only what this
 * device typed (`preDraftKey`); `DraftStateChanged{CREATED}` moves that onto
 * the edit scope. These drive the real DevSurface and the real frame handlers
 * — only the socket is faked.
 */

// jsdom implements neither; the scroll discipline calls both.
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => {}
// Nor matchMedia, which `haptic()` reads on send; reduced motion makes it a no-op.
if (!window.matchMedia) {
  window.matchMedia = (() => ({ matches: true })) as unknown as typeof window.matchMedia
}

const APP = 'spend-tracker'
const DRAFT = '0b8f3c2e-1d4a-4f6b-9c7e-2a5d8e1f3b60'
const EDIT = `edit:${DRAFT}`

function draftFrame(status: DraftStatus, previewable = false, draftId = DRAFT, appId = APP) {
  return create(DraftStateChangedSchema, {
    status,
    draft: { draftId, appId, kind: DraftKind.EDIT, previewable },
  })
}

function actionResult(ok: boolean, error?: string): DraftActionResult {
  return { $typeName: 'moumantai.v1.DraftActionResult', draftId: DRAFT, ok, error }
}

function row(id: string, seq: number, role: ChatMessageDisplay['role'], text: string) {
  return {
    id,
    seq: BigInt(seq),
    role,
    text,
    timestamp: '2026-09-26T00:00:00Z',
    status: 'sent' as const,
  }
}

function fakeTransport() {
  return {
    sendProjectionSnapshotRequest: vi.fn(),
    sendChatInput: vi.fn(),
    sendResetConversation: vi.fn(),
    sendDraftPromote: vi.fn(),
    sendDraftDiscard: vi.fn(),
    sendDraftReload: vi.fn(),
    sendPreviewOptIn: vi.fn().mockResolvedValue(actionResult(true)),
    sendDraftTurnCancel: vi.fn(),
    forgetScope: vi.fn(),
  }
}

function renderDev(transport: ReturnType<typeof fakeTransport>) {
  render(
    <ChatScreen
      appId={APP}
      transport={transport as unknown as WebSocketTransport}
      devModeEnabled
    />,
  )
  fireEvent.click(screen.getByRole('tab', { name: 'Dev' }))
}

beforeEach(() => {
  cleanup()
  localStorage.setItem('moumantai.devModeOptIn', 'true')
  useChatStore.setState({
    messagesByApp: new Map(),
    pendingByApp: new Map(),
    inputTextByApp: new Map(),
    turnStatusByScope: new Map(),
    stampByScope: new Map(),
    todosByApp: new Map(),
  })
  useAppStore.setState({ drafts: new Map(), previewingDraft: new Set() })
  useConnectionStore.setState({ status: 'connected' })
  useToastStore.setState({ toasts: [] })
})

describe('the dev thread is the edit scope', () => {
  it('an edit-scope snapshot lands in the dev thread, not Home or the app chat', () => {
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED), fakeTransport())
    const transport = fakeTransport()
    renderDev(transport)

    // The host sends an edit scope's frames only to connections that asked.
    expect(transport.sendProjectionSnapshotRequest).toHaveBeenCalledWith(EDIT)

    act(() =>
      useChatStore.getState().applyChatSnapshot(
        EDIT,
        { epoch: 1, generation: 1, revision: 0 },
        {
          messages: [row('a1', 1, 'assistant', 'Added a dark theme')],
        },
      ),
    )

    expect(screen.getByText('Added a dark theme')).toBeTruthy()
    expect(useChatStore.getState().messagesByApp.get('home')).toBeUndefined()
    expect(useChatStore.getState().messagesByApp.get(APP)).toBeUndefined()
    fireEvent.click(screen.getByRole('tab', { name: 'Chat' }))
    expect(screen.queryByText('Added a dark theme')).toBeNull()
  })

  it('re-asks for the edit scope on reconnect', () => {
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED), fakeTransport())
    const transport = fakeTransport()
    renderDev(transport)
    transport.sendProjectionSnapshotRequest.mockClear()

    act(() => useConnectionStore.setState({ status: 'disconnected' }))
    act(() => useConnectionStore.setState({ status: 'connected' }))

    expect(transport.sendProjectionSnapshotRequest).toHaveBeenCalledTimes(1)
    expect(transport.sendProjectionSnapshotRequest).toHaveBeenCalledWith(EDIT)
  })

  it('CREATED then the snapshot keeps the first message, which created the draft', () => {
    const transport = fakeTransport()
    renderDev(transport)

    fireEvent.change(screen.getByPlaceholderText('Describe what to change in this app.'), {
      target: { value: 'add a dark theme' },
    })
    fireEvent.click(screen.getByLabelText('Send to edit-agent'))
    // A DEV input names the app's own scope; the host resolves or creates the draft.
    expect(transport.sendChatInput).toHaveBeenCalledWith(
      `app:${APP}`,
      'add a dark theme',
      expect.any(String),
      undefined,
      undefined,
      'dev',
    )
    expect(transport.sendProjectionSnapshotRequest).not.toHaveBeenCalled()
    const clientMsgId = transport.sendChatInput.mock.calls[0]?.[2] as string

    act(() => applyDraftStateChanged(draftFrame(DraftStatus.CREATED), fakeTransport()))

    // Moved, not dropped: still on screen, still thinking, and asked for.
    expect(screen.getByText('add a dark theme')).toBeTruthy()
    expect(screen.getByText('Stop')).toBeTruthy()
    expect(useChatStore.getState().messagesByApp.get(preDraftKey(APP))).toBeUndefined()
    expect(transport.sendProjectionSnapshotRequest).toHaveBeenCalledWith(EDIT)
    // The host opted the creating device in to the preview; the store knows it.
    expect(useAppStore.getState().previewingDraft.has(DRAFT)).toBe(true)

    act(() =>
      useChatStore.getState().applyChatSnapshot(
        EDIT,
        { epoch: 1, generation: 1, revision: 0 },
        {
          // The host's row carries the send's clientMsgId: that is what
          // retires the optimistic bubble.
          messages: [{ ...row('u1', 1, 'user', 'add a dark theme'), clientMsgId }],
          turnStatus: TurnStatus.RUNNING,
        },
      ),
    )

    expect(screen.getAllByText('add a dark theme')).toHaveLength(1)
    expect(screen.getByText('Stop')).toBeTruthy()
  })

  it('a replayed CREATED with nothing typed leaves the edit thread alone', () => {
    useChatStore.getState().addMessage(EDIT, row('u1', 1, 'user', 'earlier'))
    const before = useChatStore.getState().messagesByApp

    applyDraftStateChanged(draftFrame(DraftStatus.CREATED), fakeTransport())

    expect(useChatStore.getState().messagesByApp).toBe(before)
    // Not the creator (a hello replay, or another device): no opt-in claimed.
    expect(useAppStore.getState().previewingDraft.has(DRAFT)).toBe(false)
  })

  it('a refused dev input ends its bubble and its thinking dots', () => {
    const transport = fakeTransport()
    renderDev(transport)
    fireEvent.change(screen.getByPlaceholderText('Describe what to change in this app.'), {
      target: { value: 'add a dark theme' },
    })
    fireEvent.click(screen.getByLabelText('Send to edit-agent'))
    const clientMsgId = transport.sendChatInput.mock.calls[0]?.[2] as string
    expect(screen.getByText('Stop')).toBeTruthy()

    act(() =>
      applyServerError(
        create(ErrorMessageSchema, { message: 'no local app to edit', clientMsgId }),
      ),
    )

    expect(screen.queryByText('Stop')).toBeNull()
    expect(useChatStore.getState().getMessages(preDraftKey(APP))[0]?.status).toBe('error')
  })

  it('a fresh conversation (turn status UNSPECIFIED) renders no thinking dots', () => {
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED), fakeTransport())
    renderDev(fakeTransport())
    const snapshot = (generation: number, revision: number, turnStatus: TurnStatus) =>
      act(() =>
        useChatStore
          .getState()
          .applyChatSnapshot(
            EDIT,
            { epoch: 1, generation, revision },
            { messages: [], turnStatus },
          ),
      )

    // The host's "no turn yet" — a scope that never had a turn.
    snapshot(1, 0, TurnStatus.UNSPECIFIED)
    expect(screen.queryByText('Stop')).toBeNull()

    snapshot(1, 1, TurnStatus.RUNNING)
    expect(screen.getByText('Stop')).toBeTruthy()

    // A reset rebinds the scope onto a fresh conversation: the RUNNING that
    // came before it must not outlive it.
    snapshot(2, 0, TurnStatus.UNSPECIFIED)
    expect(screen.queryByText('Stop')).toBeNull()
  })

  it('reset names the edit scope', () => {
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED), fakeTransport())
    const transport = fakeTransport()
    renderDev(transport)

    fireEvent.click(screen.getByText('Reset thread'))
    fireEvent.click(screen.getByText('Confirm reset'))

    expect(transport.sendResetConversation).toHaveBeenCalledWith(EDIT)
  })
})

describe('promote is acked on accept; PROMOTED follows', () => {
  it('the ack ends the action, then PROMOTED removes the draft and clears its thread', async () => {
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED, true), fakeTransport())
    useChatStore
      .getState()
      .applyChatSnapshot(
        EDIT,
        { epoch: 1, generation: 1, revision: 0 },
        { messages: [row('a1', 1, 'assistant', 'Ready to promote')] },
      )
    useChatStore
      .getState()
      .setTodos(EDIT, [{ content: 'Add face', status: TodoStatus.COMPLETED, activeForm: 'Adding' }])
    const transport = fakeTransport()
    let ack!: (r: DraftActionResult) => void
    transport.sendDraftPromote.mockReturnValue(
      new Promise<DraftActionResult>((resolve) => {
        ack = resolve
      }),
    )
    renderDev(transport)

    fireEvent.click(screen.getByText('Promote'))
    fireEvent.click(screen.getByText('Confirm promote'))
    expect(transport.sendDraftPromote).toHaveBeenCalledWith(DRAFT)
    expect((screen.getByText('Discard') as HTMLButtonElement).disabled).toBe(true)

    await act(async () => {
      ack({ $typeName: 'moumantai.v1.DraftActionResult', draftId: DRAFT, ok: true })
    })

    // Accepted is not done: the draft and its thread stay until PROMOTED.
    expect((screen.getByText('Discard') as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByText('Ready to promote')).toBeTruthy()
    expect(useAppStore.getState().drafts.has(DRAFT)).toBe(true)

    const ending = fakeTransport()
    act(() => applyDraftStateChanged(draftFrame(DraftStatus.PROMOTED, true), ending))

    expect(useAppStore.getState().drafts.has(DRAFT)).toBe(false)
    // Every map keyed by the ended edit scope lets go of it.
    const chat = useChatStore.getState()
    for (const map of [
      chat.messagesByApp,
      chat.pendingByApp,
      chat.todosByApp,
      chat.inputTextByApp,
      chat.stampByScope,
      chat.minSeqByScope,
      chat.loadOlderByScope,
      chat.turnStatusByScope,
    ]) {
      expect(map.has(EDIT)).toBe(false)
    }
    expect(ending.forgetScope).toHaveBeenCalledWith(EDIT)
    expect(screen.queryByText('Ready to promote')).toBeNull()
    expect(screen.getByText('Describe a change to start a draft.')).toBeTruthy()
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(`${APP} updated ✓`)
  })
})

describe('adoptThread', () => {
  it('appends after what the target already holds, deduped by id', () => {
    const s = useChatStore.getState()
    s.addMessage(EDIT, row('u1', 1, 'user', 'first'))
    s.addMessage(preDraftKey(APP), row('u1', 1, 'user', 'first'))
    s.addMessage(preDraftKey(APP), { ...row('local-2', 0, 'user', 'second'), seq: undefined })

    s.adoptThread(preDraftKey(APP), EDIT)

    expect(
      useChatStore
        .getState()
        .getMessages(EDIT)
        .map((m) => m.id),
    ).toEqual(['u1', 'local-2'])
    expect(useChatStore.getState().messagesByApp.has(preDraftKey(APP))).toBe(false)
  })
})

describe('the draft frames after hello are the draft list', () => {
  const OTHER = '5c1e9a7d-3b2f-4e8a-8d6c-1f0b7a2e9c43'

  it('hello forgets a draft the host no longer replays; a replayed one comes back', () => {
    const transport = fakeTransport()
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED, true), transport)
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED, true, OTHER, 'todo'), transport)
    useAppStore.getState().setPreviewingDraft(DRAFT, true)
    useChatStore.getState().addMessage(EDIT, row('u1', 1, 'user', 'earlier'))

    applyHelloOk()
    // Opt-ins and threads are this device's; only the list is the host's.
    expect(useAppStore.getState().drafts.size).toBe(0)
    expect(useAppStore.getState().previewingDraft.has(DRAFT)).toBe(true)
    expect(useChatStore.getState().getMessages(EDIT)).toHaveLength(1)

    // OTHER was discarded while this client was away: the host replays only DRAFT.
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED, true), transport)

    expect([...useAppStore.getState().drafts.keys()]).toEqual([DRAFT])
  })

  it('a remembered opt-in is renewed when its draft is announced, not on hello', async () => {
    useAppStore.getState().setPreviewingDraft(DRAFT, true)
    const transport = fakeTransport()

    applyHelloOk()
    expect(transport.sendPreviewOptIn).not.toHaveBeenCalled()

    await act(async () => applyDraftStateChanged(draftFrame(DraftStatus.UPDATED, true), transport))
    expect(transport.sendPreviewOptIn).toHaveBeenCalledExactlyOnceWith(DRAFT, true)

    // Later frames for the same draft are updates, not announcements.
    await act(async () => applyDraftStateChanged(draftFrame(DraftStatus.UPDATED, true), transport))
    expect(transport.sendPreviewOptIn).toHaveBeenCalledOnce()
    expect(useAppStore.getState().previewingDraft.has(DRAFT)).toBe(true)
  })

  it('an opt-in the host refuses is pruned; one it never answered is kept', async () => {
    useAppStore.getState().setPreviewingDraft(DRAFT, true)
    const transport = fakeTransport()

    transport.sendPreviewOptIn.mockResolvedValueOnce(actionResult(false, 'timeout'))
    applyHelloOk()
    await act(async () => applyDraftStateChanged(draftFrame(DraftStatus.CREATED, true), transport))
    expect(useAppStore.getState().previewingDraft.has(DRAFT)).toBe(true)

    transport.sendPreviewOptIn.mockResolvedValueOnce(actionResult(false, 'no preview'))
    applyHelloOk()
    await act(async () => applyDraftStateChanged(draftFrame(DraftStatus.CREATED, true), transport))
    expect(useAppStore.getState().previewingDraft.has(DRAFT)).toBe(false)
    expect(useAppStore.getState().drafts.has(DRAFT)).toBe(true)
  })

  it('nothing is pruned while a booting host has announced nothing', async () => {
    useAppStore.getState().setPreviewingDraft(DRAFT, true)

    await act(async () => applyHelloOk())

    expect(useAppStore.getState().previewingDraft.has(DRAFT)).toBe(true)
    expect(JSON.parse(localStorage.getItem('moumantai.previewingDraft') ?? '[]')).toEqual([DRAFT])
  })

  it('the dev thread asks for its edit scope again once the draft is re-announced', () => {
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED), fakeTransport())
    act(() => useConnectionStore.setState({ status: 'disconnected' }))
    const transport = fakeTransport()
    renderDev(transport)

    // Reconnected to a host still booting: whatever went out now may be dropped.
    act(() => applyHelloOk())
    transport.sendProjectionSnapshotRequest.mockClear()

    act(() => applyDraftStateChanged(draftFrame(DraftStatus.CREATED), transport))

    expect(transport.sendProjectionSnapshotRequest).toHaveBeenCalledExactlyOnceWith(EDIT)
  })
})

describe('the draft banner tells the truth', () => {
  it('hides when the draft has no preview, even though the user opted in', () => {
    useAppStore.getState().setPreviewingDraft(DRAFT, true)
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED, true), fakeTransport())
    render(<DraftPreviewBanner appId={APP} transport={null} />)
    expect(screen.getByText('Draft preview')).toBeTruthy()

    // The host lost the preview (missing artifact) and serves the live app.
    act(() => applyDraftStateChanged(draftFrame(DraftStatus.FAILED, false), fakeTransport()))

    expect(screen.queryByText('Draft preview')).toBeNull()
    expect(useAppStore.getState().previewingDraft.has(DRAFT)).toBe(true)
  })

  it('the Dev chip does not claim a preview the host is not serving', () => {
    useAppStore.getState().setPreviewingDraft(DRAFT, true)
    applyDraftStateChanged(draftFrame(DraftStatus.CREATED, false), fakeTransport())
    renderDev(fakeTransport())

    expect(screen.queryByText('✓ Previewing')).toBeNull()
    expect(screen.getByText('Preview')).toBeTruthy()
  })
})
