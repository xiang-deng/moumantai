/**
 * What the drafts suites share beyond `@moumantai/test-support`'s drafts
 * helpers (the dev boot, the fixture checkout, `resolvedTotal`): a write into
 * the live app, and a recorder of draft events.
 */
import {
  ADD_BUTTON,
  FIXTURE_APP_ID,
  bootDevHost,
  editFixtureFace,
  fixtureCheckout,
  resolvedTotal,
  type TestHost,
} from '@moumantai/test-support'
import { executeAppTool } from '@moumantai/dsh'
import type { DraftChangedEvent } from '../src/index.ts'

export const APP_ID = FIXTURE_APP_ID
export const SCOPE = `app:${APP_ID}`
export {
  ADD_BUTTON,
  bootDevHost as boot,
  fixtureCheckout as checkout,
  editFixtureFace as editFace,
  resolvedTotal as total,
}

/** Write one note into the LIVE app, the way a model's tool call would. */
export async function seedLive(ctx: TestHost['ctx'], content = 'live'): Promise<void> {
  const lease = await ctx.mmtActivator.lease(APP_ID, 'chat')
  try {
    const app = lease.app
    await executeAppTool(
      ctx,
      app,
      app.toolRegistry.get('add_note')!,
      {
        scope: SCOPE,
        secrets: app.capabilities.secrets,
        setContext: (field, value) => app.setContext(field, value),
        deviceId: () => undefined,
      },
      { content },
      { callId: `seed-${crypto.randomUUID()}`, signal: new AbortController().signal },
    )
  } finally {
    lease.release()
  }
}

/** Collect every `moumantai/draft/changed` from here on. */
export function recordEvents(ctx: TestHost['ctx']): DraftChangedEvent[] {
  const events: DraftChangedEvent[] = []
  ctx.on('moumantai/draft/changed', (event) => void events.push(event))
  return events
}
