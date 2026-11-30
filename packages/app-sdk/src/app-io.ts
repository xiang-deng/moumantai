/**
 * `AppIo` — the one canonical description of everything an app-authored
 * callback may touch outside its own module.
 *
 * A tool, a refresh task and a face resolver are three different moments in the
 * same app: a tool runs because someone asked, a refresh task runs because a
 * clock fired, a resolver runs because a screen needs data. What they may reach
 * is the same set — the database, the KV bag, settings, the LLM-visible context,
 * secrets, and the granted capability facades — so it is described once, here,
 * and each surface adds only what is genuinely its own:
 *
 * | Surface          | adds                        | why                                       |
 * |------------------|-----------------------------|-------------------------------------------|
 * | {@link ToolContext}    | `scope`, `originDeviceId?` | a tool call has a caller                  |
 * | `RefreshContext` | `params?`                   | a face-bound worker runs per view-state   |
 *
 * v1 had three hand-maintained shapes here and they drifted: `RefreshContext`
 * lost `cacheAsset`, `context` and `setContext` in the v2 port, which is why
 * `apps/scoreboard` had to carry a private re-declaration to cache team logos
 * from a refresh worker at all.
 *
 * ## Why `db` is not optional
 *
 * The framework's own launcher app (Home) declares no Drizzle schema, so
 * `ActiveApp.db` is `BetterSQLite3Database | undefined` on the runtime side.
 * The AUTHOR side is not optional, because a callback that reads `db` only
 * exists in an app that declared a schema — an app with tools or faces that
 * query nothing never touches the field. Typing it `| undefined` here would put
 * a `!` on every `db.select()` in every app to describe a case those apps cannot
 * be in. The narrowing therefore happens in the framework, at the three places
 * that build one of these bundles, each carrying the same note:
 * `faces/face-loader.ts`, `refresh/app-io.ts` (both `@moumantai/runtime`) and
 * `tool-adapter.ts` (`@moumantai/dsh`).
 *
 * @module @moumantai/app/app-io
 */
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'

/**
 * The app's private key/value bag, validated against `defineApp({ kv })`.
 *
 * Reads are synchronous (the domain is loaded); writes are awaited because they
 * reach the storage domain.
 */
export interface AppKv {
  get(key: string): unknown
  put(key: string, value: unknown): Promise<void>
  update(key: string, fn: (current: unknown) => unknown): Promise<void>
  delete(key: string): Promise<void>
}

/**
 * Outbound HTTP, behind the app's timeout / retry / breaker / budget policy.
 *
 * Present only when the app was granted the `http` capability.
 */
export interface HttpClient {
  fetch(
    url: string,
    opts?: {
      method?: string
      headers?: Record<string, string>
      body?: string | Uint8Array
      timeoutMs?: number
      retries?: number
      signal?: AbortSignal
    },
  ): Promise<Response>
}

/** Synchronous read of a secret the app declared and the host resolved. */
export interface SecretReader {
  get(name: string): string
}

/** Cache one remote asset locally and return the path clients fetch it from. */
export type CacheAsset = (url: string) => Promise<string>

/**
 * Everything an app-authored callback may reach.
 *
 * The optional members are optional because the *capability* may not have been
 * granted: an author guards with `if (ctx.http)` rather than catching a
 * `CAPABILITY_DENIED` from a facade that is present but refuses.
 */
export interface AppIo {
  /** The app's Drizzle database. See the module note on why this is not optional. */
  db: BetterSQLite3Database
  /** The app's KV bag. */
  kv: AppKv
  /** `defineApp({ settings })` values, as configured. */
  settings: Record<string, unknown>
  /** The LLM-visible context record. Read-only; write with {@link AppIo.setContext}. */
  context: Record<string, unknown>
  /** Write one context field, validated against the app's `context` schema. */
  setContext(field: string, value: unknown): Promise<void>
  /** Declared secrets, resolved at activation. */
  secrets: SecretReader
  /** Present when the `http` capability was granted. */
  http?: HttpClient
  /** Present when the `assets` (and `http`) capabilities were granted. */
  cacheAsset?: CacheAsset
  /** Aborted when the work is no longer wanted (turn cancelled, worker dropped). */
  signal: AbortSignal
}
