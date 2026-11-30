/**
 * `defineFace` and its authoring guards.
 *
 * Every check below fires at DEFINITION time, which is the only place it can
 * say anything useful. A bad `paramsVersion`, an unknown `kind` or a malformed
 * `refresh.every` does not fail: it degrades. `paramsVersion: 1.5` compares
 * unequal to every stored bag, so the face silently drops the user's view state
 * on every activation; `kind: 'expaned'` registers a variant under a size class
 * that does not exist, so every screen renders the other layout;
 * `refresh: { every: 'hourly' }` falls back to sixty seconds, so an app quietly
 * fetches upstream 60× more often than the author asked for. All three are
 * invisible in a running host and obvious here.
 *
 * The literal types on `spec` catch none of this for a JS author, for a value
 * widened to `string` on its way in, or for a face assembled from config — which
 * is the whole reason these guards exist beside the types rather than instead of
 * them.
 *
 * @module @moumantai/app/define-face
 */
import type { FaceDefinition, FaceResolve, ToolParameter, FaceBoundRefresh } from './types.ts'
import type { ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'

export type FaceKind = 'compact' | 'expanded'

/** The interval grammar the refresh scheduler parses (`parseEvery`). */
const VALID_INTERVAL = /^\d+(s|m|h)$/

/** The two merge modes `view_<faceId>` supports. */
const PARAMS_MERGE = new Set(['replace', 'merge'])

/**
 * The size classes a variant may be written for.
 *
 * The host indexes `KIND_TO_SIZE_CLASS[face.kind]` when it registers a variant,
 * so a value outside this set yields `undefined` and files the variant under a
 * key `selectForSize` can never ask for. Nothing errors: the face still renders,
 * but every size class gets whichever variant registered first, and the
 * install-time single-variant warning does not fire either — it counts two
 * distinct `kind`s and concludes both layouts are covered.
 */
const FACE_KINDS = new Set<string>(['compact', 'expanded'])

export function defineFace(spec: {
  id: string
  label: string
  position: number
  viewToolDescription: string
  components: ComponentDef[]
  resolve: FaceResolve
  kind?: FaceKind
  params?: Record<string, ToolParameter>
  paramsVersion?: number
  paramsMerge?: 'replace' | 'merge'
  refresh?: FaceBoundRefresh
}): FaceDefinition {
  if (!spec.id || typeof spec.id !== 'string') throw new Error('defineFace: id is required')
  if (!spec.label) throw new Error('defineFace: label is required')
  if (typeof spec.position !== 'number') throw new Error('defineFace: position is required')
  if (!spec.viewToolDescription) throw new Error('defineFace: viewToolDescription is required')
  if (!Array.isArray(spec.components)) throw new Error('defineFace: components is required')
  if (typeof spec.resolve !== 'function') throw new Error('defineFace: resolve is required')
  if (spec.kind !== undefined && !FACE_KINDS.has(spec.kind)) {
    throw new Error(
      `defineFace(${spec.id}): kind must be "compact" or "expanded", got ${JSON.stringify(spec.kind)}` +
        ' — the host maps kind to a size class, so an unknown one registers the variant' +
        ' under a key no device ever asks for: every screen then renders whichever' +
        ' variant loaded first, and the single-variant install warning stays silent.' +
        ' Omit kind for a one-layout-fits-all face.',
    )
  }
  if (spec.paramsMerge !== undefined && !PARAMS_MERGE.has(spec.paramsMerge)) {
    throw new Error(
      `defineFace(${spec.id}): paramsMerge must be "replace" or "merge", got ${JSON.stringify(spec.paramsMerge)}`,
    )
  }
  if (spec.paramsMerge === 'merge' && !spec.params) {
    throw new Error('defineFace: paramsMerge: "merge" requires params')
  }
  if (spec.paramsVersion !== undefined) {
    const v = spec.paramsVersion
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
      throw new Error(
        `defineFace(${spec.id}): paramsVersion must be a positive integer, got ${JSON.stringify(v)}` +
          ' — the host compares it for equality against the version stored with a device’s' +
          ' view state, so a fractional or zero value drops that state on every activation',
      )
    }
  }
  if (spec.refresh !== undefined) {
    const refresh: unknown = spec.refresh
    if (typeof refresh !== 'object' || refresh === null) {
      throw new Error(`defineFace(${spec.id}): refresh must be { every, run, warmup? }`)
    }
    const { every, run, warmup } = refresh as Partial<FaceBoundRefresh>
    if (typeof every !== 'string' || !VALID_INTERVAL.test(every)) {
      throw new Error(
        `defineFace(${spec.id}): refresh.every must match /^\\d+(s|m|h)$/, got ${JSON.stringify(every)}` +
          ' — an unparseable interval silently falls back to 60s',
      )
    }
    if (typeof run !== 'function') {
      throw new Error(`defineFace(${spec.id}): refresh.run must be a function`)
    }
    if (warmup !== undefined && typeof warmup !== 'boolean') {
      throw new Error(
        `defineFace(${spec.id}): refresh.warmup must be a boolean, got ${JSON.stringify(warmup)}`,
      )
    }
  }
  return Object.freeze({
    id: spec.id,
    label: spec.label,
    position: spec.position,
    viewToolDescription: spec.viewToolDescription,
    components: spec.components,
    resolve: spec.resolve,
    ...(spec.kind !== undefined && { kind: spec.kind }),
    ...(spec.params !== undefined && { params: spec.params }),
    ...(spec.paramsVersion !== undefined && { paramsVersion: spec.paramsVersion }),
    ...(spec.paramsMerge !== undefined && { paramsMerge: spec.paramsMerge }),
    ...(spec.refresh !== undefined && { refresh: spec.refresh }),
  })
}
