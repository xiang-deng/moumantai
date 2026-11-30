/**
 * `AppIo` — the one shape a tool, a refresh task and a resolver share.
 *
 * These are type-level assertions with a runtime witness. The v2 port typed
 * `RefreshContext.db`/`kv`/`http` as `unknown` and declared neither
 * `cacheAsset` nor `context`/`setContext`, so two of the converted example apps
 * had to hand-roll a narrowed copy of the shape and cast into it
 * (`apps/scoreboard/lib/refresh-ctx.ts`, `apps/zellij/lib/refresh-ctx.ts`).
 * The cases below reproduce those two hand-rolled interfaces verbatim and prove
 * a `RefreshContext` now satisfies them — which is what makes those modules
 * deletable rather than merely redundant.
 */
import { describe, expect, it } from 'vitest'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import type { AppIo, HttpClient, RefreshContext, ToolContext } from '../src/index.ts'

/** `apps/scoreboard/lib/refresh-ctx.ts`, as lane N had to write it. */
interface ScoreboardRefreshContext {
  db: BetterSQLite3Database
  http?: HttpClient
  cacheAsset?: (url: string) => Promise<string>
  context?: Record<string, unknown>
  params?: Record<string, unknown>
}

/** `apps/zellij/lib/refresh-ctx.ts`, as lane N had to write it. */
interface ZellijRefreshContext {
  db: BetterSQLite3Database
  settings?: Record<string, unknown>
  params?: Record<string, unknown>
}

/** Fails to compile unless `T` is assignable to `U`. */
type Satisfies<T extends U, U> = T

// No cast: a RefreshContext IS each of those shapes now.
type ScoreboardOk = Satisfies<RefreshContext, ScoreboardRefreshContext>
type ZellijOk = Satisfies<RefreshContext, ZellijRefreshContext>

// Both author surfaces are the same base plus their own one or two members.
type ToolIsIo = Satisfies<ToolContext, AppIo>
type RefreshIsIo = Satisfies<RefreshContext, AppIo>

/** A helper an app could share between a tool and a refresh task. */
function describeIo(io: AppIo): string {
  return [
    'db' in io ? 'db' : '',
    io.http === undefined ? '' : 'http',
    io.cacheAsset === undefined ? '' : 'cacheAsset',
  ]
    .filter(Boolean)
    .join(',')
}

describe('AppIo', () => {
  it('is one shape a tool and a refresh task can both be passed to', () => {
    // The type-level assertions above are the test; this witnesses them at
    // runtime so the file is not silently emptied by a future edit.
    const base: AppIo = {
      db: undefined as unknown as BetterSQLite3Database,
      kv: {
        get: () => undefined,
        put: async () => {},
        update: async () => {},
        delete: async () => {},
      },
      settings: {},
      context: {},
      setContext: async () => {},
      secrets: { get: () => 'x' },
      signal: new AbortController().signal,
    }
    const toolCtx: ToolContext = { ...base, scope: 'app:notes' }
    const refreshCtx: RefreshContext = { ...base, params: { league: 'nba' } }

    expect(describeIo(toolCtx)).toBe('db')
    expect(describeIo(refreshCtx)).toBe('db')

    // A background tick has no caller, so there is nothing to attribute it to.
    expect('originDeviceId' in refreshCtx).toBe(false)
    expect(refreshCtx.params).toEqual({ league: 'nba' })
  })

  it('keeps the capability facades optional, so `if (ctx.http)` is the real guard', () => {
    const withHttp: AppIo = {
      db: undefined as unknown as BetterSQLite3Database,
      kv: {
        get: () => undefined,
        put: async () => {},
        update: async () => {},
        delete: async () => {},
      },
      settings: {},
      context: {},
      setContext: async () => {},
      secrets: { get: () => 'x' },
      http: { fetch: async () => new Response('ok') },
      cacheAsset: async (url) => `/assets/x/${url.length}.png`,
      signal: new AbortController().signal,
    }
    expect(describeIo(withHttp)).toBe('db,http,cacheAsset')
  })
})

// Keep the aliases referenced so `noUnusedLocals` does not delete the proof.
export type { ScoreboardOk, ZellijOk, ToolIsIo, RefreshIsIo }
