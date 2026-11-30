#pragma once

#include "esp_err.h"
#include "cJSON.h"
#include "moumantai/v1/actions.pb.h"

/*
 * action_dispatch — component tap → InvokeActionMsg over WebSocket.
 *
 * `args` comes from the per-face cJSON sidecar (state_get_action_args).
 */

/** Dispatch a component tap. `source_component_id` is what goes out as
 *  `InvokeActionMsg.action_id` — the host resolves the tool from it — so an
 *  empty one is refused with ESP_ERR_INVALID_ARG rather than dispatched.
 *  Encodes `args` into InvokeActionMsg.inputs Struct.
 *  `args` is borrowed (lifetime tied to face_state); NULL → empty Struct. */
esp_err_t action_dispatch_from_def(const moumantai_v1_Action *action, const cJSON *args, const char *surface_id,
                                   const char *source_component_id);
