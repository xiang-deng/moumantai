/**
 * Action dispatcher.
 *
 * Walks an `Action`, resolves `{path: "..."}` placeholders in `args` against
 * face data + itemScope + `$form`, generates a `client_command_id`, and sends
 * an `InvokeActionMsg`. The tap identity on the wire is the COMPONENT id, not
 * the tool name. Outcomes arrive as `UiActionResult`; errors as
 * `ServerMessage.error`.
 */

import type { Action, ComponentDef } from '@moumantai/protocol/generated/moumantai/v1'
import { useAppStore } from './stores/app-store'
import { resolvePointer } from './data-model'
import { parseSurfaceId } from './RenderNode'

export interface SurfaceState {
  id: string
  catalogId: string
  sendDataModel: boolean
  theme: Record<string, string> | null
  components: Map<string, ComponentDef>
  data: Record<string, unknown>
}

/**
 * Send hook — typed wrapper around the transport's `sendInvokeAction`.
 * Decoupling the transport keeps the dispatcher testable in isolation.
 */
export type SendInvokeAction = (
  actionId: string,
  inputs: Record<string, unknown> | undefined,
  sourceFaceId: string,
  clientCommandId: string,
  appBuild: number,
  /** App the tapped face belongs to; goes out as `InvokeActionMsg.app_id`. */
  appId: string,
) => void

/**
 * Walk a Struct-shaped value and substitute every `{path: "..."}` placeholder.
 * Path flavors: `/$form/<key>` (form scope), `$.<field>` / `<field>` (relative
 * to itemScope), `/...` (absolute JSON-Pointer into face data).
 */
function resolveArgs(
  value: unknown,
  data: Record<string, unknown>,
  form: Record<string, unknown>,
  itemScope?: Record<string, unknown>,
): unknown {
  if (value === null || value === undefined) return value
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => resolveArgs(v, data, form, itemScope))

  const v = value as Record<string, unknown>
  // Placeholder: object with exactly `{path: "..."}`.
  if ('path' in v && typeof v['path'] === 'string' && Object.keys(v).length === 1) {
    return resolvePath(v['path'] as string, data, form, itemScope)
  }
  // Generic object — recurse into each entry.
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v)) {
    out[k] = resolveArgs(val, data, form, itemScope)
  }
  return out
}

function resolvePath(
  path: string,
  data: Record<string, unknown>,
  form: Record<string, unknown>,
  itemScope?: Record<string, unknown>,
): unknown {
  if (path.startsWith('/$form/')) {
    return form[path.slice('/$form/'.length)]
  }
  if (path.startsWith('/')) {
    return resolvePointer(data, path)
  }
  // Relative path → resolved against the current item scope (list row).
  if (itemScope) {
    const key = path.startsWith('$.') ? path.slice(2) : path
    return itemScope[key]
  }
  return undefined
}

export type DispatchFn = (
  action: Action,
  surface: SurfaceState,
  sourceComponentId: string,
  itemScope?: Record<string, unknown>,
) => void

/**
 * Build the dispatcher. The returned function is what every interactive
 * renderer (`button`, `chip`, `switchToggle` with `action`, etc.) calls
 * on user interaction.
 *
 * @param send - the transport hook.
 * @param appBuildOf - the app BUILD this client last rendered, from
 *   `FaceUpdateMsg.stamp.generation`. `0` means this client has not rendered a
 *   stamped face for that app yet, and the tap states no build at all.
 */
export function createDispatcher(
  send: SendInvokeAction,
  appBuildOf?: (appId: string) => number,
): DispatchFn {
  return function dispatch(
    action: Action,
    surface: SurfaceState,
    sourceComponentId: string,
    itemScope?: Record<string, unknown>,
  ): void {
    if (!action) return

    const { appId, faceId } = parseSurfaceId(surface.id)
    const face = useAppStore.getState().apps.get(appId)?.faces.get(faceId)
    const form = face?.form ?? {}

    const resolvedArgs = action.args
      ? (resolveArgs(action.args, surface.data, form, itemScope) as Record<string, unknown>)
      : undefined

    // `ask` is NOT set here: the component's own `ask_agent` text is what the
    // server consults when validation fails, and a tap that carries every
    // required input should just run. The client only sets `ask` when the user
    // picks "Ask the agent" in the missing-inputs modal.
    send(
      sourceComponentId,
      resolvedArgs,
      faceId,
      generateClientRequestId(),
      appBuildOf?.(appId) ?? 0,
      appId,
    )
  }
}

function generateClientRequestId(): string {
  return crypto.randomUUID()
}
