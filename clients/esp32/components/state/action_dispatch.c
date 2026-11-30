#include "action_dispatch.h"
#include "data_model.h"
#include "state.h"
#include "transport.h"

#include <stdio.h>
#include <string.h>
#include "esp_log.h"
#include "esp_random.h"
#include "esp_event.h"

static const char *TAG = "action";

/* --------------------------------------------------------------------------
 * Action dispatch — typed `Action { tool, args }` → InvokeActionMsg over WS.
 * Same wire path as the LLM's executeTool; triggered by user tap.
 * `args` comes from the per-face cJSON sidecar (state_get_action_args) and
 * round-trips through proto_encode_invoke_action's struct_fields_encode_cb.
 *
 * `InvokeActionMsg.action_id` is the COMPONENT id, not the tool name. The
 * host's face registry indexes components by id and reads the tool off the
 * Action it finds there — which is the only lookup that can recover the
 * component's own `ask_agent` text, and the only one that stays correct when
 * two components on a face drive the same tool with different args.
 * ----------------------------------------------------------------------- */

/* Generate a client_request_id. Two esp_random() draws give 64-bit uniqueness,
 * sufficient for tap-rate volume on a panel. */
static void gen_request_id(char *out, size_t cap) {
    uint32_t a = esp_random();
    uint32_t b = esp_random();
    snprintf(out, cap, "esp-%08lx%08lx", (unsigned long)a, (unsigned long)b);
}

/* Return pointer past the ':' in "appId:faceId", or "" if absent. */
static const char *face_id_of(const char *surface_id) {
    if (!surface_id)
        return "";
    const char *colon = strchr(surface_id, ':');
    return colon ? colon + 1 : "";
}

/* Copy the "appId" half of "appId:faceId" into `out`. The surface id already
 * carried it; nothing read it, so a tap left the host to infer its app from
 * whatever scope this socket last reported. */
static void app_id_of(const char *surface_id, char *out, size_t cap) {
    out[0] = 0;
    if (!surface_id || cap == 0)
        return;
    const char *colon = strchr(surface_id, ':');
    size_t n = colon ? (size_t)(colon - surface_id) : strlen(surface_id);
    if (n >= cap)
        n = cap - 1;
    memcpy(out, surface_id, n);
    out[n] = 0;
}

esp_err_t action_dispatch_from_def(const moumantai_v1_Action *action, const cJSON *args, const char *surface_id,
                                   const char *source_component_id) {
    if (!action)
        return ESP_OK;
    /* Every rendered component has an id — `find_component` locates it by
     * that id in the first place — so an empty one means the renderer lost
     * it, not that the author omitted it. Refuse locally: the host would
     * answer `unknown action ""`, and burning a round-trip to learn that
     * hides which component is broken. The WARN names the tool instead. */
    if (!source_component_id || !source_component_id[0]) {
        ESP_LOGW(TAG, "tap with no component id (tool=%s) — not dispatched", action->tool);
        return ESP_ERR_INVALID_ARG;
    }

    char request_id[40];
    gen_request_id(request_id, sizeof(request_id));

    const char *face_id = face_id_of(surface_id);
    char app_id[MOUMANTAI_MAX_ID_LEN];
    app_id_of(surface_id, app_id, sizeof(app_id));
    ESP_LOGI(TAG, "invoke_action: app=%s action=%s tool=%s face=%s cmd=%s inputs=%s", app_id, source_component_id,
             action->tool, face_id, request_id, args ? "yes" : "(empty)");

    esp_err_t err = transport_send_invoke_action(source_component_id, face_id, request_id, app_id, args);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "transport_send_invoke_action failed: 0x%x (action=%s)", err, source_component_id);
    }
    return err;
}
