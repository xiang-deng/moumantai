#pragma once

/*
 * chat_ring.h — the panel's chat log: the newest CHAT_RING_CAP rows across
 * every scope, oldest first.
 *
 * Server rows come from projected chat windows, which carry the scope's whole
 * visible window (snapshot and delta alike), so a window replaces that scope's
 * server rows wholesale. A local send adds an OPTIMISTIC row keyed by the
 * `client_msg_id` its ChatInput carried. The host persists that id on the user
 * row it writes (`ChatWindowEntry.client_msg_id`), so the first window that
 * carries it retires the optimistic row — until then the row stays at the tail
 * of its scope, surviving any window that lands between the send and the host
 * committing it. A per-input refusal (`ErrorMessage.client_msg_id`) marks the
 * row failed instead of leaving it looking sent.
 *
 * No LVGL, no ESP-IDF — only the generated nanopb types — so
 * `test/test_chat_ring.c` links this file under a host compiler. Not
 * thread-safe: every caller runs on the LVGL task.
 */

#include <stdbool.h>

#include "moumantai/v1/chat.pb.h"
#include "transport_limits.h"

#define CHAT_RING_CAP 30

typedef struct {
    /* Server row id; empty on an optimistic row. */
    char id[MOUMANTAI_MAX_ID_LEN];
    moumantai_v1_ChatRole role;
    char scope[64];
    /* Heap-owned; never NULL on a live row. */
    char *text;
    /* Heap-owned; non-NULL only on an optimistic row. */
    char *client_msg_id;
    /* Heap-owned; non-NULL once the host refused this row's send. */
    char *failure;
} chat_row_t;

/** Append an optimistic user row for a send the host has not committed yet. */
void chat_ring_add_local(const char *scope, const char *text, const char *client_msg_id);

/** Replace `scope`'s server rows with `entries` (oldest first). Optimistic rows
 *  of `scope` whose `client_msg_id` a window entry carries are dropped; the rest
 *  move to the scope's tail. Other scopes are untouched. Returns false (and
 *  leaves the log as it was) when the scratch allocation fails. */
bool chat_ring_apply_window(const char *scope, const moumantai_v1_ChatWindowEntry *entries, int count);

/** Mark the optimistic row sent as `client_msg_id` failed, with `reason`.
 *  Returns false when no optimistic row carries that id. */
bool chat_ring_mark_failed(const char *client_msg_id, const char *reason);

/** Rows held, 0..CHAT_RING_CAP. */
int chat_ring_count(void);

/** Row `i` counting from the oldest; NULL past the end. Borrowed until the
 *  next mutation. */
const chat_row_t *chat_ring_at(int i);

/** Drop every row. */
void chat_ring_clear(void);
