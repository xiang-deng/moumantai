/**
 * The events the drafts plane raises, and the shapes they carry.
 *
 * The descriptor is the wire `DraftSummary`'s init shape, so the shell frames
 * `DraftStateChanged` with `create()` and adds nothing: every field is decided
 * here, beside the state it describes.
 *
 * @module @moumantai/drafts/events
 */
import type {} from '@deepseek-ai/cordis'
import type { MessageInitShape } from '@bufbuild/protobuf'
import type {
  DraftStatus,
  DraftSummarySchema,
  TodoItemSchema,
} from '@moumantai/protocol/generated/moumantai/v1'

/** One draft, exactly as the wire's `DraftSummary` carries it. */
export type DraftSummaryInit = MessageInitShape<typeof DraftSummarySchema>

/** One edit-agent todo, exactly as the wire's `TodoItem` carries it. */
export type TodoItemInit = MessageInitShape<typeof TodoItemSchema>

/** The edit agent replaced its todo list (a full snapshot, not a delta). */
export interface DraftTodosEvent {
  draftId: string
  todos: TodoItemInit[]
}

/** A draft was created, changed, promoted, discarded, or failed to build. */
export interface DraftChangedEvent {
  draft: DraftSummaryInit
  status: DraftStatus
  /** Why, when `status` is `FAILED`. */
  error?: string
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A draft's state changed; the shell forwards it as `DraftStateChanged`.
     * @mode emit
     */
    'moumantai/draft/changed'(payload: DraftChangedEvent): void
    /**
     * The edit agent's `todo_write`; the shell forwards it as `ChatTodosUpdate`
     * on `edit:<draftId>`.
     * @mode emit
     */
    'moumantai/draft/todos'(payload: DraftTodosEvent): void
  }
}
