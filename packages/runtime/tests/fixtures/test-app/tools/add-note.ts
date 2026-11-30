import { z } from 'zod'
import { defineTool } from '@moumantai/app'
import { notes } from '../schema.ts'

export default defineTool({
  name: 'add_note',
  description: 'Add a note to the test-app DB.',
  invocation: { model: true, ui: 'direct' },
  input: z.object({
    content: z.string().describe('Note body'),
    category: z.string().optional().describe('Category (default: from settings)'),
  }),
  // `settings` is read per call off the live `ActiveApp`, which is what makes a
  // write through `AppSettingsStore` observable without a remount.
  execute: async ({ db, settings }, args) => {
    const rows = db
      .insert(notes)
      .values({
        content: args.content,
        category: args.category ?? String(settings['defaultCategory'] ?? 'general'),
      })
      .returning()
      .all()
    return { result: { id: rows[0]!.id, category: rows[0]!.category } }
  },
})
