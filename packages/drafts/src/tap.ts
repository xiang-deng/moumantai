/**
 * A tap on a draft preview, run against the preview's own instance.
 *
 * v1 ran preview taps against the LIVE app's database, so a user trying out a
 * draft wrote real rows. Here the tap resolves and runs on the instance, whose
 * database is the draft's shadow: the same component → action → tool rule the
 * live path uses (`resolveTapAction`), the same argument check
 * (`parseAppToolArgs`) and the same tool run (`executeAppTool`, which announces
 * `moumantai/tool/executed` with the instance key so its faces refresh).
 *
 * What it leaves out is the agent: a preview has none, so there is no command
 * log, no queue behind a turn, and nothing to escalate to — a tap that would
 * ask the agent ends in `error`.
 *
 * @module @moumantai/drafts/tap
 */
import type { Context } from '@deepseek-ai/cordis'
import { zodToJsonSchema } from '@moumantai/app'
import { appIdToScope } from '@moumantai/protocol'
import {
  executeAppTool,
  isSteerable,
  mintUiCallId,
  parseAppToolArgs,
  resolveTapAction,
  type UiActionRequest,
  type UiActionResult,
} from '@moumantai/dsh'

/** `'view_'.length`. */
const VIEW_PREFIX_LENGTH = 5

/**
 * Run one tap on a preview instance. Never throws.
 *
 * @param ctx - a context with `mmtActivator` and `mmtFaces`.
 * @param instance - the preview's instance key.
 * @param request - the tap; `appId` is the WIRE app id the device sees.
 * @returns the result the shell frames exactly as it frames a live tap.
 */
export async function previewTap(
  ctx: Context,
  instance: string,
  request: UiActionRequest,
): Promise<UiActionResult> {
  const { clientCommandId } = request
  const error = (message: string): UiActionResult => ({ status: 'error', clientCommandId, message })
  let lease
  try {
    lease = await ctx.mmtActivator.lease(instance, 'chat')
  } catch (err) {
    return error(messageOf(err))
  }
  try {
    const app = lease.app
    if (request.appBuild !== undefined && request.appBuild !== app.generation) {
      return error('stale app_build; reload the app and try again')
    }
    const resolved = resolveTapAction(app, request.faceId, request.actionId)
    if (!resolved) return error(`unknown action "${request.actionId}"`)

    if (!resolved.tool) {
      // A synthesized `view_<face>`: write the view-state (on the INSTANCE, so a
      // preview never moves the live app's params) and navigate by wire id.
      const faceId = resolved.toolName.slice(VIEW_PREFIX_LENGTH)
      const face = app.faceRegistry.get(faceId)
      if (face && isSteerable(face)) {
        await ctx.mmtFaces.setParams(request.deviceId, instance, faceId, request.inputs)
      }
      ctx.emit('moumantai/navigate/requested', {
        deviceId: request.deviceId,
        appId: request.appId,
        faceId,
      })
      return { status: 'ok', clientCommandId }
    }

    const parsed = parseAppToolArgs(resolved.tool, request.inputs)
    if (!parsed.ok) {
      if (request.askAgent === true || resolved.askAgentText !== undefined) {
        return error('a draft preview has no agent to ask; fill in the values instead')
      }
      return {
        status: 'missing_inputs',
        clientCommandId,
        fields: parsed.missingRequired.length > 0 ? parsed.missingRequired : parsed.violations,
        jsonSchema: JSON.stringify(zodToJsonSchema(resolved.tool.input)),
      }
    }

    const { http, cacheAsset, secrets } = app.capabilities
    await executeAppTool(
      ctx,
      app,
      resolved.tool,
      {
        scope: appIdToScope(request.appId),
        http,
        cacheAsset,
        secrets,
        setContext: async (field, value) => {
          await app.setContext(field, value)
          ctx.mmtFaces.invalidate(instance)
        },
        deviceId: () => request.deviceId,
      },
      request.inputs,
      { callId: mintUiCallId(), signal: request.signal ?? new AbortController().signal },
    )
    return { status: 'ok', clientCommandId }
  } catch (err) {
    // An author's `{ error }` or `{ missing }` arrives as a thrown `AppTool*`
    // error whose message is the thing to show — the live path's command
    // result carries the same text.
    return error(messageOf(err))
  } finally {
    lease.release()
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
