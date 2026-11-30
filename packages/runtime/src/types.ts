import type { Fiber } from '@deepseek-ai/cordis'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import type { AppSpec, AppKv, RefreshTaskDefinition, ToolDefinition } from '@moumantai/app'
import type { FaceRegistry } from './faces/face-loader.ts'
import type { AppCapabilities } from './capabilities/index.ts'

/**
 * Why an app is being held open.
 *
 * - `view`   — a device is looking at one of its faces. Refused while an
 *              update is in flight (the artifact under it is being swapped).
 * - `chat`   — an agent turn is running or resuming for its scope.
 * - `delegate` — Home (or another app) is running a delegated turn against it.
 *
 * `chat` and `delegate` WAIT for an in-flight update instead of failing: the
 * user's message must survive a background reinstall.
 */
export type LeaseKind = 'view' | 'chat' | 'delegate'

export interface Lease {
  /** Wire app id the lease is held on (`'home'` for Home). */
  appId: string
  /** Chat scope string for `appId` — `'home'` or `'app:<id>'`. */
  scope: string
  kind: LeaseKind
  /** The open data plane. Guaranteed past `[Service.init]`. */
  app: ActiveApp
  /** Idempotent. */
  release(): void
}

export interface ActiveApp {
  appId: string
  spec: AppSpec
  /** The data-plane child fiber. Disposing it closes the db. */
  fiber: Fiber
  /** `undefined` for an app that declares no Drizzle schema (Home). */
  db: BetterSQLite3Database | undefined
  kv: AppKv
  settings: Record<string, unknown>
  context: Record<string, unknown>
  grants: readonly string[]
  /** Capability facades built from `grants` — the app's only I/O surface. */
  capabilities: AppCapabilities
  artifactHash: string
  /**
   * Which BUILD of the app this is — a content hash of its row config, the
   * wire's `app_build`. Stable across a restart and across hosts; unchanged by
   * an evict-and-remount, because only the app's code feeds it.
   */
  generation: number
  toolRegistry: Map<string, ToolDefinition>
  faceRegistry: FaceRegistry
  refreshTasks: RefreshTaskDefinition[]
  lastUsedAt: number
  /**
   * Keep an async operation alive across this generation's teardown.
   *
   * Anything that writes to `db` runs through here — a tool call, a refresh
   * worker — because the disposer closes the sqlite handle, and a handle still
   * open when the installer renames the file is a hard `EBUSY` on Windows
   * (P10), never a transient one. Returns the same promise, so a caller wraps
   * in place: `await app.track(runAppTool(...))`.
   */
  track<T>(promise: Promise<T>): Promise<T>
  /** Write one field of the app's agent-visible context bag. */
  setContext(field: string, value: unknown): Promise<void>
}

export type BindingTarget =
  | { kind: 'home' }
  | { kind: 'app'; app: ActiveApp }
  | { kind: 'edit'; draftId: string }
