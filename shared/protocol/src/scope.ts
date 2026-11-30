/**
 * Scope-string helpers. A scope is `'home'`, `'app:<id>'` or `'edit:<draftId>'`
 * — a composite key the server, the clients and the DB layers all speak. An
 * edit scope is a draft's dev conversation: a device chats in it, but never
 * views or speaks into it.
 *
 * It has no message type of its own, but it very much DOES cross the wire:
 * `ViewingMsg.scope` and `ResetConversationMsg.scope` are both scope strings
 * typed as `string`. That is exactly why {@link parseScope} exists. A composite
 * identifier needs one constructor and one parser, and the parser has to run at
 * the boundary — before the value is compared against anything, and long before
 * it becomes a persistence key. Without it `'spend-tracker'` and
 * `'app:spend-tracker'` are two identities for one app: fan-out comparisons
 * miss, so the device goes silent, and the agent store mints a second session
 * for the same app.
 *
 * Wire MESSAGE types live in `@moumantai/protocol/generated/moumantai/v1`.
 *
 * No imports — pure functions only.
 */

/**
 * App ids are kebab-case. Same shape the installer and the registry enforce;
 * restated here because this module imports nothing by design.
 */
const APP_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** Draft ids are lowercase UUIDs, as `crypto.randomUUID()` mints them. */
const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The scope for the framework's own surface. */
export const HOME_SCOPE = 'home'

/** Extract appId from an `app:<id>` scope. Returns null for `'home'` or malformed. */
export function scopeToAppId(scope: string): string | null {
  if (scope.startsWith('app:')) return scope.slice(4)
  return null
}

/** The dev-conversation scope of one draft: `'edit:<draftId>'`. */
export function editScope(draftId: string): string {
  return `edit:${draftId}`
}

/** Extract the draftId from an `edit:<draftId>` scope. Returns null for any other scope. */
export function scopeToDraftId(scope: string): string | null {
  if (scope.startsWith('edit:')) return scope.slice(5)
  return null
}

/** Inverse of scopeToAppId. Returns `'home'` for `'home'`, else `'app:<id>'`. */
export function appIdToScope(appId: string): string {
  return appId === 'home' ? 'home' : `app:${appId}`
}

/**
 * Parse an untrusted scope string into its canonical form, or `null`.
 *
 * The ONLY thing that should turn a wire string into a scope. It is strict on
 * purpose: `'spend-tracker'` is rejected rather than repaired, because a
 * "helpful" coercion is what hides a client bug until it shows up as a device
 * that stopped receiving updates. All four clients send canonical scopes, so
 * anything else is a bug or a probe, and both deserve an error.
 *
 * @param raw - the string as it arrived.
 * @returns `'home'`, `'app:<id>'`, `'edit:<draftId>'`, or `null` when it is
 *   none of them.
 */
export function parseScope(raw: string): string | null {
  if (raw === HOME_SCOPE) return HOME_SCOPE
  if (raw.startsWith('app:')) return APP_ID.test(raw.slice(4)) ? raw : null
  if (raw.startsWith('edit:')) return DRAFT_ID.test(raw.slice(5)) ? raw : null
  return null
}

/** Whether `raw` is already a canonical scope. */
export function isScope(raw: string): boolean {
  return parseScope(raw) !== null
}
