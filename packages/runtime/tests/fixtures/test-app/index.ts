import { z } from 'zod'
import { defineApp } from '@moumantai/app'
import * as schema from './schema.ts'
import addNote from './tools/add-note.ts'
import notesList from './faces/notes-list.ts'
import notesSummary from './faces/notes-summary.ts'
import cacheCover from './refresh-tasks/cache-cover.ts'

export default defineApp({
  schema,
  tools: [addNote],
  faces: [notesList, notesSummary],
  refreshTasks: [cacheCover],
  // Exercised by the app-settings surface (`AppSettingsStore`, `app configure`):
  // one defaulted string, one defaulted integer, one optional string and one
  // enum, which is every shape the CLI's `--set` coercion has to tell apart.
  settings: z.object({
    defaultCategory: z
      .string()
      .default('general')
      .describe('Category a note lands in when the tool call names none'),
    maxNotes: z.number().int().default(50).describe('How many notes a face lists'),
    coverUrl: z.string().optional().describe('Where the cover refresh task fetches from'),
    units: z.enum(['metric', 'imperial']).default('metric'),
  }),
})

export { notes } from './schema.ts'
export { notesSummary, notesList }
