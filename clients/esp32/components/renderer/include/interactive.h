#pragma once

/*
 * interactive.h — shared action-wiring primitive for interactive components.
 *
 * `wire_action` is implemented once in interactive.c and reused by any
 * renderer that needs to fire an Action on an LVGL event (button tap,
 * checkbox toggle, TopBar back-navigation, …). It owns the allocation,
 * lifetime, and cleanup of the click-handler context — callers must not
 * duplicate this wiring.
 */

#include "lvgl.h"
#include "render_node.h"
#include "moumantai/v1/actions.pb.h"

/**
 * Wire `action` to fire on `event_code` for `obj`.
 *
 * Allocates an internal context (component id + surface id + the borrowed
 * `action` pointer + the per-face args sidecar looked up by `id`), and
 * registers both the click handler and an LV_EVENT_DELETE handler that frees
 * the context when LVGL destroys `obj`.
 *
 * `action` is borrowed — it must outlive `obj` (true for any Action embedded
 * in the retained `face_state_t.components` heap array; see the lifetime
 * note atop interactive.c). NULL `action` is a no-op.
 */
void wire_action(lv_obj_t *obj, const moumantai_v1_Action *action, const char *id, const render_ctx_t *ctx,
                 lv_event_code_t event_code);
