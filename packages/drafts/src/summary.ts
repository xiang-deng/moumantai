/**
 * A draft record, and its projection onto the wire's `DraftSummary`.
 *
 * @module @moumantai/drafts/summary
 */
import type { z } from 'zod'
import type { draftSchema } from '@moumantai/runtime'
import { DraftKind } from '@moumantai/protocol/generated/moumantai/v1'
import type { DraftSummaryInit } from './events.ts'

/** One row of the control domain's `drafts` table. */
export type Draft = z.output<typeof draftSchema>

/**
 * The wire descriptor of one draft.
 *
 * `app_id` is the draft id until a new-app draft's first build names an app
 * (v1's placeholder); `previewable` is the caller's, because it is a fact about
 * the activator, not about the record.
 *
 * @param draft - the control row.
 * @param previewable - whether a preview is registered for it now.
 * @returns the `DraftSummary` init shape.
 */
export function toSummary(draft: Draft, previewable: boolean): DraftSummaryInit {
  return {
    draftId: draft.draftId,
    appId: draft.appId ?? draft.draftId,
    kind: draft.kind === 'edit' ? DraftKind.EDIT : DraftKind.NEW_APP,
    createdAtMs: BigInt(draft.createdAt),
    messageCount: draft.messageCount,
    readyForReview: draft.readyForReview,
    ...(draft.summary === undefined ? {} : { summary: draft.summary }),
    previewable,
  }
}
