/**
 * How a tool run knows who started it.
 *
 * A Moumantai app tool is registered ONCE per agent (`setup(agentCtx)`), and
 * both the model and a UI tap dispatch it through the same
 * `ctx.tools.execute()`. `ToolExecutionInput` has exactly one caller-owned
 * identity field — `callId` — so the UI path mints one with a reserved prefix
 * and the adapter reads the origin back off it. Nothing mutable is shared
 * between the two call sites.
 *
 * The origin also gates what runs: a `model: false` tool is denied to every call
 * that does not read as `ui` (`hideToolsFromModel`). A model-side call id is
 * minted by the provider or its adapter rather than written by the model, so a
 * collision with the prefix is not something a prompt can ask for.
 */
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'

/** Reserved `callId` prefix for a tool run started by a device tap. */
export const UI_CALL_ID_PREFIX = 'mmt-ui-'

/**
 * Who started a tool run: a device tap, or the model. A delegated turn's calls
 * are the app model's own, so they read as `agent`.
 */
export type ToolOrigin = 'agent' | 'ui'

/** Mint the `callId` for one UI tap's tool dispatch. */
export function mintUiCallId(): ToolCallId {
  return brandString<ToolCallId>(`${UI_CALL_ID_PREFIX}${crypto.randomUUID()}`)
}

/**
 * Classify a dispatch by its call id. Model-minted ids read as `agent`.
 * `moumantai/tool/executed`'s `origin` field (contract §2) is this.
 */
export function originForCallId(callId: string): ToolOrigin {
  return callId.startsWith(UI_CALL_ID_PREFIX) ? 'ui' : 'agent'
}
