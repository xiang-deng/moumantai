#include "chat_ring.h"

#include <stdlib.h>
#include <string.h>

static chat_row_t s_rows[CHAT_RING_CAP];
static int s_count = 0;

static char *dup_str(const char *s) {
    size_t n = strlen(s ? s : "") + 1;
    char *d = malloc(n);
    if (d)
        memcpy(d, s ? s : "", n);
    return d;
}

static void copy_str(char *dst, size_t cap, const char *src) {
    strncpy(dst, src ? src : "", cap - 1);
    dst[cap - 1] = '\0';
}

static void row_free(chat_row_t *row) {
    free(row->text);
    free(row->client_msg_id);
    free(row->failure);
    memset(row, 0, sizeof(*row));
}

/* Append `row` to `rows[0..*n)`, taking ownership of its heap strings. A full
 * log evicts its oldest row, so the newest CHAT_RING_CAP rows are the ones
 * that survive. */
static void push(chat_row_t *rows, int *n, chat_row_t row) {
    if (*n == CHAT_RING_CAP) {
        row_free(&rows[0]);
        memmove(&rows[0], &rows[1], (CHAT_RING_CAP - 1) * sizeof(*rows));
        (*n)--;
    }
    rows[(*n)++] = row;
}

/* Whether a window entry is the committed copy of optimistic id `cmid`. */
static bool committed(const moumantai_v1_ChatWindowEntry *entries, int count, const char *cmid) {
    for (int j = 0; j < count; j++) {
        if (entries[j].has_client_msg_id && strcmp(entries[j].client_msg_id, cmid) == 0)
            return true;
    }
    return false;
}

void chat_ring_add_local(const char *scope, const char *text, const char *client_msg_id) {
    chat_row_t row = {0};
    row.role = moumantai_v1_ChatRole_CHAT_ROLE_USER;
    copy_str(row.scope, sizeof(row.scope), scope);
    row.text = dup_str(text);
    row.client_msg_id = dup_str(client_msg_id);
    push(s_rows, &s_count, row);
}

bool chat_ring_apply_window(const char *scope, const moumantai_v1_ChatWindowEntry *entries, int count) {
    /* Heap, not stack: CHAT_RING_CAP rows is ~5 KB, and the LVGL task's stack
     * is 16 KB. A stack copy of the old, larger ring once corrupted an
     * adjacent FreeRTOS queue control block. */
    chat_row_t *next = calloc(CHAT_RING_CAP, sizeof(*next));
    if (!next)
        return false;
    int n = 0;

    /* 1. Other scopes keep their rows, in order. */
    for (int i = 0; i < s_count; i++) {
        if (strcmp(s_rows[i].scope, scope) != 0) {
            push(next, &n, s_rows[i]);
            memset(&s_rows[i], 0, sizeof(s_rows[i]));
        }
    }
    /* 2. The window is this scope's server rows. */
    for (int j = 0; j < count; j++) {
        chat_row_t row = {0};
        copy_str(row.id, sizeof(row.id), entries[j].id);
        row.role = entries[j].role;
        copy_str(row.scope, sizeof(row.scope), scope);
        row.text = dup_str(entries[j].text);
        push(next, &n, row);
    }
    /* 3. This scope's optimistic rows the window has not committed stay at
     *    its tail; everything else of this scope is superseded. */
    for (int i = 0; i < s_count; i++) {
        chat_row_t *row = &s_rows[i];
        if (strcmp(row->scope, scope) != 0)
            continue; /* moved in step 1, and zeroed */
        if (row->client_msg_id && !committed(entries, count, row->client_msg_id)) {
            push(next, &n, *row);
            memset(row, 0, sizeof(*row));
        } else {
            row_free(row);
        }
    }

    memcpy(s_rows, next, (size_t)n * sizeof(*next));
    memset(&s_rows[n], 0, (size_t)(CHAT_RING_CAP - n) * sizeof(*next));
    s_count = n;
    free(next);
    return true;
}

bool chat_ring_mark_failed(const char *client_msg_id, const char *reason) {
    if (!client_msg_id || !client_msg_id[0])
        return false;
    for (int i = 0; i < s_count; i++) {
        chat_row_t *row = &s_rows[i];
        if (row->client_msg_id && strcmp(row->client_msg_id, client_msg_id) == 0) {
            free(row->failure);
            row->failure = dup_str(reason && reason[0] ? reason : "Not sent");
            return true;
        }
    }
    return false;
}

int chat_ring_count(void) {
    return s_count;
}

const chat_row_t *chat_ring_at(int i) {
    return (i >= 0 && i < s_count) ? &s_rows[i] : NULL;
}

void chat_ring_clear(void) {
    for (int i = 0; i < s_count; i++)
        row_free(&s_rows[i]);
    s_count = 0;
}
