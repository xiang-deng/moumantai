import { describe, it, expect, beforeEach } from 'vitest'
import { MAX_VISIBLE_TOASTS, useToastStore } from '../../src/stores/toast-store'

/**
 * The toast stack is position-fixed over the composer, so it is bounded in two
 * directions: identical messages collapse (a burst of `busy` answers is one
 * fact), and only [MAX_VISIBLE_TOASTS] render at once. Both bounds are the
 * store's job — the Toast component only drives the per-item TTL.
 */
describe('toast-store bounds', () => {
  beforeEach(() => useToastStore.setState({ toasts: [] }))

  it('dedupes an identical message and hands back the live toast id', () => {
    const first = useToastStore.getState().pushToast('info', 'Agent is busy')
    const second = useToastStore.getState().pushToast('info', 'Agent is busy')

    expect(second).toBe(first)
    expect(useToastStore.getState().toasts).toHaveLength(1)
  })

  it('a re-push after dismissal shows again', () => {
    const id = useToastStore.getState().pushToast('error', 'Action failed')
    useToastStore.getState().dismissToast(id)
    const again = useToastStore.getState().pushToast('error', 'Action failed')

    expect(again).not.toBe(id)
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(['Action failed'])
  })

  it('caps the visible stack, evicting the oldest', () => {
    for (const m of ['one', 'two', 'three', 'four', 'five']) {
      useToastStore.getState().pushToast('info', m)
    }
    const messages = useToastStore.getState().toasts.map((t) => t.message)

    expect(messages).toHaveLength(MAX_VISIBLE_TOASTS)
    // Newest survive — the newest is the one the user just caused.
    expect(messages).toEqual(['three', 'four', 'five'])
  })

  it('still carries the action of the toast it keeps', () => {
    let ran = 0
    useToastStore.getState().pushToast('info', 'a')
    useToastStore.getState().pushToast('info', 'b')
    useToastStore.getState().pushToast('info', 'c')
    useToastStore
      .getState()
      .pushToast('info', 'retryable', { label: 'Retry', run: () => (ran += 1) })

    const kept = useToastStore.getState().toasts.find((t) => t.message === 'retryable')
    expect(kept?.action?.label).toBe('Retry')
    kept?.action?.run()
    expect(ran).toBe(1)
  })

  it('dismissing an unknown id is a referential no-op', () => {
    useToastStore.getState().pushToast('info', 'a')
    const before = useToastStore.getState().toasts
    useToastStore.getState().dismissToast('nope')
    expect(useToastStore.getState().toasts).toBe(before)
  })
})
