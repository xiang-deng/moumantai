import { describe, it, expect, beforeEach } from 'vitest'
import { useChatStore, type TodoItemDisplay } from '../../src/stores/chat-store'
import { TodoStatus } from '@moumantai/protocol/generated/moumantai/v1'

/**
 * The edit-agent progress checklist is keyed by the dev thread's key — the
 * draft's edit scope, which `ChatTodosUpdate.scope` carries and DevSurface reads.
 */
const EDIT = 'edit:0b8f3c2e-1d4a-4f6b-9c7e-2a5d8e1f3b60'
function todos(): TodoItemDisplay[] {
  return [
    { content: 'Add face', status: TodoStatus.IN_PROGRESS, activeForm: 'Adding face' },
    { content: 'Wire tool', status: TodoStatus.PENDING, activeForm: 'Wiring tool' },
  ]
}

describe('chat-store todos', () => {
  beforeEach(() => {
    useChatStore.setState({ todosByApp: new Map() })
  })

  it('setTodos stores under the key it is given', () => {
    useChatStore.getState().setTodos(EDIT, todos())
    expect(useChatStore.getState().todosByApp.get(EDIT)).toHaveLength(2)
  })

  it('setTodos replaces wholesale', () => {
    const s = useChatStore.getState()
    s.setTodos(EDIT, todos())
    s.setTodos(EDIT, [{ content: 'Done', status: TodoStatus.COMPLETED, activeForm: 'Done' }])
    const stored = useChatStore.getState().todosByApp.get(EDIT)
    expect(stored).toHaveLength(1)
    expect(stored?.[0]?.content).toBe('Done')
  })

  it('clearTodos removes the dev thread checklist', () => {
    const s = useChatStore.getState()
    s.setTodos(EDIT, todos())
    expect(useChatStore.getState().todosByApp.get(EDIT)).toBeDefined()
    s.clearTodos(EDIT)
    expect(useChatStore.getState().todosByApp.get(EDIT)).toBeUndefined()
  })

  it('clearTodos on an absent key is a no-op (keeps map identity stable)', () => {
    const before = useChatStore.getState().todosByApp
    useChatStore.getState().clearTodos('nope')
    expect(useChatStore.getState().todosByApp).toBe(before)
  })
})
