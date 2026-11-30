import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { id, timestamps } from '@moumantai/app'

export const notes = sqliteTable('notes', {
  ...id(),
  content: text('content').notNull(),
  category: text('category').notNull().default('general'),
  ...timestamps(),
})
