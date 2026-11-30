/**
 * Transient user-visible feedback for tool-invocation errors and offline
 * send-drops. Auto-dismisses after [TOAST_TTL_MS]; the Toast component drives
 * the timer per item so the store stays passive.
 *
 * Two bounds keep the stack readable. A burst of identical messages — every
 * queued tap answering `busy`, every send dropped while offline — is one fact,
 * so `pushToast` DEDUPES on the message text and returns the live toast's id
 * instead of stacking a copy. And at most [MAX_VISIBLE_TOASTS] show at once:
 * they are position-fixed over the composer, so an unbounded stack covers the
 * UI the toast is telling you about. The oldest is evicted, not the newest —
 * the newest is the one the user just caused.
 */

import { create } from 'zustand'

export type ToastKind = 'error' | 'info'

/** An affordance rendered inside the toast (e.g. "Retry" on a `busy` tap). */
export interface ToastAction {
  label: string
  run: () => void
}

export interface Toast {
  id: string
  kind: ToastKind
  message: string
  /** Optional single action; tapping it runs `run` and dismisses the toast. */
  action?: ToastAction
}

interface ToastStoreState {
  toasts: Toast[]
  pushToast: (kind: ToastKind, message: string, action?: ToastAction) => string
  dismissToast: (id: string) => void
}

export const TOAST_TTL_MS = 4000

/** How many toasts render at once. Beyond this the oldest is evicted. */
export const MAX_VISIBLE_TOASTS = 3

export const useToastStore = create<ToastStoreState>((set, get) => ({
  toasts: [],
  pushToast: (kind, message, action) => {
    // Same text already on screen → that toast already says this. Reuse it so
    // a burst of identical failures reads as one message, and hand back its id
    // so a caller holding the id can still dismiss it.
    const live = get().toasts.find((t) => t.message === message)
    if (live) return live.id

    const id = crypto.randomUUID()
    set((state) => {
      const next = [...state.toasts, { id, kind, message, ...(action ? { action } : {}) }]
      return { toasts: next.slice(-MAX_VISIBLE_TOASTS) }
    })
    return id
  },
  dismissToast: (id) =>
    set((state) => {
      const next = state.toasts.filter((t) => t.id !== id)
      return next.length === state.toasts.length ? state : { toasts: next }
    }),
}))
