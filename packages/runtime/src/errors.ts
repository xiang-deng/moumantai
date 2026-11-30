/**
 * Typed errors the mini-app plane throws across a service boundary. Every one
 * carries a stable `code` so callers switch on data, not on message text.
 *
 * The classes declared HERE are the plane's lifecycle failures. The rest live
 * beside the code that throws them (`presets`, `databases`, `install`,
 * `capabilities`, `devices`) but all extend {@link MoumantaiRuntimeError}, so
 * one `instanceof` separates "the mini-app plane refused this, with a reason it
 * can name" from "something threw" — which is the difference between a shell
 * that can report a typed failure to a device and one that logs a stack.
 *
 * @module @moumantai/runtime/errors
 */

/**
 * Base class: everything the mini-app plane throws deliberately answers
 * `err.code`.
 *
 * `abstract readonly code` is the point of the class. A subclass cannot forget
 * it, so every catch site downstream can switch on data instead of matching
 * message text — and a renamed message can never silently change a caller's
 * behaviour.
 */
export abstract class MoumantaiRuntimeError extends Error {
  abstract readonly code: string
}

/** No row is registered for `appId` (never installed, or already removed). */
export class AppNotInstalledError extends MoumantaiRuntimeError {
  readonly code = 'APP_NOT_INSTALLED'
  constructor(readonly appId: string) {
    super(`APP_NOT_INSTALLED: ${appId}`)
    this.name = 'AppNotInstalledError'
  }
}

/** An update is in flight; `view` leases are refused for its duration. */
export class AppUpdatingError extends MoumantaiRuntimeError {
  readonly code = 'APP_UPDATING'
  constructor(readonly appId: string) {
    super(`APP_UPDATING: ${appId}`)
    this.name = 'AppUpdatingError'
  }
}

/** The data-plane fiber settled without registering an active app. */
export class AppActivationError extends MoumantaiRuntimeError {
  readonly code = 'APP_ACTIVATION_FAILED'
  constructor(
    readonly appId: string,
    detail: string,
  ) {
    super(`APP_ACTIVATION_FAILED: ${appId}: ${detail}`)
    this.name = 'AppActivationError'
  }
}

/** The artifact's `sdk` range does not admit the installed `@moumantai/app`. */
export class SdkRangeError extends MoumantaiRuntimeError {
  readonly code = 'SDK_RANGE'
  constructor(
    readonly appId: string,
    readonly range: string,
    readonly installed: string,
  ) {
    super(`SDK_RANGE: ${appId} declares sdk "${range}", host ships @moumantai/app ${installed}`)
    this.name = 'SdkRangeError'
  }
}

/**
 * Something tried to write Home's context bag.
 *
 * Home has no database and no context row: its whole state is the installed
 * catalog, read fresh on every resolve. A write has nowhere to land, so it
 * fails loudly rather than appearing to succeed and vanishing.
 */
export class HomeHasNoContextError extends MoumantaiRuntimeError {
  readonly code = 'HOME_HAS_NO_CONTEXT'
  constructor() {
    super('HOME_HAS_NO_CONTEXT: home’s state is the installed catalog, not a context bag')
    this.name = 'HomeHasNoContextError'
  }
}

/** Face view-state failed validation against the face's declared `params`. */
export class FaceParamsInvalidError extends MoumantaiRuntimeError {
  readonly code = 'FACE_PARAMS_INVALID'
  constructor(
    readonly appId: string,
    readonly faceId: string,
    detail: string,
  ) {
    super(`FACE_PARAMS_INVALID: ${appId}/${faceId}: ${detail}`)
    this.name = 'FaceParamsInvalidError'
  }
}
