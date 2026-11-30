import { describe, it, expect, beforeEach, vi } from 'vitest'
import { create } from '@bufbuild/protobuf'
import { ActionSchema } from '@moumantai/protocol/generated/moumantai/v1'
import { createDispatcher, type SurfaceState } from '../../src/renderer/action-dispatcher'
import { useAppStore } from '../../src/renderer/stores/app-store'

/**
 * The dispatcher is the whole client half of a tap: it resolves
 * `{path: "..."}` placeholders into a plain object (which rides the wire as a
 * `google.protobuf.Struct` since T5.5), names the tap by its COMPONENT id, and
 * echoes the app-row generation the client last rendered.
 *
 * `ask` is deliberately NOT sent on an ordinary tap — the component's own
 * `ask_agent` text is what the server consults when validation fails, and the
 * client only claims "the user asked for the agent" from the modal.
 */

function surface(id: string, data: Record<string, unknown>): SurfaceState {
  return { id, catalogId: id, sendDataModel: false, theme: null, components: new Map(), data }
}

function seedFace(appId: string, faceId: string, form: Record<string, unknown>) {
  useAppStore.setState({
    apps: new Map([
      [
        appId,
        {
          appId,
          label: appId,
          icon: '',
          position: 0,
          themeSeed: undefined,
          chatDisabled: false,
          faceOrder: [faceId],
          activeFaceIndex: 0,
          faces: new Map([
            [faceId, { faceId, label: faceId, position: 0, components: new Map(), data: {}, form }],
          ]),
        },
      ],
    ]),
    appOrder: [appId],
  })
}

describe('createDispatcher', () => {
  beforeEach(() => {
    useAppStore.setState({ apps: new Map(), appOrder: [] })
  })

  it('sends the component id as the action id, not the tool name', () => {
    seedFace('spend-tracker', 'today', {})
    const send = vi.fn()
    const dispatch = createDispatcher(send)
    dispatch(
      create(ActionSchema, { tool: 'addEntry' }),
      surface('spend-tracker:today', {}),
      'add-entry-btn',
    )
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[0]).toBe('add-entry-btn')
    expect(send.mock.calls[0]?.[2]).toBe('today')
  })

  it('resolves face-data, item-scope and $form placeholders into a plain Struct object', () => {
    seedFace('spend-tracker', 'today', { note: 'from the form' })
    const send = vi.fn()
    const dispatch = createDispatcher(send)
    dispatch(
      create(ActionSchema, {
        tool: 'addEntry',
        args: {
          title: { path: '$.merchant' },
          total: { path: '/summary/total' },
          note: { path: '/$form/note' },
          literal: 'kept',
          nested: { deep: { path: '/summary/total' } },
        },
      }),
      surface('spend-tracker:today', { summary: { total: 42 } }),
      'add-entry-btn',
      { merchant: "Trader Joe's" },
    )
    expect(send.mock.calls[0]?.[1]).toEqual({
      title: "Trader Joe's",
      total: 42,
      note: 'from the form',
      literal: 'kept',
      nested: { deep: 42 },
    })
  })

  it('echoes the app-row generation the client last rendered; 0 when unknown', () => {
    seedFace('spend-tracker', 'today', {})
    const send = vi.fn()
    const generations = new Map([['spend-tracker', 5]])
    const dispatch = createDispatcher(send, (appId) => generations.get(appId) ?? 0)
    dispatch(create(ActionSchema, { tool: 't' }), surface('spend-tracker:today', {}), 'btn')
    expect(send.mock.calls[0]?.[4]).toBe(5)

    const bare = vi.fn()
    createDispatcher(bare)(
      create(ActionSchema, { tool: 't' }),
      surface('spend-tracker:today', {}),
      'btn',
    )
    expect(bare.mock.calls[0]?.[4]).toBe(0)
  })

  it('mints a fresh client command id per tap', () => {
    seedFace('spend-tracker', 'today', {})
    const send = vi.fn()
    const dispatch = createDispatcher(send)
    const action = create(ActionSchema, { tool: 't' })
    dispatch(action, surface('spend-tracker:today', {}), 'btn')
    dispatch(action, surface('spend-tracker:today', {}), 'btn')
    expect(send.mock.calls[0]?.[3]).not.toBe(send.mock.calls[1]?.[3])
  })

  it('an action with no args sends no inputs at all', () => {
    seedFace('spend-tracker', 'today', {})
    const send = vi.fn()
    createDispatcher(send)(
      create(ActionSchema, { tool: 't' }),
      surface('spend-tracker:today', {}),
      'btn',
    )
    expect(send.mock.calls[0]?.[1]).toBeUndefined()
  })
})
