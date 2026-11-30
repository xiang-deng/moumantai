#include "chat.h"
#include "chat_ring.h"
#include "state.h"
#include "transport.h"
#include "style_helpers.h"
#include "icon_map.h"
#include "moumantai/v1/chat.pb.h"

#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <ctype.h>
#include "esp_event.h"
#include "esp_lvgl_port.h"
#include "esp_log.h"
#include "esp_random.h"

static const char *TAG = "chat";

/* --------------------------------------------------------------------------
 * LVGL objects
 * ----------------------------------------------------------------------- */

/* Screen root (chat_init's parent). The transient notice hangs off this,
 * not off s_chat_panel: a tap's outcome arrives while the panel is closed,
 * and a label parented to a hidden panel is a notice nobody sees. */
static lv_obj_t *s_root = NULL;
static lv_obj_t *s_chat_panel = NULL;
static lv_obj_t *s_msg_list = NULL;
static lv_obj_t *s_textarea = NULL;
static lv_obj_t *s_keyboard = NULL;
static lv_obj_t *s_fab_btn = NULL;
static bool s_visible = false;

/* --------------------------------------------------------------------------
 * Scope helper
 * ----------------------------------------------------------------------- */

/* Write the current scope key into a caller-provided buffer (avoids a shared
 * static that would break concurrent or back-to-back callers). */
static void get_current_scope(char *out, size_t cap) {
    if (!out || cap == 0)
        return;
    const app_state_t *app = state_get_active_app();
    if (!app || strcmp(app->app_id, "home") == 0) {
        strncpy(out, "home", cap - 1);
    } else {
        snprintf(out, cap, "app:%s", app->app_id);
    }
    out[cap - 1] = '\0';
}

/* --------------------------------------------------------------------------
 * Rebuild message list
 * ----------------------------------------------------------------------- */

static void rebuild_messages(void) {
    if (!s_msg_list)
        return;

    lv_obj_clean(s_msg_list);

    char active_scope[96];
    get_current_scope(active_scope, sizeof(active_scope));
    for (int i = 0; i < chat_ring_count(); i++) {
        const chat_row_t *msg = chat_ring_at(i);

        /* Only show messages for the active scope — they must not bleed
         * across apps. */
        if (strcmp(msg->scope, active_scope) != 0)
            continue;

        bool is_user = msg->role == moumantai_v1_ChatRole_CHAT_ROLE_USER;
        /* A send the host refused keeps its bubble, recoloured and captioned
         * with the reason, rather than looking delivered. */
        bool failed = msg->failure != NULL;

        /* Row container controls bubble alignment via flex; lv_obj_align
         * conflicts with flex parents, so LV_FLEX_ALIGN_END aligns user bubbles. */
        lv_obj_t *row = lv_obj_create(s_msg_list);
        reset_container_paint(row);
        lv_obj_set_width(row, LV_PCT(100));
        lv_obj_set_height(row, LV_SIZE_CONTENT);
        lv_obj_set_flex_flow(row, LV_FLEX_FLOW_ROW);
        lv_obj_set_flex_align(row, is_user ? LV_FLEX_ALIGN_END : LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER,
                              LV_FLEX_ALIGN_CENTER);
        lv_obj_remove_flag(row, LV_OBJ_FLAG_SCROLLABLE);

        lv_obj_t *bubble = lv_obj_create(row);
        reset_container_paint(bubble);
        lv_obj_set_width(bubble, LV_PCT(85));
        lv_obj_set_height(bubble, LV_SIZE_CONTENT);
        lv_obj_set_style_radius(bubble, 16, 0);
        lv_obj_set_style_pad_hor(bubble, 12, 0);
        lv_obj_set_style_pad_ver(bubble, 8, 0);
        lv_obj_set_style_bg_color(bubble, failed ? THEME_ERROR_CONT : is_user ? THEME_PRIMARY : THEME_SURFACE_CONT, 0);
        lv_obj_set_style_bg_opa(bubble, LV_OPA_COVER, 0);
        lv_obj_remove_flag(bubble, LV_OBJ_FLAG_SCROLLABLE);

        lv_obj_t *label = lv_label_create(bubble);
        lv_label_set_text(label, msg->text ? msg->text : "");
        lv_label_set_long_mode(label, LV_LABEL_LONG_WRAP);
        lv_obj_set_width(label, LV_PCT(100));
        lv_obj_set_style_text_color(label, is_user && !failed ? THEME_ON_PRIMARY : THEME_ON_SURFACE, 0);
        lv_obj_set_style_text_font(label, resolve_font("bodyMedium"), 0);
        apply_text_style(label, "bodyMedium");

        if (failed) {
            lv_obj_set_flex_flow(bubble, LV_FLEX_FLOW_COLUMN);
            lv_obj_t *reason = lv_label_create(bubble);
            lv_label_set_text_fmt(reason, "Not sent: %s", msg->failure);
            lv_label_set_long_mode(reason, LV_LABEL_LONG_WRAP);
            lv_obj_set_width(reason, LV_PCT(100));
            lv_obj_set_style_text_color(reason, THEME_ERROR, 0);
            lv_obj_set_style_text_font(reason, resolve_font("bodySmall"), 0);
            apply_text_style(reason, "bodySmall");
        }
    }

    /* Auto-scroll to bottom */
    lv_obj_scroll_to_y(s_msg_list, LV_COORD_MAX, LV_ANIM_ON);
}

/* --------------------------------------------------------------------------
 * Transient notice — the panel's only text feedback surface. Used by
 * `/reset` while disconnected and by UI-action outcomes.
 * ----------------------------------------------------------------------- */

static void notice_close_timer_cb(lv_timer_t *timer) {
    lv_obj_t *notice = (lv_obj_t *)lv_timer_get_user_data(timer);
    if (notice)
        lv_obj_delete(notice);
    lv_timer_delete(timer);
}

/* Runs on the LVGL task (every caller is an LVGL event or an lv_async_call).
 * Parented to the screen root, so the notice lands on top of whatever is
 * showing — it is the newest sibling — whether the chat panel is open or not. */
static void show_transient_notice(const char *text) {
    if (!s_root)
        return;
    lv_obj_t *notice = lv_label_create(s_root);
    lv_label_set_text(notice, text);
    lv_obj_set_style_bg_color(notice, THEME_SURFACE_CONT, 0);
    lv_obj_set_style_bg_opa(notice, LV_OPA_COVER, 0);
    lv_obj_set_style_text_color(notice, THEME_ON_SURFACE, 0);
    lv_obj_set_style_pad_all(notice, 10, 0);
    lv_obj_set_style_radius(notice, 12, 0);
    lv_obj_set_style_max_width(notice, LV_PCT(90), 0);
    lv_label_set_long_mode(notice, LV_LABEL_LONG_WRAP);
    lv_obj_align(notice, LV_ALIGN_TOP_MID, 0, 56);
    lv_timer_t *t = lv_timer_create(notice_close_timer_cb, 2000, notice);
    lv_timer_set_repeat_count(t, 1);
}

/* --------------------------------------------------------------------------
 * Client msg id generator (mirrors transport.c's gen_client_msg_id)
 * ----------------------------------------------------------------------- */

static void gen_client_msg_id(char *out, size_t cap) {
    uint32_t a = esp_random();
    uint32_t b = esp_random();
    snprintf(out, cap, "esp-%08lx%08lx", (unsigned long)a, (unsigned long)b);
}

/* --------------------------------------------------------------------------
 * /reset detection
 * ----------------------------------------------------------------------- */

static bool is_reset_command(const char *text) {
    if (!text)
        return false;
    /* Trim leading whitespace */
    while (*text && isspace((unsigned char)*text))
        text++;
    /* Find end, ignoring trailing whitespace */
    size_t end = strlen(text);
    while (end > 0 && isspace((unsigned char)text[end - 1]))
        end--;
    if (end != 6)
        return false;
    /* Case-insensitive compare to "/reset" */
    const char *want = "/reset";
    for (size_t i = 0; i < 6; i++) {
        if (tolower((unsigned char)text[i]) != want[i])
            return false;
    }
    return true;
}

/* --------------------------------------------------------------------------
 * Send chat input
 * ----------------------------------------------------------------------- */

static void send_chat_text(void) {
    if (!s_textarea)
        return;
    const char *text = lv_textarea_get_text(s_textarea);
    if (!text || text[0] == '\0')
        return;

    char scope[96];
    get_current_scope(scope, sizeof(scope));

    /* /reset interception — no local bubble, no chatInput on the wire. */
    if (is_reset_command(text)) {
        if (transport_is_connected()) {
            transport_send_reset_conversation(scope);
        } else {
            show_transient_notice("Reset ignored: offline");
        }
        lv_textarea_set_text(s_textarea, "");
        return;
    }

    /* Generate the clientMsgId here so we can stamp it on the optimistic
     * bubble for later reconciliation when the server echoes it back. */
    char msg_id[40];
    gen_client_msg_id(msg_id, sizeof(msg_id));

    /* Optimistic bubble, keyed by the same client_msg_id the ChatInput
     * carries: the host persists it on the user row it writes, so the first
     * window carrying that row retires this bubble (chat_ring.h). */
    chat_ring_add_local(scope, text, msg_id);
    rebuild_messages();
    transport_send_chat_input(scope, text, msg_id);

    /* Clear input */
    lv_textarea_set_text(s_textarea, "");
}

/* --------------------------------------------------------------------------
 * LVGL event callbacks
 * ----------------------------------------------------------------------- */

static void on_send_clicked(lv_event_t *e) {
    (void)e;
    send_chat_text();
}

static void on_ta_event(lv_event_t *e) {
    lv_event_code_t code = lv_event_get_code(e);

    if (code == LV_EVENT_FOCUSED) {
        lv_keyboard_set_textarea(s_keyboard, s_textarea);
        lv_obj_remove_flag(s_keyboard, LV_OBJ_FLAG_HIDDEN);
        /* Shrink message list to the remaining column height while the
         * keyboard is up so the latest message stays visible.
         * 480 (screen) - 48 (topbar) - 56 (input bar) - 200 (keyboard) = 176 */
        if (s_msg_list) {
            lv_obj_set_flex_grow(s_msg_list, 0);
            lv_obj_set_height(s_msg_list, 176);
            lv_obj_scroll_to_y(s_msg_list, LV_COORD_MAX, LV_ANIM_OFF);
        }
    } else if (code == LV_EVENT_DEFOCUSED) {
        lv_obj_add_flag(s_keyboard, LV_OBJ_FLAG_HIDDEN);
        if (s_msg_list) {
            lv_obj_set_flex_grow(s_msg_list, 1);
            lv_obj_set_height(s_msg_list, LV_PCT(100));
        }
    } else if (code == LV_EVENT_READY) {
        send_chat_text();
    }
}

static void on_back_clicked(lv_event_t *e) {
    (void)e;
    chat_show(false);
}

static void on_fab_clicked(lv_event_t *e) {
    (void)e;
    chat_show(true);
}

/* --------------------------------------------------------------------------
 * State event handlers
 * ----------------------------------------------------------------------- */

/* All chat-ring mutation runs on the LVGL task via lv_async_call. Event-loop
 * handlers only transfer heap ownership. Mutating the ring from the event-loop
 * task while rebuild_messages reads it would race and corrupt FreeRTOS metadata
 * (observed as `xQueueGenericSend` asserts). Single-task ownership removes
 * the race without a mutex. */

static void deferred_rebuild_chat(void *user_data) {
    (void)user_data;
    if (s_visible && lvgl_port_lock(500)) {
        rebuild_messages();
        lvgl_port_unlock();
    }
}

static void free_chat_window(chat_window_evt_t *evt) {
    free(evt->entries);
    free(evt);
}

/* A projected chat window: the scope's whole visible log. Applied on the
 * LVGL task, which owns the ring. */
static void deferred_apply_chat_window(void *user_data) {
    chat_window_evt_t *evt = (chat_window_evt_t *)user_data;
    if (lvgl_port_lock(500)) {
        if (!chat_ring_apply_window(evt->scope, evt->entries, evt->count))
            ESP_LOGE(TAG, "chat window: OOM; kept the previous log");
        if (s_visible)
            rebuild_messages();
        lvgl_port_unlock();
    }
    free_chat_window(evt);
}

static void on_chat_window(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg;
    (void)base;
    (void)id;
    chat_window_evt_t *evt = *(chat_window_evt_t **)data;
    if (!evt)
        return;
    if (lv_async_call(deferred_apply_chat_window, evt) != LV_RESULT_OK) {
        ESP_LOGW(TAG, "lv_async_call(chat_window) failed; dropping");
        free_chat_window(evt);
    }
}

/* A per-input refusal names the send it refused (`ErrorMessage.client_msg_id`
 * - stale conversation, empty text, rate limit, ...). Mark that bubble failed
 * so it stops looking delivered; an uncorrelated error changes nothing here. */
typedef struct {
    char client_msg_id[MOUMANTAI_MAX_ID_LEN];
    char reason[128];
} refusal_t;

static void deferred_mark_failed(void *user_data) {
    refusal_t *r = (refusal_t *)user_data;
    if (lvgl_port_lock(500)) {
        if (chat_ring_mark_failed(r->client_msg_id, r->reason) && s_visible)
            rebuild_messages();
        lvgl_port_unlock();
    }
    free(r);
}

static void on_transport_error(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg;
    (void)base;
    (void)id;
    const moumantai_v1_ErrorMessage *err = (const moumantai_v1_ErrorMessage *)data;
    if (!err || !err->has_client_msg_id || !err->client_msg_id[0])
        return;
    refusal_t *r = calloc(1, sizeof(*r));
    if (!r)
        return;
    strncpy(r->client_msg_id, err->client_msg_id, sizeof(r->client_msg_id) - 1);
    strncpy(r->reason, err->message, sizeof(r->reason) - 1);
    if (lv_async_call(deferred_mark_failed, r) != LV_RESULT_OK)
        free(r);
}

/* Active-app changed: rebuild the visible chat list so the previous app's
 * messages don't bleed through during a swipe. */
static void on_active_app_changed(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg;
    (void)base;
    (void)id;
    (void)data;
    lv_async_call(deferred_rebuild_chat, NULL);
}

/* UiActionEscalated: server requests the chat overlay (UI tap lacked required
 * args). Guard against scope mismatch — server targets the originating socket,
 * but an explicit check makes the contract clear. Stack-copy payload; not
 * replayed on reconnect. */
static void on_ui_action_escalated(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg;
    (void)base;
    (void)id;
    if (!data)
        return;
    const ui_escalated_evt_t *evt = (const ui_escalated_evt_t *)data;

    char active_scope[96];
    get_current_scope(active_scope, sizeof(active_scope));

    if (strcmp(evt->scope, active_scope) != 0)
        return;
    chat_show(true);
}

/* UiActionResult: how the tap the user just made ended. Mirrors Android's
 * handleUiActionResult — `ok` is silent because the face refresh that follows
 * is the feedback, and everything else gets a transient notice so a tap never
 * looks like a dead button. Deferred to the LVGL task: this runs on the event
 * loop, and show_transient_notice builds widgets. */
static void deferred_show_notice(void *user_data) {
    char *text = (char *)user_data;
    show_transient_notice(text);
    free(text);
}

static void notice_async(const char *text) {
    char *copy = strdup(text);
    if (!copy)
        return;
    if (lv_async_call(deferred_show_notice, copy) != LV_RESULT_OK)
        free(copy);
}

static void on_ui_action_result(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg;
    (void)base;
    (void)id;
    if (!data)
        return;
    const ui_action_result_evt_t *evt = (const ui_action_result_evt_t *)data;
    char text[192];

    switch (evt->status) {
    case moumantai_v1_UiActionStatus_UI_ACTION_STATUS_MISSING_INPUTS:
        if (evt->detail[0]) {
            snprintf(text, sizeof(text), "That needs %s — ask in chat.", evt->detail);
        } else {
            snprintf(text, sizeof(text), "That needs more information — ask in chat.");
        }
        notice_async(text);
        break;
    case moumantai_v1_UiActionStatus_UI_ACTION_STATUS_BUSY:
        notice_async("The agent is busy — try that again in a moment.");
        break;
    case moumantai_v1_UiActionStatus_UI_ACTION_STATUS_ERROR:
        notice_async(evt->detail[0] ? evt->detail : "That action failed.");
        break;
    case moumantai_v1_UiActionStatus_UI_ACTION_STATUS_ESCALATED:
        /* The server also sends a standalone `uiActionEscalated` for this;
         * opening the panel twice is a no-op, and a client that only ever
         * saw the result frame would still land in the right place. */
        chat_show(true);
        break;
    default:
        break;
    }
}

/* --------------------------------------------------------------------------
 * Public API
 * ----------------------------------------------------------------------- */

void chat_show(bool visible) {
    s_visible = visible;

    if (!lvgl_port_lock(500))
        return;

    if (visible) {
        lv_obj_remove_flag(s_chat_panel, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(s_fab_btn, LV_OBJ_FLAG_HIDDEN);
        rebuild_messages();
    } else {
        lv_obj_add_flag(s_chat_panel, LV_OBJ_FLAG_HIDDEN);
        lv_obj_add_flag(s_keyboard, LV_OBJ_FLAG_HIDDEN);
        lv_obj_remove_flag(s_fab_btn, LV_OBJ_FLAG_HIDDEN);
        /* Reset msg_list geometry in case the user backed out with the
         * keyboard still up — DEFOCUSED doesn't fire when the panel hides. */
        if (s_msg_list) {
            lv_obj_set_flex_grow(s_msg_list, 1);
            lv_obj_set_height(s_msg_list, LV_PCT(100));
        }
    }

    lvgl_port_unlock();
}

void chat_fab_set_visible(bool visible) {
    if (!s_fab_btn)
        return;
    if (!lvgl_port_lock(500))
        return;
    /* Chat panel ownership wins: if the panel is open, FAB stays hidden
     * regardless of this caller's intent. The chat_show(false) path will
     * restore the FAB when the panel closes. */
    if (!s_visible) {
        if (visible)
            lv_obj_remove_flag(s_fab_btn, LV_OBJ_FLAG_HIDDEN);
        else
            lv_obj_add_flag(s_fab_btn, LV_OBJ_FLAG_HIDDEN);
    }
    lvgl_port_unlock();
}

esp_err_t chat_init(lv_obj_t *parent) {
    if (!lvgl_port_lock(0))
        return ESP_FAIL;

    s_root = parent;

    /* ── FAB button (floating, always visible over face content) ──
     * Parented to screen so it rides above the tileview. 16px margin from
     * the right/bottom edges, above the app-pager dot row (~24px). */
    s_fab_btn = lv_button_create(parent);
    lv_obj_set_size(s_fab_btn, 56, 56);
    lv_obj_align(s_fab_btn, LV_ALIGN_BOTTOM_RIGHT, -16, -40);
    lv_obj_set_style_radius(s_fab_btn, 28, 0);
    lv_obj_set_style_bg_color(s_fab_btn, THEME_PRIMARY, 0);
    lv_obj_set_style_bg_opa(s_fab_btn, LV_OPA_COVER, 0);
    lv_obj_set_style_shadow_width(s_fab_btn, 12, 0);
    lv_obj_set_style_shadow_ofs_y(s_fab_btn, 3, 0);
    lv_obj_set_style_shadow_color(s_fab_btn, lv_color_hex(0x000000), 0);
    lv_obj_set_style_shadow_opa(s_fab_btn, LV_OPA_40, 0);
    lv_obj_t *fab_icon = icon_label_create(s_fab_btn, "chat", 24, THEME_ON_PRIMARY);
    lv_obj_center(fab_icon);
    lv_obj_add_event_cb(s_fab_btn, on_fab_clicked, LV_EVENT_CLICKED, NULL);

    /* ── Chat panel (full screen, initially hidden) ──
     * CRITICAL: zero the flex row-gap. LVGL's default theme sets pad_row on
     * generic containers; across top_bar + msg_list + input_bar + keyboard
     * that pushes the keyboard past the 480-px bottom. `pad_all` does not
     * touch pad_row/pad_column — requires an explicit pad_gap call. */
    s_chat_panel = lv_obj_create(parent);
    reset_container_paint(s_chat_panel);
    lv_obj_set_size(s_chat_panel, LV_PCT(100), LV_PCT(100));
    lv_obj_set_style_pad_gap(s_chat_panel, 0, 0);
    lv_obj_set_style_bg_color(s_chat_panel, THEME_SURFACE, 0);
    lv_obj_set_style_bg_opa(s_chat_panel, LV_OPA_COVER, 0);
    lv_obj_set_flex_flow(s_chat_panel, LV_FLEX_FLOW_COLUMN);
    lv_obj_remove_flag(s_chat_panel, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_add_flag(s_chat_panel, LV_OBJ_FLAG_HIDDEN);

    /* ── Top bar ── */
    lv_obj_t *top_bar = lv_obj_create(s_chat_panel);
    reset_container_paint(top_bar);
    lv_obj_set_size(top_bar, LV_PCT(100), 48);
    lv_obj_set_flex_flow(top_bar, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(top_bar, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_hor(top_bar, 8, 0);
    lv_obj_remove_flag(top_bar, LV_OBJ_FLAG_SCROLLABLE);

    lv_obj_t *back_btn = lv_button_create(top_bar);
    lv_obj_set_size(back_btn, 44, 44);
    lv_obj_set_style_bg_opa(back_btn, LV_OPA_TRANSP, 0);
    lv_obj_set_style_shadow_width(back_btn, 0, 0);
    lv_obj_t *back_icon = icon_label_create(back_btn, "arrow_back", 24, THEME_ON_SURFACE);
    lv_obj_center(back_icon);
    lv_obj_add_event_cb(back_btn, on_back_clicked, LV_EVENT_CLICKED, NULL);

    lv_obj_t *title = lv_label_create(top_bar);
    lv_label_set_text(title, "Chat");
    lv_obj_set_style_text_font(title, resolve_font("titleLarge"), 0);
    lv_obj_set_style_text_color(title, THEME_ON_SURFACE, 0);
    apply_text_style(title, "titleLarge");

    /* ── Message list (scrollable) ── */
    s_msg_list = lv_obj_create(s_chat_panel);
    reset_container_paint(s_msg_list);
    lv_obj_set_width(s_msg_list, LV_PCT(100));
    lv_obj_set_flex_grow(s_msg_list, 1);
    lv_obj_set_flex_flow(s_msg_list, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_style_pad_all(s_msg_list, 8, 0);
    lv_obj_set_style_pad_gap(s_msg_list, 8, 0);
    lv_obj_add_flag(s_msg_list, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_scrollbar_mode(s_msg_list, LV_SCROLLBAR_MODE_AUTO);

    /* ── Input bar ──
     * Height 56 = 4 top pad + 44 textarea/send button + 8 bottom pad. A 44px
     * row would clip the 44x44 send button: pad_all=4 leaves only 36px of
     * interior, cropping the bottom 8px. */
    lv_obj_t *input_bar = lv_obj_create(s_chat_panel);
    reset_container_paint(input_bar);
    lv_obj_set_size(input_bar, LV_PCT(100), 56);
    lv_obj_set_flex_flow(input_bar, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(input_bar, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_hor(input_bar, 8, 0);
    lv_obj_set_style_pad_ver(input_bar, 6, 0);
    lv_obj_set_style_pad_gap(input_bar, 8, 0);
    lv_obj_set_style_bg_color(input_bar, THEME_SURFACE_CONT, 0);
    lv_obj_set_style_bg_opa(input_bar, LV_OPA_COVER, 0);
    lv_obj_remove_flag(input_bar, LV_OBJ_FLAG_SCROLLABLE);

    s_textarea = lv_textarea_create(input_bar);
    /* Fixed 44 px to match the round send button. The helper rebalances
     * pad_ver for the font's line metric — DO NOT hardcode pad_ver after. */
    apply_textfield_style_fixed_h(s_textarea, "bodyMedium", 44);
    lv_textarea_set_placeholder_text(s_textarea, "Type a message...");
    lv_obj_set_flex_grow(s_textarea, 1);
    lv_obj_set_style_pad_hor(s_textarea, 12, 0); /* horizontal-only override is safe */
    lv_obj_set_style_radius(s_textarea, 22, 0);  /* pill shape — visual only */
    /* Register only the three events on_ta_event consumes; LV_EVENT_ALL
     * would fire on every redraw and style refresh unnecessarily. */
    lv_obj_add_event_cb(s_textarea, on_ta_event, LV_EVENT_FOCUSED, NULL);
    lv_obj_add_event_cb(s_textarea, on_ta_event, LV_EVENT_DEFOCUSED, NULL);
    lv_obj_add_event_cb(s_textarea, on_ta_event, LV_EVENT_READY, NULL);

    lv_obj_t *send_btn = lv_button_create(input_bar);
    lv_obj_set_size(send_btn, 44, 44);
    lv_obj_set_style_radius(send_btn, 22, 0);
    lv_obj_set_style_bg_color(send_btn, THEME_PRIMARY, 0);
    lv_obj_set_style_bg_opa(send_btn, LV_OPA_COVER, 0);
    lv_obj_set_style_pad_all(send_btn, 0, 0);
    lv_obj_t *send_icon = icon_label_create(send_btn, "send", 20, THEME_ON_PRIMARY);
    lv_obj_center(send_icon);
    lv_obj_add_event_cb(send_btn, on_send_clicked, LV_EVENT_CLICKED, NULL);

    /* ── Keyboard (hidden initially, shown on textarea focus).
     * LV_PCT(100) width adapts to panel insets; explicit 320 was fragile. */
    s_keyboard = lv_keyboard_create(s_chat_panel);
    lv_obj_set_size(s_keyboard, LV_PCT(100), 200);
    lv_obj_set_style_border_width(s_keyboard, 0, 0);
    lv_obj_set_style_radius(s_keyboard, 0, 0);
    apply_unified_font(s_keyboard, "bodyMedium");
    apply_material_keyboard_map(s_keyboard);
    lv_keyboard_set_textarea(s_keyboard, s_textarea);
    lv_obj_add_flag(s_keyboard, LV_OBJ_FLAG_HIDDEN);

    lvgl_port_unlock();

    /* Projected chat windows (snapshot and delta alike). */
    esp_event_handler_register(STATE_EVENTS, STATE_EVT_CHAT_WINDOW, on_chat_window, NULL);

    /* Rebuild on app switch so the panel shows the new scope's history. */
    esp_event_handler_register(STATE_EVENTS, STATE_EVT_ACTIVE_APP_CHANGED, on_active_app_changed, NULL);

    /* A refusal correlated to a send ends that send's bubble. */
    esp_event_handler_register(TRANSPORT_EVENTS, TRANSPORT_EVT_ERROR, on_transport_error, NULL);

    /* Open the chat overlay when the server escalates a UI tap to chat. */
    esp_event_handler_register(TRANSPORT_EVENTS, TRANSPORT_EVT_UI_ACTION_ESCALATED, on_ui_action_escalated, NULL);

    /* Surface the outcome of a tap (missing inputs / busy / error). */
    esp_event_handler_register(TRANSPORT_EVENTS, TRANSPORT_EVT_UI_ACTION_RESULT, on_ui_action_result, NULL);

    ESP_LOGI(TAG, "Chat initialized");
    return ESP_OK;
}
