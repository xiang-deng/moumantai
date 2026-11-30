/**
 * Per-app settings over the `moumantai_app_settings_v1` storage domain.
 *
 * The app-settings section is the ONE piece of configuration whose schema an
 * *app author* writes (`defineApp({ settings })`, a Zod schema) and whose value
 * an *end user* edits — from a tool, from the agent, or from
 * `moumantai app configure`. It is deliberately not a DSH settings namespace:
 * the settings service takes schemastery, documents no versioned migration, and
 * Moumantai's users are on phones and watches rather than in a YAML file.
 *
 * Two facts shape everything here.
 *
 *  1. **The schema lives in the artifact.** `AppSpec.settings` is reachable only
 *     once the app's data plane is open, so reading the schema may have to
 *     activate the app. {@link AppSettingsStore} peeks first and takes a
 *     `delegate` lease only when the app is cold — `delegate` because a
 *     `view` lease is *refused* while an update is in flight (`AppUpdatingError`)
 *     and an operator typing `app configure` should wait for the reinstall, not
 *     fail on it.
 *  2. **The value is captured at activation.** `AppDataPlane` reads the stored
 *     record once and hands it to `ActiveApp.settings`; the tool adapter and a
 *     refresh worker's `AppIo` both read that property per call. So a write must
 *     replace it on the warm app, exactly the way `writeContext` does for the
 *     context bag — no event, because nothing subscribes to one. A cold app
 *     reads the domain at its next activation and needs nothing.
 *
 * @module @moumantai/runtime/app/settings
 */
import type { Context } from '@deepseek-ai/cordis'
import type { z } from 'zod'
import { zodToJsonSchema } from '@moumantai/app'
import { MoumantaiRuntimeError } from '../errors.ts'
import type { ActiveApp } from '../types.ts'

/** One stored settings section, with the app's declared `settingsVersion`. */
export interface AppSettingsSection {
  /** The section as stored, or the schema's defaults when nothing is stored. */
  value: Record<string, unknown>
  /**
   * The app's declared `settingsVersion` (`package.json#moumantai`), carried on
   * the loader row. It is what an author bumps when persisted settings need
   * re-reading; nothing migrates on it yet, so it travels as metadata a client
   * can show and compare.
   */
  version: number
}

/** One rejected field, flattened out of a Zod issue. */
export interface AppSettingsIssue {
  /** Dotted path to the offending field; `''` for the section itself. */
  path: string
  message: string
}

/** The app declares no `settings` schema, so there is nothing to configure. */
export class AppSettingsNoSchemaError extends MoumantaiRuntimeError {
  readonly code = 'NO_SETTINGS_SCHEMA'
  constructor(readonly appId: string) {
    super(`NO_SETTINGS_SCHEMA: "${appId}" declares no settings schema`)
    this.name = 'AppSettingsNoSchemaError'
  }
}

/** The proposed section failed the author's own Zod schema. */
export class AppSettingsInvalidError extends MoumantaiRuntimeError {
  readonly code = 'APP_SETTINGS_INVALID'
  constructor(
    readonly appId: string,
    readonly issues: AppSettingsIssue[],
  ) {
    super(
      `APP_SETTINGS_INVALID: ${appId}: ${issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; ')}`,
    )
    this.name = 'AppSettingsInvalidError'
  }
}

/**
 * Read and write one app's settings section.
 *
 * Constructed per call site (the admin route builds one per request) rather
 * than registered as a service: it holds no state of its own, and every handle
 * it needs — `mmtActivator` for the schema and the domain, `mmtDirectory` for
 * the declared `settingsVersion` — is already a root service.
 */
export class AppSettingsStore {
  constructor(private readonly ctx: Context) {}

  /**
   * The current section.
   *
   * @param appId - the wire app id.
   * @returns the stored section, or the schema's defaults when nothing is stored.
   * @throws {AppSettingsNoSchemaError} the app declares no `settings`.
   * @throws {AppNotInstalledError} no row is registered for `appId`.
   */
  async read(appId: string): Promise<AppSettingsSection> {
    return await this.withSchema(appId, (schema) => this.section(appId, schema))
  }

  /**
   * The app's settings schema, projected onto JSON Schema.
   *
   * The projection is the same converter the tool registry uses, so what a CLI
   * prompts for and what the model is told about a tool argument can never
   * describe the same Zod differently.
   *
   * @param appId - the wire app id.
   * @returns a JSON Schema node (an object root for the usual `z.object`).
   * @throws {AppSettingsNoSchemaError} the app declares no `settings`.
   */
  async schema(appId: string): Promise<Record<string, unknown>> {
    return await this.withSchema(appId, (schema) => zodToJsonSchema(schema))
  }

  /**
   * Schema and value in one activation — what `GET .../settings` answers.
   *
   * Separate from calling {@link schema} then {@link read} because each of
   * those may activate the app on its own; an operator opening the editor
   * should cost one mount, not two.
   *
   * @param appId - the wire app id.
   * @returns the JSON Schema, the current section and the declared version.
   * @throws {AppSettingsNoSchemaError} the app declares no `settings`.
   */
  async describe(appId: string): Promise<AppSettingsSection & { schema: Record<string, unknown> }> {
    return await this.withSchema(appId, (schema) => ({
      schema: zodToJsonSchema(schema),
      ...this.section(appId, schema),
    }))
  }

  /**
   * Validate and store a whole settings section.
   *
   * The section is REPLACED, not merged: the caller (`app configure`, a tool)
   * has already read the current value and decided what the whole section
   * should be, and a merge here would make it impossible to clear a field.
   *
   * @param appId - the wire app id.
   * @param value - the proposed section.
   * @returns the stored section (Zod's output, so declared defaults are filled in).
   * @throws {AppSettingsNoSchemaError} the app declares no `settings`.
   * @throws {AppSettingsInvalidError} the author's schema rejected the section.
   */
  async write(appId: string, value: unknown): Promise<AppSettingsSection> {
    const parsed = await this.withSchema(appId, (schema) => schema.safeParse(value))
    if (!parsed.success) throw new AppSettingsInvalidError(appId, issuesOf(parsed.error))
    const data = parsed.data as Record<string, unknown>
    await this.ctx.mmtActivator.settingsDomain.table('records').put(appId, { data })
    // The data plane captured the old object at activation; a tool call reads
    // `app.settings` fresh, so replacing the property is the whole notification.
    const warm: ActiveApp | undefined = this.ctx.mmtActivator.peek(appId)
    if (warm) warm.settings = data
    return { value: data, version: this.versionOf(appId) }
  }

  /** The stored section, or the schema's defaults when the record is absent. */
  private section(appId: string, schema: z.ZodType): AppSettingsSection {
    const stored = this.ctx.mmtActivator.settingsDomain.table('records').get(appId)?.data
    const value = isRecord(stored) ? stored : defaultsOf(schema)
    return { value, version: this.versionOf(appId) }
  }

  /** The app's declared `settingsVersion`; the live row wins over the record. */
  private versionOf(appId: string): number {
    const directory = this.ctx.mmtDirectory
    return directory.row(appId)?.settingsVersion ?? directory.get(appId)?.settingsVersion ?? 0
  }

  /**
   * Run `fn` with the app's Zod settings schema, activating it only if needed.
   *
   * A warm app is peeked (free); a cold one is leased and released around the
   * call, which is the smallest thing that can reach an artifact's exports
   * without touching the activator's lifecycle.
   */
  private async withSchema<T>(appId: string, fn: (schema: z.ZodType) => T): Promise<T> {
    const warm = this.ctx.mmtActivator.peek(appId)
    if (warm) return fn(requireSchema(appId, warm))
    const lease = await this.ctx.mmtActivator.lease(appId, 'delegate')
    try {
      return fn(requireSchema(appId, lease.app))
    } finally {
      lease.release()
    }
  }
}

function requireSchema(appId: string, app: ActiveApp): z.ZodType {
  const schema = app.spec.settings
  if (!schema) throw new AppSettingsNoSchemaError(appId)
  return schema
}

/**
 * What the schema says an unconfigured app holds.
 *
 * `safeParse({})` is the whole computation: a Zod object fills in every
 * `.default()` and leaves the rest absent. A schema with a required field
 * cannot describe an empty section at all, and the honest answer there is `{}` —
 * the operator has to supply the field, and a half-built object would look like
 * a stored value nobody wrote.
 */
function defaultsOf(schema: z.ZodType): Record<string, unknown> {
  const parsed = schema.safeParse({})
  return parsed.success && isRecord(parsed.data) ? parsed.data : {}
}

/** Flatten a Zod error onto the wire shape the admin API and the CLI print. */
function issuesOf(error: z.ZodError): AppSettingsIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map((part) => String(part)).join('.'),
    message: issue.message,
  }))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
