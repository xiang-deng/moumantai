import type { z } from 'zod'
import type { ToolDefinition } from './define-tool.ts'
import type { FaceDefinition, RefreshTaskDefinition } from './types.ts'
import { UnrepresentableSchemaError, zodToJsonSchema } from './zod-json-schema.ts'

export const APP_CAPABILITIES = [
  'http',
  'assets',
  'credentials',
  'notifications',
  'background',
] as const
export type AppCapability = (typeof APP_CAPABILITIES)[number]

export interface AppSpec {
  /**
   * The Drizzle schema bag (`import * as schema from './schema.ts'`).
   *
   * There is no `migrationsFolder`: migrations are read from the app PACKAGE's
   * own `drizzle/` directory (`packageDir/drizzle/meta/_journal.json`), which
   * the installer resolves. An artifact is bundled to a content-hashed file in
   * the profile, so any path an app computed from `import.meta.url` would point
   * at the build directory rather than at its own source tree.
   */
  schema?: Record<string, unknown>
  tools: ToolDefinition[]
  faces: FaceDefinition[]
  context?: z.ZodType
  settings?: z.ZodType
  kv?: z.ZodType
  secrets?: readonly string[]
  refreshTasks?: RefreshTaskDefinition[]
  skill?: string
  upstream?: { maxRequestsPerMinute: number }
}

export function defineApp(spec: AppSpec): AppSpec {
  if (!Array.isArray(spec.tools)) throw new Error('defineApp: tools is required')
  if (!Array.isArray(spec.faces)) throw new Error('defineApp: faces is required')
  // `settings` is projected onto JSON Schema by the host on every settings read
  // (`mmtAppSettings.schema()`), which is what `moumantai app configure` and the
  // settings editor prompt from. A construct with no JSON form has no form to
  // prompt for either — and, unlike a tool input, nothing else would ever check
  // it, so the failure would land on an operator opening the editor rather than
  // on the author who wrote the schema.
  if (spec.settings !== undefined) {
    try {
      zodToJsonSchema(spec.settings)
    } catch (error) {
      if (error instanceof UnrepresentableSchemaError) {
        throw new Error(`defineApp: settings ${error.message}`)
      }
      throw error
    }
  }
  return Object.freeze({ ...spec })
}
