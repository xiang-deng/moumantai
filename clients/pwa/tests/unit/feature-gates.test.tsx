import { describe, it, expect, beforeEach, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ChatScreen } from '../../src/chat/ChatScreen'
import { FEATURE_ATTACHMENTS, FEATURE_VOICE } from '../../src/features'
import { useChatStore } from '../../src/stores/chat-store'
import { useConnectionStore } from '../../src/stores/connection-store'
import { canResendTap } from '../../src/App'

/**
 * Post-cut capabilities must not render an affordance.
 *
 * The mic, the attach button and the per-bubble "Play audio" all shipped wired
 * to a host that has no voice relay and no attachment capability: tapping them
 * recorded into nothing, or uploaded bytes the agent never saw. A user reads
 * that as a broken app. `src/features.ts` is the single gate — these tests hold
 * the composer to it in both directions, so flipping a flag when the host half
 * lands is a one-line change with a test that already covers it.
 */

// jsdom implements neither of these on Element; ChatScreen's scroll discipline
// calls both. Not a product concern — the assertions here are about what the
// composer renders.
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => {}

beforeEach(() => {
  // Explicit, because the workspace runs vitest with `globals: false` and
  // Testing Library only auto-registers its cleanup when the global hooks are
  // there. Without it every render stacks in one `document.body`, and a query
  // for an affordance the gate now DOES render finds two of it.
  cleanup()
  useChatStore.setState({
    messagesByApp: new Map(),
    pendingByApp: new Map(),
    inputTextByApp: new Map(),
    turnStatusByScope: new Map(),
    stampByScope: new Map(),
  })
  useConnectionStore.setState({ status: 'connected' })
})

function renderHomeChat() {
  return render(<ChatScreen appId="home" transport={null} />)
}

describe('composer affordances follow src/features.ts', () => {
  it('always offers the two ungated controls', () => {
    renderHomeChat()
    expect(screen.getByPlaceholderText('Message…')).toBeTruthy()
    expect(screen.getByLabelText('Send')).toBeTruthy()
  })

  it('shows the mic only when FEATURE_VOICE is on', () => {
    renderHomeChat()
    const mic = screen.queryByLabelText('Start voice input')
    if (FEATURE_VOICE) expect(mic).not.toBeNull()
    else expect(mic).toBeNull()
  })

  it('shows the attach button only when FEATURE_ATTACHMENTS is on', () => {
    renderHomeChat()
    const attach = screen.queryByLabelText(/attach|image|photo/i)
    if (FEATURE_ATTACHMENTS) expect(attach).not.toBeNull()
    else expect(attach).toBeNull()
  })

  it('offers per-message playback only when FEATURE_VOICE is on', () => {
    useChatStore.getState().addMessage('home', {
      id: 'a1',
      role: 'assistant',
      text: 'the ledger is balanced',
      timestamp: '2026-04-25T12:00:00Z',
      status: 'sent',
    })
    renderHomeChat()

    const play = screen.queryByLabelText('Play audio')
    if (FEATURE_VOICE) expect(play).not.toBeNull()
    else expect(play).toBeNull()
  })

  it('voice is on since T7.1; attachments since T7.8', () => {
    // Pinned so a flag cannot flip without the change that lands the host half
    // saying so here. Voice: `mmt-voice` mounts the relay on the device socket.
    // Attachments: `mmt-attachments` mounts the store and `onChatInput` routes
    // the bytes into an `ImageBlock`.
    expect(FEATURE_VOICE).toBe(true)
    expect(FEATURE_ATTACHMENTS).toBe(true)
  })
})

describe('canResendTap', () => {
  it('allows a re-send while the tap’s own app is still active', () => {
    expect(canResendTap({ appId: 'spend-tracker' }, 'spend-tracker')).toBe(true)
  })

  it('refuses after a swipe — the wire message names only the face', () => {
    // `InvokeActionMsg` has no app id; the host resolves the app from the
    // scope this socket says it is viewing. Re-sending here would run the
    // remembered action against `todo`.
    expect(canResendTap({ appId: 'spend-tracker' }, 'todo')).toBe(false)
  })

  it('treats an unknown active app as home', () => {
    expect(canResendTap({ appId: 'home' }, undefined)).toBe(true)
    expect(canResendTap({ appId: 'spend-tracker' }, undefined)).toBe(false)
  })
})

describe('the mic hook stays inert until the user taps', () => {
  it('never touches AudioContext or getUserMedia on render', () => {
    const audioContext = vi.fn()
    vi.stubGlobal('AudioContext', audioContext)
    const getUserMedia = vi.fn()
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia } })

    renderHomeChat()

    expect(audioContext).not.toHaveBeenCalled()
    expect(getUserMedia).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
