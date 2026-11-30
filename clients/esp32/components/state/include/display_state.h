#pragma once

#include <stdint.h>
#include "connection_state.h"

/* --------------------------------------------------------------------------
 * DisplayState — time-aware UI indicator derived from connection_state_t.
 *   < 2 s non-connected  → CONNECTED (flap suppression)
 *   2–14.999 s           → RECONNECTING
 *   ≥ 15 s               → OFFLINE
 * ----------------------------------------------------------------------- */

/** How long a non-CONNECTED state is debounced before RECONNECTING shows. */
#define MOUMANTAI_RECONNECT_INDICATOR_DELAY_MS 2000
/** When non-CONNECTED persists this long, escalate to OFFLINE. */
#define MOUMANTAI_OFFLINE_THRESHOLD_MS 15000

typedef enum {
    DISPLAY_CONNECTED = 0,
    DISPLAY_RECONNECTING,
    DISPLAY_OFFLINE,
} display_state_t;

/**
 * Pure derivation — no globals. Given the transport state and the monotonic
 * timestamp (esp_timer_get_time() scale, µs) at which it first became
 * non-SESSION_ACTIVE, return the current display state.
 * last_non_connected_us is ignored when cur == CONN_SESSION_ACTIVE.
 *
 * Defined here rather than in display_state.c so `test/test_display_state.c`
 * can exercise the shipping body: the .c pulls in esp_timer/esp_event for the
 * stateful wrapper and will never link under a host compiler. That is why the
 * only include above is the freestanding connection_state.h.
 */
static inline display_state_t derive_display_state(connection_state_t cur, uint64_t now_us,
                                                   uint64_t last_non_connected_us) {
    if (cur == CONN_SESSION_ACTIVE) {
        return DISPLAY_CONNECTED;
    }
    /* Cold boot (no transition recorded yet) — treat as just dropped. */
    if (last_non_connected_us == 0 || now_us < last_non_connected_us) {
        return DISPLAY_CONNECTED;
    }
    uint64_t elapsed_ms = (now_us - last_non_connected_us) / 1000ULL;
    if (elapsed_ms < (uint64_t)MOUMANTAI_RECONNECT_INDICATOR_DELAY_MS) {
        return DISPLAY_CONNECTED;
    }
    if (elapsed_ms < (uint64_t)MOUMANTAI_OFFLINE_THRESHOLD_MS) {
        return DISPLAY_RECONNECTING;
    }
    return DISPLAY_OFFLINE;
}

/** Start the 500 ms poll timer. Posts STATE_EVT_DISPLAY_CHANGED on transitions.
 *  Idempotent. */
void display_state_init(void);

/** Read the current derived display state. Lock-free. */
display_state_t display_state_get(void);
