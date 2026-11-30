import { describe, it, expect, beforeEach } from 'vitest'
import { preDraftKey, useChatStore } from '../../src/stores/chat-store'

/**
 * `clearMessages(key)` is the primitive behind two flows:
 *   - the dev-thread Reset control (optimistic local clear), and
 *   - the promote/discard local-clear (so a finished draft's thread doesn't
 *     linger and a fresh edit doesn't append onto stale bubbles).
 * It must clear ONLY the thread it names — a dev thread (`edit:<draftId>`, or
 * `preDraftKey` before the draft exists) never shares a key with the regular
 * chat, and a new-app draft's thread is NOT the home chat.
 */
const EDIT = 'edit:0b8f3c2e-1d4a-4f6b-9c7e-2a5d8e1f3b60'

function msg(id: string) {
  return {
    id,
    role: 'user' as const,
    text: id,
    timestamp: '2026-01-01T00:00:00Z',
    status: 'sent' as const,
  }
}

describe('chat-store clearMessages(key)', () => {
  beforeEach(() => {
    useChatStore.setState({ messagesByApp: new Map(), pendingByApp: new Map() })
  })

  it("clears only the draft's dev thread, leaving the home chat intact", () => {
    const s = useChatStore.getState()
    s.addMessage('home', msg('chat-1'))
    s.addMessage(EDIT, msg('dev-1'))
    s.setPending(EDIT, true)

    s.clearMessages(EDIT)

    const st = useChatStore.getState()
    expect(st.messagesByApp.get(EDIT)).toBeUndefined()
    expect(st.pendingByApp.get(EDIT)).toBeUndefined()
    // The home chat thread (the new-app scope collision risk) is untouched.
    expect(st.messagesByApp.get('home')).toHaveLength(1)
  })

  it('clears a pre-draft dev thread, not the app chat', () => {
    const s = useChatStore.getState()
    s.addMessage('spend-tracker', msg('chat-1'))
    s.addMessage(preDraftKey('spend-tracker'), msg('dev-1'))

    s.clearMessages(preDraftKey('spend-tracker'))

    const st = useChatStore.getState()
    expect(st.messagesByApp.get(preDraftKey('spend-tracker'))).toBeUndefined()
    expect(st.messagesByApp.get('spend-tracker')).toHaveLength(1)
  })
})
