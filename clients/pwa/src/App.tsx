import { useCallback, useEffect, useRef, useState } from 'react'
import { useAppStore, NEIGHBOR_WINDOW, isPreviewing } from './renderer/stores/app-store'
import { useConnectionStore } from './stores/connection-store'
import { useToastStore } from './stores/toast-store'
import { useChatStore, chatEntryToDisplay, preDraftKey, scopeToChatKey } from './stores/chat-store'
import { createDispatcher, type DispatchFn } from './renderer/action-dispatcher'
import { RenderNode } from './renderer/RenderNode'
import { AppShell } from './shell/AppShell'
import { FacePager } from './shell/FacePager'
import { StatusHeader } from './shell/StatusHeader'
import { Skeleton } from './shell/Skeleton'
import { Sheet } from './shell/Sheet'
import { BottomChatBar } from './shell/BottomChatBar'
import { ConnectionBanner } from './shell/ConnectionBanner'
import { ChatScreen } from './chat/ChatScreen'
import { MissingInputsSheet } from './shell/MissingInputsSheet'
import { SettingsFace } from './settings/SettingsFace'
import { Toast } from './Toast'
import {
  DRAFT_ACTION_TIMEOUT,
  WebSocketTransport,
  type SendDroppedKind,
} from './transport/ws-transport'
import { useAudioPlayback } from './hooks/useAudioPlayback'
import { appIdToScope, editScope } from '@moumantai/protocol'
import {
  DraftStatus,
  DraftKind,
  ProjectionResourceKind,
  UiActionStatus,
  type DraftStateChanged,
  type ErrorMessage,
} from '@moumantai/protocol/generated/moumantai/v1'
import { CATALOG_KEY, StampGate, faceKey } from './transport/stamp-gate'
import { fieldsFromJsonSchema, type SchemaField } from './renderer/json-schema-form'
import { usePaletteStore, MOUMANTAI_SEED } from './theme/palette-store'
import styles from './App.module.css'

type Theme = 'light' | 'dark'

const SEND_DROPPED_MESSAGE: Record<SendDroppedKind, string> = {
  invokeAction: "You're offline — action couldn't be sent. Retry once reconnected.",
  chatInput: "You're offline — message will retry on reconnect.",
  other: "You're offline — request not sent.",
}

/** One tap the client is still waiting on, kept so `missing_inputs` and
 *  `busy` can re-send exactly the same action. */
export interface PendingTap {
  actionId: string
  inputs: Record<string, unknown> | undefined
  faceId: string
  appBuild: number
  /**
   * App the tap was made on, and now also what goes out as
   * `InvokeActionMsg.app_id` — so a re-send names its own app rather than
   * inheriting whatever scope the socket is on. `resendTap` still refuses a
   * re-send after the user has swiped away, because a tap the user can no
   * longer see should not run just because it would now run correctly.
   */
  appId: string
}

/** How many outstanding taps to remember. A tap resolves in one round trip;
 *  this only bounds the map if a server never answers. */
const PENDING_TAP_LIMIT = 32

/**
 * Whether a remembered tap may still be re-sent.
 *
 * `InvokeActionMsg` names only the face; the host resolves the app from the
 * scope this socket says it is viewing. So a "Retry" (from `busy`) or a filled
 * modal (from `missing_inputs`) that the user completes AFTER swiping to
 * another app would run the remembered action against the app now on screen.
 * The rule is the tap's own app must still be the active one.
 */
export function canResendTap(
  tap: Pick<PendingTap, 'appId'>,
  activeAppId: string | undefined,
): boolean {
  return tap.appId === (activeAppId ?? 'home')
}

/**
 * Surface a server error, and end the send it refused.
 *
 * A per-input refusal (stale conversation, empty text, unsupported image,
 * text-only model, rate limit) carries that input's `clientMsgId`, which is
 * also the id of the optimistic bubble the send created. Marking that bubble
 * `error` is what keeps it from sitting in `sending` for a message the host
 * already turned away.
 */
export function applyServerError(err: ErrorMessage): void {
  const reason = err.message || 'Server error'
  useToastStore.getState().pushToast('error', reason)
  const chat = useChatStore.getState()
  if (err.clientMsgId) {
    chat.updateMessage(err.clientMsgId, {
      status: 'error',
      failureReason: reason,
    })
    // The refused send need not be the active chat's: a refused dev input (an
    // implicit draft create the host turned away) lives in the dev thread.
    for (const [key, msgs] of chat.messagesByApp) {
      if (msgs.some((m) => m.id === err.clientMsgId)) chat.setPending(key, false)
    }
  }
  const activeId = useAppStore.getState().getActiveAppId() ?? 'home'
  chat.setPending(scopeToChatKey(appIdToScope(activeId)), false)
  // A refused `fetchOlder` is answered with this frame, not a page. It names
  // no scope, so any page in flight is given up on; one that lands anyway is
  // discarded, and the next scroll asks again.
  chat.abandonLoadOlder()
}

/**
 * Apply one draft lifecycle frame (dev mode).
 *
 * CREATED/UPDATED upsert the summary; CREATED also moves the pre-draft dev
 * thread (the optimistic first message that created the draft) onto the
 * draft's edit scope, where its projection lands. PROMOTED/DISCARDED remove
 * the draft — `removeDraft` also prunes the preview opt-in — and forget its
 * edit scope everywhere it is keyed (thread, checklist, projection state, the
 * transport's conversation id): no later frame names it again.
 * FAILED surfaces its error. A promote is acked on accept, so PROMOTED/FAILED
 * arrive after the `DraftActionResult`.
 *
 * A frame for a draft the store does not hold is its announcement — after
 * `helloOk` (which empties the list) every draft the host still has is
 * announced once. That, not the hello, is when a remembered preview opt-in is
 * renewed: the host drops opt-ins with the socket, and a booting host may
 * answer hello before its drafts exist.
 */
export function applyDraftStateChanged(
  m: DraftStateChanged,
  transport: Pick<WebSocketTransport, 'sendPreviewOptIn' | 'forgetScope'>,
): void {
  if (!m.draft) return
  const store = useAppStore.getState()
  const chat = useChatStore.getState()
  const { draftId } = m.draft
  const thread = editScope(draftId)
  if (m.status === DraftStatus.PROMOTED || m.status === DraftStatus.DISCARDED) {
    store.removeDraft(draftId)
    chat.forgetScope(thread)
    transport.forgetScope(thread)
    // Promote succeeded → confirm it. Discard is user-initiated, no toast.
    if (m.status === DraftStatus.PROMOTED) {
      useToastStore
        .getState()
        .pushToast(
          'info',
          m.draft.kind === DraftKind.NEW_APP ? 'New app added ✓' : `${m.draft.appId} updated ✓`,
        )
    }
    return
  }
  const announced = !store.drafts.has(draftId)
  let creator = false
  if (m.status === DraftStatus.CREATED) {
    const surface = m.draft.kind === DraftKind.NEW_APP ? 'home' : m.draft.appId
    const from = preDraftKey(surface)
    // A device that sent dev input before the draft was announced is one the
    // host opted in to its preview. Record that here, so the Preview chip tells
    // the truth and the opt-in is renewed after a reconnect like any other.
    creator = (chat.messagesByApp.get(from)?.length ?? 0) > 0 || !!chat.pendingByApp.get(from)
    chat.adoptThread(from, thread)
    if (creator) store.setPreviewingDraft(draftId, true)
  }
  store.upsertDraft(m.draft)
  if (announced && !creator && store.previewingDraft.has(draftId)) {
    // Only the host's own refusal prunes the opt-in; a request it never
    // answered (the socket went away) proves nothing about the draft.
    void transport.sendPreviewOptIn(draftId, true).then((r) => {
      if (!r.ok && r.error !== DRAFT_ACTION_TIMEOUT) {
        useAppStore.getState().setPreviewingDraft(draftId, false)
      }
    })
  }
  if (m.status === DraftStatus.FAILED && m.errorMessage) {
    useToastStore.getState().pushToast('error', m.errorMessage)
  }
}

/**
 * A (re)connect landed. The host follows `helloOk` with one draft frame per
 * draft it holds, so the draft list is emptied here and rebuilt from them;
 * each renews its own remembered opt-in as it arrives (above).
 */
export function applyHelloOk(): void {
  useAppStore.getState().clearDrafts()
  // A page asked for on the previous socket is never answered on this one.
  useChatStore.getState().abandonLoadOlder()
  useConnectionStore.getState().setStatus('connected')
}

/**
 * "Draft preview" strip over a mini-app (dev mode). Shown only while this
 * client really sees the draft (`isPreviewing`): the host routes draft faces
 * per connection and serves the live app when the draft has no preview.
 */
export function DraftPreviewBanner({
  appId,
  transport,
}: {
  appId: string
  transport: Pick<WebSocketTransport, 'sendPreviewOptIn'> | null
}) {
  const drafts = useAppStore((s) => s.drafts)
  const previewingDraft = useAppStore((s) => s.previewingDraft)
  const draft = [...drafts.values()].find((d) => d.appId === appId)
  if (!draft || !isPreviewing(previewingDraft, draft)) return null
  return (
    <div className={styles.draftBanner}>
      <span>Draft preview</span>
      <button
        type="button"
        onClick={() => {
          transport?.sendPreviewOptIn(draft.draftId, false)
          useAppStore.getState().setPreviewingDraft(draft.draftId, false)
        }}
      >
        Live
      </button>
      <button type="button" onClick={() => useAppStore.getState().setChatOverlay(appId, true)}>
        Open Dev chat
      </button>
    </div>
  )
}

/** What the `missing_inputs` sheet is currently asking for. */
interface MissingInputsPrompt {
  clientCommandId: string
  fields: SchemaField[]
}

function readTheme(): Theme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
}

/** `Stamp` is uint64 on the wire (bigint here); the chat store compares numbers. */
function numericStamp(stamp: { epoch: bigint; generation: bigint; revision: bigint } | undefined): {
  epoch: number
  generation: number
  revision: number
} {
  return {
    epoch: Number(stamp?.epoch ?? 0),
    generation: Number(stamp?.generation ?? 0),
    revision: Number(stamp?.revision ?? 0),
  }
}

export default function App() {
  const [theme, setTheme] = useState<Theme>(readTheme)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [transportEpoch, setTransportEpoch] = useState(0)
  const [devModeEnabled, setDevModeEnabled] = useState(false)
  const [missingInputs, setMissingInputs] = useState<MissingInputsPrompt | null>(null)
  const transportRef = useRef<WebSocketTransport | null>(null)
  /** Taps awaiting a `UiActionResult`, keyed by clientCommandId. */
  const pendingTapsRef = useRef(new Map<string, PendingTap>())
  /** App-row generation last rendered per app, from `FaceUpdateMsg.stamp`. */
  const generationsRef = useRef(new Map<string, number>())
  /** The tap the `missing_inputs` sheet is collecting values for. */
  const missingTapRef = useRef<PendingTap | null>(null)
  /** Re-send hook owned by the live transport; null while disconnected. */
  const resendTapRef = useRef<
    ((tap: PendingTap, extra?: Record<string, unknown>, askAgent?: boolean) => void) | null
  >(null)

  const rememberTap = useCallback((clientCommandId: string, tap: PendingTap) => {
    const map = pendingTapsRef.current
    map.set(clientCommandId, tap)
    // Bounded: a server that never answers must not grow this forever.
    while (map.size > PENDING_TAP_LIMIT) {
      const oldest = map.keys().next()
      if (oldest.done) break
      map.delete(oldest.value)
    }
  }, [])
  const dispatchRef = useRef<DispatchFn | null>(null)
  const setStatus = useConnectionStore((s) => s.setStatus)
  const connectionStatus = useConnectionStore((s) => s.status)

  const appOrder = useAppStore((s) => s.appOrder)
  const apps = useAppStore((s) => s.apps)
  const activeAppIndex = useAppStore((s) => s.activeAppIndex)
  const setActiveAppIndex = useAppStore((s) => s.setActiveAppIndex)
  const setActiveFaceIndex = useAppStore((s) => s.setActiveFaceIndex)
  const { playChunk } = useAudioPlayback()

  useEffect(() => {
    const ws = new WebSocketTransport()
    transportRef.current = ws

    ws.onAudioChunk((data, sampleRate) => playChunk(data, sampleRate))

    ws.onClose(() => {
      setStatus('disconnected')
      // Reset dev-mode; re-established from the next ServerHello.
      // Prevents showing the Dev pill while disconnected or after reconnecting
      // to a server with dev mode off.
      setDevModeEnabled(false)
      useConnectionStore.getState().setError('Disconnected from server. Retrying…')
    })

    ws.onPairingRequired((code) => {
      // Device not yet approved. Show pairing code; transport polls while foregrounded.
      setDevModeEnabled(false)
      useConnectionStore.getState().setPairingCode(code)
      useConnectionStore.getState().setPairingExhausted(false)
      setStatus('pairing')
    })

    ws.onPairingExhausted(() => {
      // Foreground poll burst elapsed — show explicit Retry instead of "connecting".
      useConnectionStore.getState().setPairingExhausted(true)
    })

    // `AppListMsg` and `FaceUpdateMsg` are each a FULL snapshot of their
    // resource, so a stamp gap costs nothing — only a stale frame is dropped.
    // Chat is the one resource that publishes deltas, and its gap handling
    // lives in the chat store.
    const stamps = new StampGate()
    ws.onAppList((msg) => {
      if (stamps.admit(CATALOG_KEY, msg.stamp) === 'stale') return
      useAppStore.getState().setAppList(msg.apps)
    })
    ws.onFaceList((msg) => useAppStore.getState().setFaceList(msg.appId, msg.faces))
    ws.onFaceUpdate((msg) => {
      if (stamps.admit(faceKey(msg.appId, msg.faceId), msg.stamp) === 'stale') return
      // The app row's generation, as this client last saw it — echoed back on
      // every tap so the server can refuse a tap aimed at a replaced row.
      if (msg.stamp) generationsRef.current.set(msg.appId, Number(msg.stamp.generation))
      useAppStore
        .getState()
        .updateFace(
          msg.appId,
          msg.faceId,
          msg.components,
          (msg.data ?? {}) as Record<string, unknown>,
        )
    })
    ws.onNavigate((msg) => useAppStore.getState().navigateTo(msg.appId, msg.faceId))
    ws.onHelloOk((msg) => {
      applyHelloOk()
      setDevModeEnabled(msg.devModeEnabled ?? false)
    })

    // Chat callbacks — v2 uses snapshot/delta with a TYPED payload (T5.5);
    // there is no JSON hop left. Legacy chat frames are ignored in transport.
    ws.onProjectionSnapshot((msg) => {
      const scope = msg.resource?.scope || 'home'
      if (msg.resource?.kind && msg.resource.kind !== ProjectionResourceKind.CHAT) return
      if (msg.payload.case !== 'chat') return
      useChatStore.getState().applyChatSnapshot(scope, numericStamp(msg.stamp), {
        messages: msg.payload.value.entries.map(chatEntryToDisplay),
        throughSessionSeq: Number(msg.payload.value.throughSeq),
        // Seeds the load-older state machine: without it the client had no way
        // to know it was already at the beginning of the conversation.
        hasMore: msg.payload.value.hasMore,
        turnStatus: msg.payload.value.turnStatus,
      })
      useChatStore.getState().setPending(scopeToChatKey(scope), false)
    })
    ws.onProjectionDelta((msg) => {
      const scope = msg.resource?.scope || 'home'
      if (msg.resource?.kind && msg.resource.kind !== ProjectionResourceKind.CHAT) return
      if (msg.payload.case !== 'chat') return
      const applied = useChatStore.getState().applyChatDelta(
        scope,
        numericStamp(msg.stamp),
        {
          messages: msg.payload.value.entries.map(chatEntryToDisplay),
          turnStatus: msg.payload.value.turnStatus,
        },
        () => ws.sendProjectionSnapshotRequest(scope),
      )
      // A delta IS the reply landing, so it settles the turn the same way a
      // snapshot does. A gap does not — the window it carried was not applied.
      if (applied) useChatStore.getState().setPending(scopeToChatKey(scope), false)
    })
    ws.onChatHistory((msg) => useChatStore.getState().handleChatHistory(msg))
    ws.onVoiceState((msg) => useChatStore.getState().setVoiceState(msg.state))

    // Edit-agent progress checklist (dev mode), on the draft's edit scope.
    ws.onChatTodosUpdate((msg) => {
      useChatStore.getState().setTodos(
        scopeToChatKey(msg.scope),
        msg.todos.map((t) => ({ content: t.content, status: t.status, activeForm: t.activeForm })),
      )
    })

    ws.onDraftStateChanged((msg) => applyDraftStateChanged(msg, ws))

    // A tap escalated to a chat clarification: open the chat overlay and set
    // the pending flag (FAB spins). The pending flag clears when the next chat
    // frame lands; the 30s timer is a fallback if the reply never arrives.
    // Two frames can say this — `UiActionEscalated` (carries the scope) and
    // `UiActionResult.status = ESCALATED` (carries the command id) — so the
    // handler is idempotent and both call it.
    const escalationTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const focusChat = (appId: string) => {
      useChatStore.getState().setPending(appId, true)
      // Home app's screen IS the chat — no overlay to flip.
      if (appId !== 'home') {
        useAppStore.getState().setChatOverlay(appId, true)
      }
      const existing = escalationTimers.get(appId)
      if (existing) clearTimeout(existing)
      escalationTimers.set(
        appId,
        setTimeout(() => {
          useChatStore.getState().setPending(appId, false)
          escalationTimers.delete(appId)
        }, 30_000),
      )
    }
    ws.onUiActionEscalated((msg) => focusChat(scopeToChatKey(msg.scope)))

    /**
     * Re-send a remembered tap under a fresh command id.
     *
     * Refuses once the user has swiped away: the wire message names only the
     * face, so the host would resolve the action against whatever app this
     * device is now viewing. A "Retry" the user taps after swiping is a tap
     * they no longer mean.
     */
    const resendTap = (tap: PendingTap, extra?: Record<string, unknown>, askAgent?: boolean) => {
      if (!canResendTap(tap, useAppStore.getState().getActiveAppId())) {
        useToastStore.getState().pushToast('info', `Open ${tap.appId} again to retry that action.`)
        return
      }
      const clientCommandId = crypto.randomUUID()
      const inputs = extra ? { ...(tap.inputs ?? {}), ...extra } : tap.inputs
      rememberTap(clientCommandId, { ...tap, inputs })
      ws.sendInvokeAction(
        tap.actionId,
        inputs,
        tap.faceId,
        clientCommandId,
        askAgent,
        tap.appBuild,
        tap.appId,
      )
    }

    ws.onUiActionResult((msg) => {
      const pending = pendingTapsRef.current.get(msg.clientCommandId)
      pendingTapsRef.current.delete(msg.clientCommandId)
      switch (msg.status) {
        case UiActionStatus.OK:
          // The face refresh that follows is the acknowledgement.
          break
        case UiActionStatus.MISSING_INPUTS: {
          // Nothing ran and no token was spent — the tool's own schema came
          // back so the modal can be built without a round trip.
          const fields = msg.jsonSchema ? fieldsFromJsonSchema(msg.jsonSchema, msg.fields) : []
          if (fields.length === 0 || !pending) {
            useToastStore.getState().pushToast('info', 'More information needed')
            break
          }
          setMissingInputs({ clientCommandId: msg.clientCommandId, fields })
          missingTapRef.current = pending
          break
        }
        case UiActionStatus.BUSY:
          useToastStore
            .getState()
            .pushToast(
              'info',
              'Agent is busy',
              pending ? { label: 'Retry', run: () => resendTap(pending) } : undefined,
            )
          break
        case UiActionStatus.ERROR:
          useToastStore.getState().pushToast('error', msg.error || 'Action failed')
          break
        case UiActionStatus.ESCALATED:
          // The tap's own app, not whatever is on screen now — the clarification
          // belongs to the conversation the tap escalated into.
          focusChat(pending?.appId ?? useAppStore.getState().getActiveAppId() ?? 'home')
          break
        default:
          break
      }
    })
    resendTapRef.current = resendTap

    ws.onError(applyServerError)
    ws.onSendDropped((kind) => {
      useToastStore.getState().pushToast('info', SEND_DROPPED_MESSAGE[kind])
    })

    const dispatcher = createDispatcher(
      (actionId, inputs, sourceFaceId, clientCommandId, appBuild, appId) => {
        rememberTap(clientCommandId, {
          actionId,
          inputs,
          faceId: sourceFaceId,
          appBuild,
          appId,
        })
        ws.sendInvokeAction(actionId, inputs, sourceFaceId, clientCommandId, false, appBuild, appId)
      },
      (appId) => generationsRef.current.get(appId) ?? 0,
    )
    dispatchRef.current = dispatcher

    setStatus('connecting')
    ws.connect({ width: window.innerWidth, height: window.innerHeight })

    return () => {
      ws.disconnect()
      transportRef.current = null
      dispatchRef.current = null
      resendTapRef.current = null
      pendingTapsRef.current.clear()
      generationsRef.current.clear()
      stamps.reset()
      for (const timer of escalationTimers.values()) clearTimeout(timer)
      escalationTimers.clear()
      useAppStore.getState().reset()
      useChatStore.getState().clearMessages()
      setStatus('disconnected')
    }
  }, [setStatus, playChunk, transportEpoch, rememberTap])

  /**
   * Tell the server what this device is showing, face included.
   *
   * `ViewingMsg` carries `face_id` + `params` since T5.5, which is what lets
   * the faces runtime resolve a face per device instead of per scope.
   */
  const sendViewingFor = useCallback((appId: string) => {
    const store = useAppStore.getState()
    const faceId = store.getActiveFaceId(appId)
    const params = faceId
      ? (store.apps.get(appId)?.faces.get(faceId)?.data['$params'] as
          | Record<string, unknown>
          | undefined)
      : undefined
    transportRef.current?.sendViewing(appIdToScope(appId), faceId, params)
  }, [])

  const dispatch: DispatchFn = useCallback((action, surface, sourceId, itemScope) => {
    dispatchRef.current?.(action, surface, sourceId, itemScope)
  }, [])

  const handleActiveAppChange = useCallback(
    (index: number) => {
      setActiveAppIndex(index)
      // Drop face content outside the proximity window; server prefetch
      // re-fills the new neighbors after `sendViewing` lands.
      useAppStore.getState().evictInactiveApps(index, NEIGHBOR_WINDOW)
      const appId = appOrder[index]
      if (appId) sendViewingFor(appId)
    },
    [appOrder, setActiveAppIndex, sendViewingFor],
  )

  const toggleTheme = useCallback(() => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark'
    document.documentElement.dataset.theme = next
    localStorage.setItem('moumantai.theme', next)
    setTheme(next)
  }, [theme])

  const handleReconnect = useCallback(() => {
    setSettingsOpen(false)
    setTransportEpoch((e) => e + 1)
  }, [])

  const refreshActiveApp = useCallback(() => {
    const id = appOrder[activeAppIndex]
    if (id) sendViewingFor(id)
  }, [appOrder, activeAppIndex, sendViewingFor])

  // On (re)connect, send `viewing` for the landing app. The server restores
  // the last-active scope and only pushes that scope's chat window, so the
  // PWA's landing app (home, index 0) may get no window until we tell the
  // server what we're actually showing.
  const initialViewSentRef = useRef(false)
  useEffect(() => {
    if (connectionStatus !== 'connected') {
      initialViewSentRef.current = false
      return
    }
    if (initialViewSentRef.current || appOrder.length === 0) return
    initialViewSentRef.current = true
    const id = appOrder[activeAppIndex]
    if (id) sendViewingFor(id)
  }, [connectionStatus, appOrder.length, activeAppIndex, sendViewingFor])

  const activeAppId = appOrder[activeAppIndex]
  const activeApp = activeAppId ? apps.get(activeAppId) : undefined

  // Drive the M3 palette from the active app's seed (manifest `color`);
  // falls back to Moumantai indigo. `setActiveSeed` diffs internally.
  useEffect(() => {
    usePaletteStore.getState().setActiveSeed(activeApp?.themeSeed ?? MOUMANTAI_SEED)
  }, [activeAppId, activeApp?.themeSeed])

  return (
    <div className={styles.root}>
      <StatusHeader
        appLabel={activeApp?.label ?? activeAppId}
        onThemeToggle={toggleTheme}
        themeMode={theme}
        onSettingsOpen={() => setSettingsOpen(true)}
      />
      <ConnectionBanner
        onOpenSettings={() => setSettingsOpen(true)}
        onRetryPairing={() => transportRef.current?.retryPairing()}
      />
      {appOrder.length === 0 ? (
        <div className={styles.empty}>
          <Skeleton lines={5} />
        </div>
      ) : (
        <AppShell activeIndex={activeAppIndex} onActiveChange={handleActiveAppChange}>
          {appOrder.map((appId) => {
            const app = apps.get(appId)
            if (!app) return <div key={appId} />
            // Home: full-screen chat. Mini-apps: face pager + bottom chat bar.
            if (appId === 'home') {
              return (
                <ChatScreen
                  key={appId}
                  appId={appId}
                  transport={transportRef.current}
                  devModeEnabled={devModeEnabled}
                  active={activeAppId === appId}
                />
              )
            }
            return (
              <div key={appId} className={styles.miniApp}>
                <DraftPreviewBanner appId={appId} transport={transportRef.current} />
                <FacePager
                  activeIndex={app.activeFaceIndex}
                  onActiveChange={(idx) => {
                    setActiveFaceIndex(appId, idx)
                    if (appId === activeAppId) sendViewingFor(appId)
                  }}
                  onRefresh={refreshActiveApp}
                >
                  {app.faceOrder.length === 0 ? (
                    <Skeleton lines={4} />
                  ) : (
                    app.faceOrder.map((faceId) => (
                      <div key={faceId} className={styles.facePage}>
                        <RenderNode
                          componentId="root"
                          surfaceId={`${appId}:${faceId}`}
                          dispatch={dispatch}
                        />
                      </div>
                    ))
                  )}
                </FacePager>
                <BottomChatBar
                  appId={appId}
                  transport={transportRef.current}
                  devModeEnabled={devModeEnabled}
                />
              </div>
            )
          })}
        </AppShell>
      )}
      <Sheet open={settingsOpen} onDismiss={() => setSettingsOpen(false)} title="Settings">
        <SettingsFace onReconnect={handleReconnect} devModeAvailable={devModeEnabled} />
      </Sheet>
      <MissingInputsSheet
        fields={missingInputs?.fields ?? null}
        onSubmit={(values) => {
          const tap = missingTapRef.current
          setMissingInputs(null)
          missingTapRef.current = null
          if (tap) resendTapRef.current?.(tap, values)
        }}
        onAskAgent={() => {
          const tap = missingTapRef.current
          setMissingInputs(null)
          missingTapRef.current = null
          if (tap) resendTapRef.current?.(tap, undefined, true)
        }}
        onDismiss={() => {
          setMissingInputs(null)
          missingTapRef.current = null
        }}
      />
      <Toast />
    </div>
  )
}
