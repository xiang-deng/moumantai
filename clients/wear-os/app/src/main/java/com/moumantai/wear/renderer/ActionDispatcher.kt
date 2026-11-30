package com.moumantai.wear.renderer

/**
 * Typed action-dispatch lambda for renderers:
 *
 *     dispatch: (componentId: String, Action?, itemScope: Map<String, Any?>?) -> Unit
 *
 * The component id — not the tool name — is the tap identity the server resolves
 * against its face registry; the same tool wired to two controls is two taps.
 *
 * Implemented by `AppViewModel.sendAction`, which resolves `{path: "..."}`
 * placeholders against face data + itemScope + `/$form/...`, generates a
 * fresh `client_command_id`, and forwards via `Transport.sendInvokeAction`.
 *
 * Mirrors `clients/android/.../ActionDispatcher.kt`.
 */
