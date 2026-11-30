package com.moumantai.client.renderer

/**
 * Component actions are dispatched via a typed lambda passed to every renderer:
 *
 *     dispatch: (componentId: String, Action?, itemScope: Map<String, Any?>?) -> Unit
 *
 * The component id — not the tool name — is the tap identity the server resolves
 * against its face registry; the same tool wired to two controls is two taps.
 *
 * The implementation is `AppViewModel.sendAction`, which resolves
 * `{path: "..."}` placeholders in `Action.args` against face data, itemScope,
 * and `/$form/...`, then forwards through `MoumantaiTransport.sendInvokeAction`.
 *
 * This file is a doc anchor — renderers call `dispatch(componentId, c.action, itemScope)` directly.
 */
