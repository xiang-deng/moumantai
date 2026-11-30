import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import type { AppIo, AppKv } from './app-io.ts'

/** Primitive param vocabulary retained for face view-state (not tool inputs). */
export interface ToolParameter {
  type: 'string' | 'number' | 'boolean'
  required?: boolean
  description?: string
}

export interface StalenessRecord {
  fetchedAt: number | null
  isFailing: boolean
  lastError: string | null
  refresh: () => Promise<void>
}

/**
 * A face resolver: turn the app's state into the data its components read.
 *
 * Deliberately a SUBSET of {@link AppIo} rather than the whole thing — a
 * resolver is synchronous and runs on every render, so it may read (`db`, `kv`,
 * `context`) but has no `setContext`, no `http` and no `cacheAsset`. Work that
 * writes or reaches upstream belongs in a tool or a refresh task.
 */
export type FaceResolve = (ctx: {
  db: AppIo['db']
  kv?: AppKv
  params: Record<string, unknown>
  staleness?: (taskId: string) => StalenessRecord
  selfStaleness?: () => StalenessRecord | null
  context?: Record<string, unknown>
}) => Record<string, unknown>

/**
 * What a refresh task's `run` may return. Returning nothing is normal.
 *
 * Both fields are the task telling the scheduler something it cannot observe
 * for itself: how soon to come back, and whether anything actually changed.
 */
export interface RefreshResult {
  /**
   * Overrides `every` for the NEXT tick only — adaptive cadence. Interval form
   * (`'5s'`, `'30s'`, `'5m'`, `'1h'`), never a cron expression. Honoured only
   * after a successful run, so a failing task stays on its declared cadence
   * rather than hot-looping.
   */
  nextRun?: string
  /**
   * A stable hash of whatever the task just fetched, over the fields that can
   * change what a face renders.
   *
   * When two consecutive runs report the same fingerprint the framework skips
   * the post-run face re-resolve and its broadcast: the write still happened
   * and is cheap when the rows are unchanged, but no device is handed a
   * `faceUpdate` identical to the one it already has, and no refresh-completion
   * side effect fires twice for the same data. Compute it however suits the
   * task — a hash, a canonical JSON string, an upstream ETag — because the
   * framework only ever compares it for equality.
   *
   * Omit it when the task has nothing meaningful to fingerprint; every run then
   * notifies, which is the old behaviour. A failed run never suppresses a
   * notification either way, because staleness UI depends on hearing about it.
   */
  fingerprint?: string
}

export interface FaceBoundRefresh {
  every: string
  warmup?: boolean
  run: (ctx: RefreshContext) => Promise<RefreshResult | void>
}

export interface FaceDefinition {
  id: string
  label: string
  position: number
  viewToolDescription: string
  components: ComponentDef[]
  resolve: FaceResolve
  kind?: 'compact' | 'expanded'
  params?: Record<string, ToolParameter>
  paramsVersion?: number
  paramsMerge?: 'replace' | 'merge'
  refresh?: FaceBoundRefresh
}

/**
 * What a refresh task's `run` receives: the app's whole I/O surface
 * ({@link AppIo}) plus the one thing only a *face-bound* worker has.
 *
 * There is no `originDeviceId`: a refresh worker runs because a clock fired,
 * never because a device asked, so there is no device to attribute its writes
 * to. `params` is present exactly when the worker was spawned for one
 * `(face, params)` a device is viewing — an app-level `defineRefreshTask` never
 * sees it.
 */
export interface RefreshContext extends AppIo {
  /** Present iff this run belongs to a face-bound worker. */
  params?: Record<string, unknown>
}

export interface RefreshTaskDefinition {
  id: string
  every: string
  mountedOnly: boolean
  warmup: boolean
  run: (ctx: RefreshContext) => Promise<RefreshResult | void>
}
